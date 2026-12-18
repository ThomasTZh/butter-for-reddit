package io.github.thomastzh.butter.media

import android.app.Activity
import android.app.AlertDialog
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.widget.Toast
import java.util.Locale
import org.mozilla.geckoview.GeckoRuntime
import org.mozilla.geckoview.GeckoSession

/**
 * Context-aware long-press menu for media and links in the page (v0.3.1c).
 *
 * The page reports what was actually pressed over the skin bridge:
 *
 * ```
 * {action:"longpress.target", kind:"video|link|image|text|other",
 *  url, postId, videoUrl, text}
 * ```
 *
 * (v0.3.1b, `skin/content_skin.js`; the press is classified from the
 * pointerdown composed path and reported at 450 ms.) The menu acts only on
 * that report:
 * - **video**: "Download video with sound" through the existing
 *   [VideoDownloadService] flow. The reported `videoUrl` is used when present
 *   (exact media: media id -> DASH tracks with audio); without it the post
 *   named by `url`/`postId` is resolved with [VideoTrigger].
 * - **link**: a dialog asking how to open the link (Open in browser, Copy
 *   link, Cancel) with the URL shown. Opening uses [ExternalLinks], the same
 *   external-link routing the page session uses.
 * - **image**: Save image ([ImageSaver]) / Copy image link / Cancel.
 * - **text** / **other**: no custom menu; Reddit's own selection and context
 *   behaviour is left alone.
 *
 * There is deliberately no "this post has a video, so offer download" fallback
 * any more. The native [LongPressGate] (700 ms) and GeckoView's own context
 * menu (~508 ms) only log: they prove nothing about the element under the
 * finger, and if the page reports no target the result is silence rather than
 * a guess. The 700 ms gate is the short timeout in that sense; a page report at
 * 450 ms is handled even when it arrives slightly later.
 *
 * Every toast and dialog this class shows is owned by it and cancelled/dismissed
 * in [onActivityStopped], so a menu can never surface after the activity was
 * closed, backgrounded or navigated away from.
 */
class MediaContextMenu(
    private val activity: Activity,
    private val runtime: GeckoRuntime,
    private val currentUrl: () -> String?,
) : GeckoSession.ContentDelegate {

    private val mainHandler = Handler(Looper.getMainLooper())

    @Volatile
    private var dialogOpen = false

    /** Set from the activity lifecycle; all async work checks it. */
    @Volatile
    private var stopped = false

    /**
     * Bumped by async actions and by [onActivityStopped]; callbacks capture it
     * and drop their result when it moved on.
     */
    private var generation = 0

    /** Toast currently owned by this menu; canceled when the activity stops. */
    private var statusToast: Toast? = null

    /** Dialog currently owned by this menu; dismissed when the activity stops. */
    private var openDialog: AlertDialog? = null

    // --- Activity lifecycle -------------------------------------------------

    fun onActivityStarted() {
        stopped = false
        activeInstance = this
        Log.i(TAG, "media.menu.start")
    }

    fun onActivityStopped() {
        stopped = true
        generation++
        mainHandler.removeCallbacksAndMessages(null)
        cancelToasts()
        dismissOpenDialog()
        if (activeInstance === this) {
            activeInstance = null
        }
        Log.i(TAG, "media.menu.stop generation=$generation")
    }

    private fun cancelToasts() {
        statusToast?.let {
            Log.i(TAG, "media.toast.cancel kind=status")
            it.cancel()
        }
        statusToast = null
    }

    private fun dismissOpenDialog() {
        val dialog = openDialog ?: return
        openDialog = null
        dialogOpen = false
        Log.i(TAG, "media.dialog.cancel reason=activity-stop")
        runCatching { dialog.dismiss() }
    }

    /** True while the activity is alive (not stopped, finishing or destroyed). */
    private fun isAlive(): Boolean =
        !stopped && !activity.isFinishing && !activity.isDestroyed

    /** True while the activity is in front and can own a page-driven dialog. */
    private fun canShowUi(): Boolean = isAlive() && activity.hasWindowFocus()

    // --- Page-reported target (v0.3.1c) ------------------------------------

    /**
     * Entry point for the skin's `longpress.target` bridge message. Returns a
     * short detail string for the bridge reply and the log; safe to call from a
     * non-UI bridge thread (the work is posted to the main thread).
     */
    fun onTarget(
        kind: String,
        url: String,
        postId: String,
        videoUrl: String,
        text: String,
    ): String {
        if (Looper.myLooper() != Looper.getMainLooper()) {
            mainHandler.post { handleTarget(kind, url, postId, videoUrl, text) }
            return "queued"
        }
        return handleTarget(kind, url, postId, videoUrl, text)
    }

    private fun handleTarget(
        kind: String,
        url: String,
        postId: String,
        videoUrl: String,
        text: String,
    ): String {
        val normalizedKind = kind.trim().lowercase(Locale.ROOT)
        Log.i(
            TAG,
            "media.target kind=$normalizedKind url=${url.ifBlank { "-" }} " +
                "postId=${postId.ifBlank { "-" }} " +
                "videoUrl=${videoUrl.substringBefore('?').ifBlank { "-" }} " +
                "text=${text.replace(Regex("\\s+"), " ").take(60).ifBlank { "-" }}",
        )
        // text and other never get a native menu: leave Reddit's own selection
        // and context behaviour alone.
        if (normalizedKind == "text" || normalizedKind == "other") {
            Log.i(TAG, "media.target.none kind=$normalizedKind url=${url.ifBlank { "-" }}")
            return "no menu for $normalizedKind"
        }
        if (normalizedKind != "video" && normalizedKind != "link" && normalizedKind != "image") {
            Log.w(TAG, "media.target.unknown kind=$normalizedKind url=$url")
            return "unknown kind"
        }
        if (!isAlive()) {
            Log.i(TAG, "media.target.skip reason=lifecycle kind=$normalizedKind")
            return "skipped lifecycle"
        }
        if (dialogOpen) {
            Log.i(TAG, "media.target.skip reason=dialog-open kind=$normalizedKind")
            return "skipped dialog open"
        }
        return when (normalizedKind) {
            "video" -> targetVideo(url, postId, videoUrl, text)
            "link" -> targetLink(url)
            else -> targetImage(url, postId, text)
        }
    }

    /** video: Download video with sound (reported videoUrl, else resolve the post). */
    private fun targetVideo(
        url: String,
        postId: String,
        videoUrlRaw: String,
        text: String,
    ): String {
        val postUrl = postUrlOf(url, postId)
        val videoUrl = httpUrlOrNull(videoUrlRaw)
        if (postUrl == null && videoUrl == null) {
            Log.i(TAG, "media.target.skip reason=no-video-source url=$url postId=$postId")
            return "skipped no video source"
        }
        if (!canShowUi()) {
            Log.i(TAG, "media.target.skip reason=not-interactive kind=video url=$url")
            return "skipped not interactive"
        }
        val opened = showDialog(
            kind = "video",
            title = null,
            message = null,
            actions = listOf(
                "Download video with sound" to {
                    Log.i(
                        TAG,
                        "media.target.action kind=video action=download " +
                            "page=${postUrl ?: "-"} " +
                            "video=${videoUrl?.substringBefore('?') ?: "resolve"}",
                    )
                    startVideoDownload(postUrl, videoUrl)
                },
            ),
        )
        return if (opened) "video dialog" else "dialog skipped"
    }

    /** link: Open in browser / Copy link / Cancel, with the URL in the dialog. */
    private fun targetLink(url: String): String {
        val link = httpUrlOrNull(url)
        if (link == null) {
            Log.i(TAG, "media.target.skip reason=link-not-http kind=link url=$url")
            return "skipped link url"
        }
        if (!canShowUi()) {
            Log.i(TAG, "media.target.skip reason=not-interactive kind=link url=$link")
            return "skipped not interactive"
        }
        val opened = showDialog(
            kind = "link",
            title = "Open link",
            message = link,
            actions = listOf(
                "Open in browser" to {
                    Log.i(TAG, "media.link.open url=$link")
                    ExternalLinks.openInBrowser(activity, link)
                },
                "Copy link" to { copyToClipboard("link", link, "Link copied") },
                "Cancel" to { Log.i(TAG, "media.link.cancel url=$link") },
            ),
        )
        return if (opened) "link dialog" else "dialog skipped"
    }

    /** image: Save image / Copy image link / Cancel. */
    private fun targetImage(url: String, postId: String, text: String): String {
        val image = httpUrlOrNull(url)
        if (image == null) {
            Log.i(TAG, "media.target.skip reason=image-not-http kind=image url=$url")
            return "skipped image url"
        }
        if (!canShowUi()) {
            Log.i(TAG, "media.target.skip reason=not-interactive kind=image url=$image")
            return "skipped not interactive"
        }
        val referer = currentUrl()?.takeIf { it.startsWith("http") } ?: postUrlOf("", postId)
        val title = text.replace(Regex("\\s+"), " ").trim().take(80).ifBlank { "Image" }
        val opened = showDialog(
            kind = "image",
            title = title,
            message = image,
            actions = listOf(
                "Save image" to {
                    Log.i(TAG, "media.image.save url=$image referer=${referer ?: "-"}")
                    ImageSaver.save(activity, runtime, image, referer)
                },
                "Copy image link" to { copyToClipboard("image", image, "Image link copied") },
                "Cancel" to { Log.i(TAG, "media.image.cancel url=$image") },
            ),
        )
        return if (opened) "image dialog" else "dialog skipped"
    }

    // --- Download flow ------------------------------------------------------

    /**
     * Starts the existing video download. A reported stream is used as the
     * exact media (sourceUrl) so the wrong post video can never be saved; with
     * no reported stream the post is resolved with [VideoTrigger].
     */
    private fun startVideoDownload(postUrl: String?, videoUrl: String?) {
        if (!isAlive()) {
            Log.i(TAG, "media.download.skip reason=lifecycle")
            return
        }
        if (videoUrl != null) {
            Log.i(
                TAG,
                "media.download.request source=reported page=${postUrl ?: "-"} " +
                    "video=${videoUrl.substringBefore('?')}",
            )
            VideoDownloadService.start(
                context = activity,
                pageUrl = postUrl.orEmpty(),
                title = null,
                videoUrl = videoUrl,
                audioUrl = null,
                sourceUrl = videoUrl,
            )
            return
        }
        val page = postUrl ?: run {
            Log.i(TAG, "media.download.skip reason=no-post-url")
            return
        }
        val cached = VideoTrigger.cached(page)
        if (VideoTrigger.isCached(page)) {
            if (cached?.videoUrl != null) {
                startResolvedDownload(page, cached)
            } else {
                Log.i(TAG, "media.trigger.none page=$page")
                showStatus("No downloadable video on this post")
            }
            return
        }
        val pressGeneration = nextGeneration()
        Log.i(TAG, "media.trigger.longpress url=$page")
        showStatus("Checking for a video…")
        VideoTrigger.probe(activity, runtime, page) { sources ->
            if (pressGeneration != generation) {
                Log.i(TAG, "media.trigger.longpress.stale url=$page")
                return@probe
            }
            if (!isAlive()) {
                Log.i(TAG, "media.trigger.longpress.drop reason=lifecycle url=$page")
                return@probe
            }
            if (sources?.videoUrl != null) {
                startResolvedDownload(page, sources)
            } else {
                Log.i(TAG, "media.trigger.none page=$page")
                showStatus("No downloadable video on this post")
            }
        }
    }

    private fun startResolvedDownload(page: String, sources: VideoSourceResolver.Sources) {
        Log.i(
            TAG,
            "media.trigger.download page=${sources.pageUrl.ifBlank { page }} " +
                "video=${sources.videoUrl} audio=${sources.audioUrl} title=${sources.title}",
        )
        VideoDownloadService.start(
            context = activity,
            pageUrl = sources.pageUrl.ifBlank { page },
            title = sources.title,
            videoUrl = sources.videoUrl,
            audioUrl = sources.audioUrl,
        )
    }

    // --- Clipboard ----------------------------------------------------------

    private fun copyToClipboard(kind: String, value: String, confirmation: String) {
        Log.i(TAG, "media.copy kind=$kind value=$value")
        val ok = runCatching {
            val clipboard = activity.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                ?: return@runCatching false
            clipboard.setPrimaryClip(ClipData.newPlainText("Butter $kind", value))
            true
        }.getOrDefault(false)
        Log.i(TAG, "media.copy.done kind=$kind ok=$ok")
        showStatus(if (ok) confirmation else "Could not copy")
    }

    // --- Native long-press gate / GeckoView context menu -------------------
    // Both are recorded only. The page's `longpress.target` report is the single
    // source of truth for what was pressed; without it nothing is shown.

    /**
     * Entry point for the native long-press detector (see [LongPressGate]).
     * The 700 ms gate proves nothing about the element under the finger and the
     * page reports at 450 ms, so this only logs. It is the short timeout: if no
     * page report arrived, the result is silence rather than a guess.
     */
    fun handleLongPress(pageUrl: String?, x: Float, y: Float) {
        Log.i(
            TAG,
            "media.longpress native page=${pageUrl ?: "-"} x=$x y=$y " +
                "action=none source=page-target",
        )
    }

    // --- GeckoView content delegate ----------------------------------------

    /**
     * v0.2.1a: the page entered or left HTML5 fullscreen. Reddit's own player
     * calls `requestFullscreen()` on an inline video double tap, milliseconds
     * before the skin's `open_player` reaches native; the native player then
     * covers the page and Back would return to a frozen fullscreen video (the
     * reported stuck overlay player). [PageFullscreen] records the state and
     * exits it when our own surface closes over the page.
     */
    override fun onFullScreen(session: GeckoSession, fullScreen: Boolean) {
        Log.i(
            TAG,
            "media.fullscreen activity=${activityLabel()} fullScreen=$fullScreen",
        )
        PageFullscreen.onFullScreenChanged(session, fullScreen, activityLabel())
    }

    /** Log label matching the other activities' `activity=Main|Overlay` lines. */
    private fun activityLabel(): String = when (activity.javaClass.simpleName) {
        "MainActivity" -> "Main"
        "PostOverlayActivity" -> "Overlay"
        else -> activity.javaClass.simpleName
    }

    /**
     * v0.3.1c: GeckoView's own context menu fires ~508 ms after the press, just
     * after the page's 450 ms `longpress.target`. It is recorded but never
     * opens, resolves or hints anything, so it can neither duplicate the
     * reported-target menu nor act on a press the page classified as text or
     * other.
     */
    override fun onContextMenu(
        session: GeckoSession,
        screenX: Int,
        screenY: Int,
        element: GeckoSession.ContentDelegate.ContextElement,
    ) {
        Log.i(
            TAG,
            "media.contextmenu action=none type=${element.type} src=${element.srcUri} " +
                "link=${element.linkUri} page=${currentUrl() ?: "-"}",
        )
    }

    // --- Dialogs and toasts -------------------------------------------------

    /**
     * Shows the menu dialog owned by this class. [message] carries the URL for
     * the link and image dialogs; selecting any action dismisses the dialog
     * (including the explicit Cancel action).
     *
     * Platform note (measured on Android 15): an [AlertDialog] cannot show a
     * message and an item list together; the message wins and the list is
     * dropped. Dialogs that show a URL therefore put their actions in the three
     * buttons (positive, neutral, negative), while the message-less video
     * dialog keeps the list so it looks like the previous single-item menu.
     */
    private fun showDialog(
        kind: String,
        title: String?,
        message: String?,
        actions: List<Pair<String, () -> Unit>>,
    ): Boolean {
        if (actions.isEmpty() || dialogOpen) {
            Log.i(
                TAG,
                "media.dialog.skip kind=$kind " +
                    "reason=${if (actions.isEmpty()) "no-actions" else "dialog-open"}",
            )
            return false
        }
        if (!canShowUi()) {
            Log.i(TAG, "media.dialog.skip kind=$kind reason=not-interactive")
            return false
        }
        dialogOpen = true
        activity.runOnUiThread {
            if (!isAlive()) {
                dialogOpen = false
                Log.i(TAG, "media.dialog.skip kind=$kind reason=lifecycle")
                return@runOnUiThread
            }
            val builder = AlertDialog.Builder(activity)
            if (!title.isNullOrBlank()) {
                builder.setTitle(title)
            }
            val labels = actions.map { it.first }
            if (!message.isNullOrBlank()) {
                builder.setMessage(message)
                builder.setPositiveButton(labels.getOrNull(0)) { _, _ ->
                    actions.getOrNull(0)?.second?.invoke()
                }
                if (labels.size > 1) {
                    builder.setNeutralButton(labels[1]) { _, _ -> actions[1].second() }
                }
                if (labels.size > 2) {
                    builder.setNegativeButton(labels[2]) { _, _ -> actions[2].second() }
                }
                if (labels.size > 3) {
                    Log.w(TAG, "media.dialog.actions.truncated kind=$kind count=${labels.size}")
                }
            } else {
                builder.setItems(labels.toTypedArray()) { _, index ->
                    actions[index].second()
                }
            }
            builder.setOnDismissListener {
                dialogOpen = false
                openDialog = null
                Log.i(TAG, "media.dialog.dismiss kind=$kind")
            }
            val dialog = builder.create()
            openDialog = dialog
            dialog.show()
            Log.i(
                TAG,
                "media.dialog.show kind=$kind title=${title ?: "-"} " +
                    "style=${if (message.isNullOrBlank()) "list" else "buttons"} " +
                    "items=${labels.joinToString("|")}",
            )
        }
        return true
    }

    private fun showStatus(text: String) {
        if (!isAlive()) {
            return
        }
        statusToast?.cancel()
        statusToast = Toast.makeText(activity, text, Toast.LENGTH_SHORT).also { it.show() }
    }

    // --- Helpers ------------------------------------------------------------

    private fun nextGeneration(): Int {
        generation++
        return generation
    }

    private fun httpUrlOrNull(raw: String): String? {
        val url = raw.trim()
        return if (url.startsWith("https://") || url.startsWith("http://")) url else null
    }

    /**
     * The post/thread URL for a reported target: the reported `url` when it is
     * http(s), otherwise built from `postId` (`t3_<id>`).
     */
    private fun postUrlOf(url: String, postId: String): String? {
        httpUrlOrNull(url)?.let { return it }
        val id = postId.trim().removePrefix("t3_").removePrefix("t1_")
        if (id.isBlank() || !id.all { it.isLetterOrDigit() }) {
            return null
        }
        return "https://www.reddit.com/comments/$id"
    }

    companion object {
        private const val TAG = "ButterConsole"

        /** The menu of the activity currently in front (feed or post overlay). */
        @Volatile
        private var activeInstance: MediaContextMenu? = null

        fun activeMenu(): MediaContextMenu? = activeInstance
    }
}
