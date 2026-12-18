package io.github.thomastzh.butter.media

import android.content.Context
import android.util.Log
import io.github.thomastzh.butter.ButterLinks
import io.github.thomastzh.butter.overlay.PostOverlayActivity
import io.github.thomastzh.butter.player.PlayerActivity
import io.github.thomastzh.butter.viewer.GalleryActivity
import org.json.JSONObject
import org.mozilla.gecko.util.GeckoBundle

/**
 * Native handler for the skin's "download video" message.
 *
 * Agreed interface with the skin and the captain: the existing `butter` bridge
 * forwards this payload (no second native app name, no extra delegate):
 *
 * ```
 * { "action": "download_video",
 *   "postId": "t3_xxx",                                    // optional if videoUrl present
 *   "title": "post title",                                 // optional
 *   "videoUrl": "https://v.redd.it/.../DASH_720.mp4",       // optional
 *   "audioUrl": null }                                     // null when no separate track
 * ```
 *
 * Missing source URLs are resolved natively from the post (Reddit JSON, then the
 * page HTML with Butter's own session), so the skin can send just postId+title
 * first and add the extracted URLs when it has them. [SkinBridge] calls
 * [handle] from its message delegate; it returns `null` for other actions so the
 * bridge can keep handling its own messages.
 */
object MediaBridge {

    private const val TAG = "ButterConsole"

    @Volatile
    private var appContext: Context? = null

    /** Called by MainActivity so [handle] can start the download service. */
    fun attach(context: Context) {
        appContext = context.applicationContext
    }

    /**
     * Handles a bridge payload. Returns the reply bundle when the payload is a
     * download request, or `null` when it is a different message.
     */
    fun handle(payload: JSONObject): GeckoBundle? = when (payload.optString("action")) {
        "download_video" -> handleDownload(payload)
        "open_gallery" -> handleOpenGallery(payload)
        "open_player" -> handleOpenPlayer(payload)
        "open_post" -> handleOpenPost(payload)
        // v0.3.1c: the page-reported long-press target (v0.3.1b) drives the
        // context-aware menu in the foreground activity.
        "longpress.target" -> handleLongPressTarget(payload)
        else -> null
    }

    /**
     * Routes the page's `longpress.target` report to the foreground activity's
     * [MediaContextMenu] (feed or post overlay) so the dialog/toast stays owned
     * by that menu and is cancelled when its activity stops. The payload is
     * exactly `{action, kind, url, postId, videoUrl, text}`; `kind` is one of
     * video/link/image/text/other. Without an active menu nothing is shown.
     */
    private fun handleLongPressTarget(payload: JSONObject): GeckoBundle {
        val kind = payload.optString("kind").trim().lowercase()
        val url = payload.optString("url").trim()
        val postId = payload.optString("postId").trim()
        val videoUrl = payload.optString("videoUrl").trim()
        val text = payload.optString("text")
        Log.i(
            TAG,
            "media.bridge.longpress kind=${kind.ifBlank { "-" }} url=${url.ifBlank { "-" }} " +
                "postId=${postId.ifBlank { "-" }} " +
                "videoUrl=${videoUrl.substringBefore('?').ifBlank { "-" }} " +
                "text=${text.replace(Regex("\\s+"), " ").take(60).ifBlank { "-" }}",
        )
        val menu = MediaContextMenu.activeMenu()
        if (menu == null) {
            Log.w(TAG, "media.bridge.longpress.no-menu kind=$kind")
            return reply(false, "no active menu", "longpress.target")
        }
        val detail = menu.onTarget(kind, url, postId, videoUrl, text)
        Log.i(TAG, "media.bridge.longpress.done kind=$kind detail=$detail")
        return reply(true, detail, "longpress.target")
    }

    private fun handleDownload(payload: JSONObject): GeckoBundle? {
        val postId = payload.optString("postId").trim()
        val title = payload.optString("title").trim().takeIf { it.isNotBlank() }
        val videoUrl = payload.optString("videoUrl").trim().takeIf { it.isNotBlank() }
        val audioUrl = payload.optString("audioUrl").trim().takeIf { it.isNotBlank() }
        val explicitPageUrl = payload.optString("pageUrl").trim()
        val pageUrl = when {
            explicitPageUrl.isNotBlank() -> explicitPageUrl
            postId.isNotBlank() ->
                "https://www.reddit.com/comments/${postId.removePrefix("t3_")}"
            else -> ""
        }
        Log.i(
            TAG,
            "media.bridge.download postId=$postId title=$title video=$videoUrl " +
                "audio=$audioUrl page=$pageUrl",
        )
        if (pageUrl.isBlank() && videoUrl == null) {
            Log.w(TAG, "media.bridge.download.rejected no postId/videoUrl payload=$payload")
            return reply(false, "postId or videoUrl required")
        }
        val context = appContext ?: run {
            Log.w(TAG, "media.bridge.download.rejected no application context")
            return reply(false, "no application context")
        }
        return try {
            VideoDownloadService.start(
                context = context,
                pageUrl = pageUrl,
                title = title,
                videoUrl = videoUrl,
                audioUrl = audioUrl,
            )
            reply(true, "download started")
        } catch (e: Exception) {
            Log.e(TAG, "media.bridge.download.error ${e.javaClass.simpleName}: ${e.message}")
            reply(false, "could not start download: ${e.message}")
        }
    }

    /**
     * Opens Butter's own gallery viewer with the payload extracted by the skin:
     * `{action:"open_gallery", postId, title, images:[{url,width,height}], index}`.
     * Empty or missing images are ignored (the post stays as it is, no crash).
     */
    private fun handleOpenGallery(payload: JSONObject): GeckoBundle {
        val images = payload.optJSONArray("images")
        val count = images?.length() ?: 0
        if (count == 0) {
            Log.w(TAG, "viewer.skip reason=no-images")
            return reply(false, "no images", "open_gallery")
        }
        val context = appContext ?: run {
            Log.w(TAG, "viewer.skip reason=no-context")
            return reply(false, "no application context", "open_gallery")
        }
        val index = payload.optInt("index", 0).coerceIn(0, count - 1)
        Log.i(
            TAG,
            "viewer.request index=$index count=$count postId=${payload.optString("postId")}",
        )
        // v0.2.1a: same rule as the player - never leave the page in HTML5
        // fullscreen behind the viewer (Reddit's lightbox can request it).
        PageFullscreen.exitAllActive("open-gallery")
        PageFullscreen.noteSurfaceOpened("gallery")
        return try {
            context.startActivity(GalleryActivity.intent(context, payload))
            reply(true, "gallery opening", "open_gallery")
        } catch (e: Exception) {
            Log.e(TAG, "viewer.open.error ${e.javaClass.simpleName}: ${e.message}")
            reply(false, "could not open the viewer", "open_gallery")
        }
    }

    /**
     * Opens Butter's fullscreen ExoPlayer for a Reddit-hosted video (post page
     * or comment).
     *
     * ```
     * {action:"open_player", postId, title, postUrl,
     *  sourceUrl,    // v0.2b, optional: exact stream for a comment video
     *  mimeHint,     // v0.2b, optional: "video/mp4" | "application/x-mpegURL" |
     *                //                 "application/dash+xml", used only when
     *                //                 the URL has no manifest/file extension
     *  audioUrl}     // v0.2b, optional: separate audio track for progressive
     *                //                 video-only streams (ignored for HLS/DASH)
     * ```
     *
     * Without `sourceUrl` the player resolves the post exactly as before. With
     * it, the stream is played directly and the post's own video is never used,
     * so a comment video cannot play the post's main video. Only http(s)
     * sources are accepted; anything else is dropped and logged.
     */
    private fun handleOpenPlayer(payload: JSONObject): GeckoBundle {
        val postId = payload.optString("postId").trim()
        var postUrl = payload.optString("postUrl").trim()
        val title = payload.optString("title").trim().takeIf { it.isNotBlank() }
        if (postUrl.isBlank() && postId.isNotBlank()) {
            postUrl = "https://www.reddit.com/comments/${postId.removePrefix("t3_")}"
        }
        if (postUrl.isBlank()) {
            Log.w(TAG, "player.skip reason=no-post")
            return reply(false, "postId or postUrl required", "open_player")
        }
        val rawSource = payload.optString("sourceUrl").trim()
        val sourceUrl = rawSource.takeIf {
            it.startsWith("https://") || it.startsWith("http://")
        }
        if (rawSource.isNotBlank() && sourceUrl == null) {
            Log.w(TAG, "player.source.rejected reason=scheme url=$rawSource")
        }
        val mimeHint = payload.optString("mimeHint").trim().takeIf { it.isNotBlank() }
        val audioUrl = payload.optString("audioUrl").trim().takeIf { it.isNotBlank() }
        val context = appContext ?: run {
            Log.w(TAG, "player.skip reason=no-context")
            return reply(false, "no application context", "open_player")
        }
        Log.i(
            TAG,
            "player.request postId=$postId postUrl=$postUrl explicit=${sourceUrl != null} " +
                "source=$sourceUrl mime=$mimeHint audio=$audioUrl",
        )
        // v0.2.1a: the page may already be in HTML5 fullscreen when the tap that
        // opens the player lands (Reddit requests it on the same gesture). Take
        // it out of fullscreen before covering the page, and mark the surface so
        // a fullscreen requested after this point is dropped too.
        PageFullscreen.exitAllActive("open-player")
        PageFullscreen.noteSurfaceOpened("player")
        return try {
            val intent = if (sourceUrl != null) {
                PlayerActivity.intent(
                    context,
                    postId,
                    title,
                    postUrl,
                    sourceUrl,
                    mimeHint,
                    audioUrl,
                )
            } else {
                // Byte-identical to the v0.1 post-page path: same extras, no
                // explicit-source extras at all.
                PlayerActivity.intent(context, postId, title, postUrl)
            }
            context.startActivity(intent)
            reply(true, "player opening", "open_player")
        } catch (e: Exception) {
            Log.e(TAG, "player.open.error ${e.javaClass.simpleName}: ${e.message}")
            reply(false, "could not open the player", "open_player")
        }
    }

    /**
     * Opens a feed post in the native overlay session (t28) so Back returns to
     * the untouched feed instead of reloading it:
     * `{action:"open_post", url}` with an absolute Reddit post permalink.
     */
    private fun handleOpenPost(payload: JSONObject): GeckoBundle {
        val url = payload.optString("url").trim()
        if (url.isBlank() || !ButterLinks.isInAppNavigation(url) || !url.contains("/comments/")) {
            Log.w(TAG, "overlay.skip reason=not-a-post url=$url")
            return reply(false, "a Reddit post URL is required", "open_post")
        }
        val context = appContext ?: run {
            Log.w(TAG, "overlay.skip reason=no-context")
            return reply(false, "no application context", "open_post")
        }
        if (PostOverlayActivity.isOpen) {
            Log.i(TAG, "overlay.skip reason=already-open url=$url")
            return reply(true, "overlay already open", "open_post")
        }
        Log.i(TAG, "overlay.request url=$url")
        // v0.2.1a: the overlay covers the feed page; never leave that page in
        // HTML5 fullscreen behind it.
        PageFullscreen.exitAllActive("open-overlay")
        PageFullscreen.noteSurfaceOpened("overlay")
        return try {
            context.startActivity(PostOverlayActivity.intent(context, url))
            reply(true, "overlay opening", "open_post")
        } catch (e: Exception) {
            Log.e(TAG, "overlay.open.error ${e.javaClass.simpleName}: ${e.message}")
            reply(false, "could not open the overlay", "open_post")
        }
    }

    private fun reply(
        ok: Boolean,
        detail: String,
        action: String = "download_video",
    ): GeckoBundle {
        Log.i(TAG, "media.bridge.reply ok=$ok detail=$detail")
        return GeckoBundle().apply {
            putBoolean("ok", ok)
            putString("action", action)
            putString("detail", detail)
        }
    }
}
