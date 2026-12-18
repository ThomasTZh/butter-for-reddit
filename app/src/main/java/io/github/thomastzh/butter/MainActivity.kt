package io.github.thomastzh.butter

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.graphics.Rect
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.view.WindowInsets
import android.widget.FrameLayout
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.swiperefreshlayout.widget.SwipeRefreshLayout
import io.github.thomastzh.butter.media.LongPressGate
import io.github.thomastzh.butter.media.MediaBridge
import io.github.thomastzh.butter.media.MediaContextMenu
import io.github.thomastzh.butter.media.PageFullscreen
import io.github.thomastzh.butter.nav.NavState
import io.github.thomastzh.butter.nav.NestedGeckoView
import io.github.thomastzh.butter.settings.ButterFontSize
import io.github.thomastzh.butter.settings.ButterSettingsKeys
import io.github.thomastzh.butter.settings.SettingsApplier
import org.json.JSONObject
import org.mozilla.geckoview.GeckoView

/**
 * Single-activity shell around one full-screen [GeckoView].
 *
 * M1 adds the persistent browsing session, history-aware back handling and
 * external link routing. Those live in [SessionController]; this activity keeps
 * the view lifecycle, system bar padding and the reload entry point.
 */
class MainActivity : ComponentActivity() {

    private lateinit var geckoView: NestedGeckoView
    private lateinit var swipeRefresh: SwipeRefreshLayout

    /** Exposed to the media and navigation layers that arrive after M1. */
    internal lateinit var sessionController: SessionController
        private set

    private val mainHandler = Handler(Looper.getMainLooper())

    /** Media context menu: owns its toasts and pending probes. */
    private lateinit var mediaMenu: MediaContextMenu

    /**
     * Lifecycle-aware long-press detection for the download menu. A plain
     * GestureDetector fired on system-gesture touch streams (swipe up to Home or
     * Recents) and showed a stray download hint when the app was closing; see
     * [LongPressGate] and docs/evidence/v02/toast/.
     */
    private lateinit var longPressGate: LongPressGate

    /** Root container; its content rect excludes the system bar/gesture bands. */
    private lateinit var rootView: MediaFrameLayout

    /** Bands (screen px) reserved for system bars and system gestures. */
    private val systemBand = Rect()

    /**
     * Root container that observes touches for the media long-press without
     * consuming them, so page taps, scrolling and GeckoView's own context menu
     * keep working. Reddit's video player swallows GeckoView's context-menu event
     * on post pages, so the trigger is detected here instead.
     */
    private inner class MediaFrameLayout(context: Context) : FrameLayout(context) {
        override fun dispatchTouchEvent(ev: MotionEvent): Boolean {
            if (::longPressGate.isInitialized) {
                longPressGate.onTouchEvent(ev)
            }
            return super.dispatchTouchEvent(ev)
        }
    }

    /**
     * Touchable content area for the long-press gate: the window minus the
     * status/navigation bar and system gesture bands. A press that starts there
     * can be stolen by the system without an ACTION_CANCEL, so it must never
     * start a download action. Recomputes keep multi-window/rotation honest.
     */
    private fun safeContentRect(): Rect {
        if (!::rootView.isInitialized || rootView.width == 0 || rootView.height == 0) {
            return Rect(0, 0, 0, 0)
        }
        return Rect(
            systemBand.left,
            systemBand.top,
            rootView.width - systemBand.right,
            rootView.height - systemBand.bottom,
        )
    }

    override fun onStart() {
        super.onStart()
        Log.i(ButterRuntime.TAG, "main.start")
        if (::mediaMenu.isInitialized) {
            mediaMenu.onActivityStarted()
        }
    }

    /**
     * v0.2.1a: a Butter surface (player/viewer/overlay) was opened over this
     * page and has now closed. If the page kept itself in HTML5 fullscreen
     * (Reddit's player requests it on the same double tap that opens the native
     * player), exit it here so the feed is back exactly as it was, instead of a
     * frozen fullscreen video that swallows Back (the stuck-player defect).
     */
    override fun onResume() {
        super.onResume()
        if (::sessionController.isInitialized) {
            PageFullscreen.onPageActivityResumed(sessionController.session, "Main")
        }
    }

    override fun onPause() {
        // A press whose UP/CANCEL the system swallowed must not survive into the
        // background; the timer is the first half of the v0.2a defect.
        if (::longPressGate.isInitialized) {
            longPressGate.cancel("activity-pause")
        }
        super.onPause()
    }

    override fun onStop() {
        Log.i(ButterRuntime.TAG, "main.stop")
        if (::longPressGate.isInitialized) {
            longPressGate.cancel("activity-stop")
        }
        if (::mediaMenu.isInitialized) {
            mediaMenu.onActivityStopped()
        }
        super.onStop()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        Log.i(ButterRuntime.TAG, "main.create")

        // v0.3i: a debug-triggered storage-backend repair is applied here, before
        // the engine opens the profile, because the move cannot happen while Gecko
        // holds `storage/`. It is a no-op unless the debug action asked for it
        // (docs/evidence/v03/login-failure/FINDINGS.md).
        io.github.thomastzh.butter.media.RedditDataReset.applyPendingBackendReset(this)

        val runtime = ButterRuntime.get(this)
        sessionController = SessionController(this, runtime)
        mediaMenu = MediaContextMenu(this, runtime) {
            sessionController.lastUrl
        }
        sessionController.contentMenuDelegate = mediaMenu
        // The skin's "download video" payload is forwarded by SkinBridge (the
        // existing "butter" native bridge) into MediaBridge.handle(); attach the
        // context once so that handler can start the download service.
        MediaBridge.attach(this)
        requestMediaPermissions()

        // GeckoView does not map input against padding applied to itself, so the
        // system bar insets go on a parent container instead. Padding GeckoView
        // directly shifted every tap by the status bar height.
        val root = MediaFrameLayout(this)
        rootView = root
        longPressGate = LongPressGate(this, "main", ::safeContentRect) { x, y ->
            if (!isFinishing && !isDestroyed) {
                sessionController.mediaMenuLongPress(x, y)
            }
        }
        geckoView = NestedGeckoView(this)
        geckoView.setSession(sessionController.session)
        swipeRefresh = SwipeRefreshLayout(this).apply {
            addView(
                geckoView,
                ViewGroup.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.MATCH_PARENT,
                ),
            )
            // The page reports its scroll position over the skin bridge; only a
            // page at the very top may start a refresh, never a mid-feed swipe.
            setOnChildScrollUpCallback { _, _ ->
                Log.i(ButterRuntime.TAG, "pull.canChildScrollUp atTop=${NavState.atTop}")
                !NavState.atTop
            }
            setOnRefreshListener {
                val url = sessionController.lastUrl
                Log.i(ButterRuntime.TAG, "gesture.pullrefresh url=$url")
                if (NavState.atTop) {
                    sessionController.reload()
                    // Watchdog: a load that never reports a stop must not leave
                    // the spinner spinning forever.
                    mainHandler.postDelayed({ isRefreshing = false }, 5_000L)
                } else {
                    isRefreshing = false
                }
            }
            setColorSchemeColors(0xFFFF4500.toInt())
            setProgressBackgroundColorSchemeColor(0xFF1B1B1F.toInt())
        }
        geckoView.addOnAttachStateChangeListener(object : View.OnAttachStateChangeListener {
            override fun onViewAttachedToWindow(v: View) {
                Log.i(
                    ButterRuntime.TAG,
                    "window.diag geckoAttached=true uptimeMs=${android.os.SystemClock.uptimeMillis()}",
                )
            }

            override fun onViewDetachedFromWindow(v: View) {
                Log.i(ButterRuntime.TAG, "window.diag geckoDetached=true")
            }
        })
        Log.i(
            ButterRuntime.TAG,
            "window.diag geckoAttachedAtCreate=${geckoView.isAttachedToWindow}",
        )
        root.addView(
            swipeRefresh,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            ),
        )
        applySystemBarPadding(root)
        setContentView(root)
        installBackNavigation()
        sessionController.onPageStopped = {
            if (::swipeRefresh.isInitialized && swipeRefresh.isRefreshing) {
                swipeRefresh.isRefreshing = false
            }
        }

        Log.i(
            ButterRuntime.TAG,
            "activity.create session=${System.identityHashCode(sessionController.session)} " +
                "recreated=${savedInstanceState != null}",
        )
        // uBlock Origin is installed after the first page load instead of before
        // it: forcing its startup into the first navigation makes Reddit's feed
        // hydration fail on GeckoView 153 (see UblockInstaller). The first load
        // starts immediately; the extension then filters later requests, which is
        // when Reddit's ad requests happen.
        sessionController.onFirstPageStop {
            mainHandler.postDelayed({ installBundledBlocker() }, UBO_INSTALL_DELAY_MS)
        }
        // Debug-only test hooks (debuggable builds only): open a specific Reddit
        // URL and/or start a video download directly, so device verification of
        // M4/M5 does not depend on the feed's current post order.
        // Settings first: the first get_settings from the content script must
        // already see the values the hook applied.
        handleDebugSettings(intent)
        startPageLoad()
        handleDebugDownload(intent)
        handleDebugPlayer(intent)
        handleDebugPostOverlay(intent)
        handleDebugBridge(intent)
        handleDebugRedditReset(intent)
    }

    override fun onNewIntent(intent: android.content.Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleDebugSettings(intent)
        handleDebugDownload(intent)
        handleDebugPlayer(intent)
        handleDebugPostOverlay(intent)
        handleDebugBridge(intent)
        handleDebugRedditReset(intent)
    }

    /**
     * Debug-only (debuggable builds): the v0.3i recovery hook for the "cannot sign
     * in after logout" incident. Freshness-gated like the other debug extras and
     * scoped to reddit.com:
     *
     * ```
     * scripts/adb.sh shell "am start -n io.github.thomastzh.butter/.MainActivity \
     *   --es butter_clear_reddit status --el butter_ts \$(date +%s%3N)"
     * ```
     *
     * `status` only logs the profile's storage schema and health. Any other value
     * (`all`) first clears reddit.com cookies and DOM storage through the
     * StorageController (no other site, no app data, no settings), then, if the
     * storage backend carries a schema from another GeckoView version, records a
     * backend reset that is applied at the next launch. Every branch logs under
     * `reddit.reset.*` on the [ButterRuntime.TAG] tag.
     */
    private fun handleDebugRedditReset(intent: android.content.Intent?) {
        if (!debugExtrasAreFresh(intent)) return
        val mode = intent?.getStringExtra("butter_clear_reddit")?.trim().orEmpty()
        if (mode.isBlank()) return
        Log.i(ButterRuntime.TAG, "debug.redditReset mode=$mode")
        io.github.thomastzh.butter.media.RedditDataReset.runAction(
            this,
            if (::sessionController.isInitialized) sessionController.session else null,
            ButterRuntime.get(this),
            mode,
        )
    }

    /**
     * Debug-only (debuggable builds): apply settings from the launch extra so QA
     * can drive font size and sound without the human-only account drawer and
     * without exporting SettingsActivity.
     *
     * ```
     * scripts/adb.sh shell "am start -W -n io.github.thomastzh.butter/.MainActivity \
     *   --es butter_settings '{\"fontSize\":\"large\",\"playSound\":true}' \
     *   --el butter_ts $(date +%s%3N)"
     * ```
     *
     * A base64 variant (`butter_settings64`) is accepted too, so shell quoting can
     * never block the test rig. Only `fontSize` (one of ButterFontSize's ids) and
     * `playSound` (a JSON boolean) are accepted; unknown keys (including the old
     * `nsfwBlur`, which v0.2.1d removed), wrong types or an unparseable payload
     * reject the whole payload and change nothing. Valid values go through the same SettingsApplier/ButterPrefs path
     * the settings screen uses, so they are stored and applied live (the content
     * script polls get_settings). Release builds never reach this: the freshness
     * gate checks BuildConfig.DEBUG.
     */
    private fun handleDebugSettings(intent: android.content.Intent?) {
        val hasPayload = intent?.hasExtra("butter_settings") == true ||
            intent?.hasExtra("butter_settings64") == true
        if (!debugExtrasAreFresh(intent)) {
            if (hasPayload) {
                Log.i(ButterRuntime.TAG, "debug.settings.ignored reason=stale-or-release")
            }
            return
        }
        val raw = intent?.getStringExtra("butter_settings64")
            ?.let { encoded ->
                try {
                    String(android.util.Base64.decode(encoded, android.util.Base64.DEFAULT))
                } catch (error: Exception) {
                    Log.w(
                        ButterRuntime.TAG,
                        "debug.settings.reject reason=bad-base64 ${error.message}",
                    )
                    null
                }
            }
            ?: intent?.getStringExtra("butter_settings")?.trim()
        if (raw.isNullOrBlank()) {
            return
        }
        val payload = try {
            JSONObject(raw)
        } catch (error: Exception) {
            Log.w(
                ButterRuntime.TAG,
                "debug.settings.reject reason=invalid-json ${error.message} payload=$raw",
            )
            return
        }
        val knownKeys = setOf("playSound", "fontSize")
        val unknownKeys = payload.keys().asSequence().filterNot { it in knownKeys }.toList()
        if (unknownKeys.isNotEmpty()) {
            Log.w(
                ButterRuntime.TAG,
                "debug.settings.reject reason=unknown-keys keys=$unknownKeys payload=$raw",
            )
            return
        }
        var playSound: Boolean? = null
        var fontSize: ButterFontSize? = null
        if (payload.has("playSound")) {
            val value = payload.opt("playSound")
            if (value !is Boolean) {
                Log.w(
                    ButterRuntime.TAG,
                    "debug.settings.reject reason=playSound-not-boolean value=$value payload=$raw",
                )
                return
            }
            playSound = value
        }
        if (payload.has("fontSize")) {
            val value = payload.opt("fontSize")
            val level = (value as? String)
                ?.let { id -> ButterFontSize.ORDERED.firstOrNull { it.id == id } }
            if (level == null) {
                Log.w(
                    ButterRuntime.TAG,
                    "debug.settings.reject reason=fontSize-unknown value=$value payload=$raw",
                )
                return
            }
            fontSize = level
        }
        if (playSound == null && fontSize == null) {
            Log.i(
                ButterRuntime.TAG,
                "debug.settings applied=none keys=[] payload=$raw",
            )
            return
        }
        Log.i(
            ButterRuntime.TAG,
            "debug.settings.payload keys=${payload.keys().asSequence().toList()} payload=$raw",
        )
        playSound?.let { SettingsApplier.update(this, ButterSettingsKeys.PLAY_SOUND, it) }
        fontSize?.let { SettingsApplier.updateFontSize(this, it) }
        val settings = SettingsApplier.current
        Log.i(
            ButterRuntime.TAG,
            "debug.settings applied=fontSize=${settings.fontSize.id}," +
                "playSound=${settings.playSound}",
        )
    }

    /**
     * Debug-only (debuggable builds): open the native video player for a post id
     * or URL without the page trigger, so t25 can be verified before the skin's
     * video tap lands. Freshness-gated like the other debug extras.
     */
    private fun handleDebugPlayer(intent: android.content.Intent?) {
        if (!debugExtrasAreFresh(intent)) return
        val ref = intent?.getStringExtra("butter_player")?.trim().orEmpty()
        if (ref.isBlank()) return
        val postUrl = if (ref.startsWith("https://")) {
            ref
        } else {
            "https://www.reddit.com/comments/${ref.removePrefix("t3_")}"
        }
        val postId = Regex("""/comments/([A-Za-z0-9]+)""")
            .find(postUrl)?.groupValues?.getOrNull(1)
            ?.let { "t3_$it" }
            .orEmpty()
        // v0.2b debug hook: let the test rig hand the player an explicit stream
        // (a comment-video URL) without a skin build. http(s) only, like the
        // bridge itself.
        val rawSource = intent?.getStringExtra("butter_player_source")?.trim().orEmpty()
        val sourceUrl = rawSource.takeIf {
            it.startsWith("https://") || it.startsWith("http://")
        }
        val mimeHint = intent?.getStringExtra("butter_player_mime")?.trim()
            ?.takeIf { it.isNotBlank() }
        val audioUrl = intent?.getStringExtra("butter_player_audio")?.trim()
            ?.takeIf { it.isNotBlank() }
        Log.i(
            ButterRuntime.TAG,
            "debug.player postId=$postId postUrl=$postUrl explicit=${sourceUrl != null} " +
                "source=$sourceUrl mime=$mimeHint audio=$audioUrl",
        )
        val playerIntent = if (sourceUrl != null) {
            io.github.thomastzh.butter.player.PlayerActivity.intent(
                this,
                postId,
                null,
                postUrl,
                sourceUrl,
                mimeHint,
                audioUrl,
            )
        } else {
            io.github.thomastzh.butter.player.PlayerActivity.intent(
                this,
                postId,
                null,
                postUrl,
            )
        }
        startActivity(playerIntent)
    }

    /** Debug-only: open the native post overlay directly for t28 verification. */
    private fun handleDebugPostOverlay(intent: android.content.Intent?) {
        if (!debugExtrasAreFresh(intent)) return
        val url = intent?.getStringExtra("butter_post")?.trim().orEmpty()
        if (url.isBlank()) return
        val target = if (url.startsWith("https://")) url else "https://www.reddit.com/comments/${url.removePrefix("t3_")}"
        Log.i(ButterRuntime.TAG, "debug.overlay url=$target")
        startActivity(io.github.thomastzh.butter.overlay.PostOverlayActivity.intent(this, target))
    }

    /**
     * Debug-only (debuggable builds): feed one butter-bridge payload through the
     * real MediaBridge, so the v0.2b `open_player` explicit-source contract can
     * be exercised on device before the skin sends one. The payload is base64
     * JSON (`butter_bridge64`) because a raw JSON extra is mangled by the device
     * shell's quoting; the plain `butter_bridge` extra is accepted as a fallback
     * for callers that can quote it.
     */
    private fun handleDebugBridge(intent: android.content.Intent?) {
        if (!debugExtrasAreFresh(intent)) return
        val raw = intent?.getStringExtra("butter_bridge64")
            ?.let { encoded ->
                try {
                    String(android.util.Base64.decode(encoded, android.util.Base64.DEFAULT))
                } catch (error: Exception) {
                    Log.w(ButterRuntime.TAG, "debug.bridge.error bad-base64 ${error.message}")
                    null
                }
            }
            ?: intent?.getStringExtra("butter_bridge")?.trim()
        if (raw.isNullOrBlank()) return
        val payload = try {
            JSONObject(raw)
        } catch (error: Exception) {
            Log.w(ButterRuntime.TAG, "debug.bridge.error invalid-json ${error.message} raw=$raw")
            return
        }
        val reply = MediaBridge.handle(payload)
        Log.i(ButterRuntime.TAG, "debug.bridge action=${payload.optString("action")} reply=$reply")
    }

    private fun handleDebugDownload(intent: android.content.Intent?) {
        val debugDownload = debugDownloadUrl(intent) ?: return
        val videoUrl = intent?.getStringExtra("butter_video")?.trim()?.takeIf { it.isNotBlank() }
        val audioUrl = intent?.getStringExtra("butter_audio")?.trim()?.takeIf { it.isNotBlank() }
        Log.i(
            ButterRuntime.TAG,
            "debug.download url=$debugDownload video=$videoUrl audio=$audioUrl",
        )
        io.github.thomastzh.butter.media.VideoDownloadService.start(
            this,
            debugDownload,
            null,
            videoUrl,
            audioUrl,
        )
    }

    /**
     * Debug extras are one-shot: Android can hand a relaunched task its old
     * launch intent (which made a cold start reopen the last debug URL), so an
     * extra is only honoured when it carries a recent `butter_ts` timestamp.
     * A normal launcher start has no extras and always goes to the home feed.
     */
    private fun debugExtrasAreFresh(intent: android.content.Intent?): Boolean {
        if (!BuildConfig.DEBUG) return false
        val stamp = (intent?.getLongExtra("butter_ts", 0L) ?: 0L)
            .takeIf { it > 0L }
            ?: (intent?.getStringExtra("butter_ts")?.toLongOrNull() ?: 0L)
        val age = System.currentTimeMillis() - stamp
        val fresh = stamp > 0L && age in 0..60_000L
        if (!fresh && intent != null &&
            (intent.hasExtra("butter_url") || intent.hasExtra("butter_download"))
        ) {
            Log.i(ButterRuntime.TAG, "debug.ignoredStale ageMs=$age")
        }
        return fresh
    }

    private fun debugStartUrl(intent: android.content.Intent?): String? {
        if (!debugExtrasAreFresh(intent)) return null
        val url = intent?.getStringExtra("butter_url")?.trim().orEmpty()
        return url.takeIf { it.isRedditUrl() }
    }

    private fun debugDownloadUrl(intent: android.content.Intent?): String? {
        if (!debugExtrasAreFresh(intent)) return null
        val url = intent?.getStringExtra("butter_download")?.trim().orEmpty()
        return url.takeIf {
            it.isRedditUrl() || it.startsWith("https://v.redd.it/")
        }
    }

    private fun String.isRedditUrl(): Boolean =
        startsWith("https://www.reddit.com/") ||
            startsWith("https://reddit.com/") ||
            // Share/short domains are Reddit and route in-app (M5).
            startsWith("https://redd.it/") ||
            startsWith("https://reddit.app.link/")

    /** Starts the launch navigation (debug URL or guarded home). */
    private fun startPageLoad() {
        Log.i(ButterRuntime.TAG, "main.load request")
        if (isFinishing || isDestroyed) {
            return
        }
        val startUrl = debugStartUrl(intent)
        if (startUrl != null) {
            Log.i(ButterRuntime.TAG, "debug.open url=$startUrl")
            sessionController.loadUrl(startUrl)
        } else {
            sessionController.loadHomeGuarded()
        }
    }

    /**
     * Installs the pinned uBlock Origin after the first page has loaded and
     * settled. On a profile that already carries the pinned version this is a
     * no-op; on a fresh install it installs the bundled XPI in the background.
     */
    private fun installBundledBlocker() {
        if (isFinishing || isDestroyed) {
            return
        }
        UblockInstaller.ensureInstalled(this, ButterRuntime.get(this)) { newlyInstalled ->
            Log.i(ButterRuntime.TAG, "ubo.firstRun installed=$newlyInstalled")
        }
    }

    /**
     * Reload entry point for the pull-to-refresh gesture in the navigation task.
     * Kept public so the nav layer can call it without owning the session.
     */
    fun reloadPage() {
        sessionController.reload()
    }

    /**
     * Back goes back in session history first; at the start of history the press
     * falls through to the platform, which finishes the activity.
     *
     * v0.2.1a: an HTML5 fullscreen page surface (Reddit's player fullscreen) is
     * dismissed before history, because nothing else consumes Back for it - the
     * old behaviour closed the app while the fullscreen video stayed on screen.
     */
    private fun installBackNavigation() {
        onBackPressedDispatcher.addCallback(
            this,
            object : OnBackPressedCallback(true) {
                override fun handleOnBackPressed() {
                    val fullscreen = PageFullscreen.isFullScreen(sessionController.session)
                    Log.i(
                        ButterRuntime.TAG,
                        "back.dispatch activity=Main canGoBack=${sessionController.canGoBack} " +
                            "action=${backAction(fullscreen)}",
                    )
                    if (fullscreen) {
                        PageFullscreen.exitIfActive(sessionController.session, "back")
                        return
                    }
                    if (NavState.overlayOpen) {
                        // Reddit's sheets/lightbox are page surfaces: dismiss them
                        // first, never leave the app with a modal still open.
                        Log.i(
                            ButterRuntime.TAG,
                            "back.overlay kind=${NavState.overlayKind ?: "unknown"}",
                        )
                        dismissPageOverlay()
                        return
                    }
                    if (sessionController.goBack()) {
                        return
                    }
                    Log.i(ButterRuntime.TAG, "back.finish")
                    isEnabled = false
                    onBackPressedDispatcher.onBackPressed()
                }
            },
        )
    }

    private fun backAction(fullscreen: Boolean): String = when {
        fullscreen -> "fullscreen"
        NavState.overlayOpen || sessionController.canGoBack -> "pop"
        else -> "close"
    }

    /**
     * Android 13+ needs POST_NOTIFICATIONS for the download progress
     * notification; API 26-28 needs WRITE_EXTERNAL_STORAGE for the legacy
     * Pictures/Movies save path. Both are best effort: media saving still works
     * without them on modern Android.
     */
    private fun requestMediaPermissions() {
        val needed = mutableListOf<String>()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            needed += Manifest.permission.POST_NOTIFICATIONS
        }
        if (Build.VERSION.SDK_INT <= Build.VERSION_CODES.P &&
            checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            needed += Manifest.permission.WRITE_EXTERNAL_STORAGE
        }
        if (needed.isNotEmpty()) {
            Log.i(ButterRuntime.TAG, "permissions.request ${needed.joinToString(",")}")
            requestPermissions(needed.toTypedArray(), REQUEST_MEDIA_PERMISSIONS)
        }
    }

    /**
     * Sends Escape into the page (Reddit's sheets close on Escape when the page
     * handles it) and, if the overlay state is still open shortly after, taps the
     * backdrop once. The skin reports the overlay state, so a page that does not
     * respond leaves the app usable instead of dropping the user to the launcher.
     */
    private fun dismissPageOverlay() {
        val downTime = SystemClock.uptimeMillis()
        geckoView.dispatchKeyEvent(KeyEvent(downTime, downTime, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_ESCAPE, 0))
        geckoView.dispatchKeyEvent(KeyEvent(downTime, downTime, KeyEvent.ACTION_UP, KeyEvent.KEYCODE_ESCAPE, 0))
        mainHandler.postDelayed({
            if (!NavState.overlayOpen || isFinishing || isDestroyed) {
                return@postDelayed
            }
            Log.i(ButterRuntime.TAG, "back.overlay.escapeMissed kind=${NavState.overlayKind}")
            val x = 24f
            val y = 320f
            val now = SystemClock.uptimeMillis()
            val down = MotionEvent.obtain(now, now, MotionEvent.ACTION_DOWN, x, y, 0)
            val up = MotionEvent.obtain(now, now + 40, MotionEvent.ACTION_UP, x, y, 0)
            geckoView.dispatchTouchEvent(down)
            geckoView.dispatchTouchEvent(up)
            down.recycle()
            up.recycle()
            // Last resort: if the reported overlay is not actually dismissible
            // (false positive from the page's hidden dialog containers), do not
            // trap the user - fall through to history/finish on this same press.
            mainHandler.postDelayed({
                if (!NavState.overlayOpen || isFinishing || isDestroyed) {
                    return@postDelayed
                }
                Log.i(
                    ButterRuntime.TAG,
                    "back.overlay.unresponsive kind=${NavState.overlayKind} -> history",
                )
                if (!sessionController.goBack()) {
                    finish()
                }
            }, 450L)
        }, 700L)
    }

    /**
     * Android 15 lays app windows out edge to edge when targetSdk is 35, so the
     * content container has to stay clear of the status and navigation bars.
     * The container is a plain FrameLayout: padding it keeps GeckoView's touch
     * mapping aligned with what is painted.
     *
     * The same pass records the bands the system may steal touches from
     * (navigation bar, system gestures, mandatory system gestures). The
     * long-press gate refuses to start inside them, which is what stops a
     * swipe-up-to-Home/Recents press from becoming a download hint (v0.2a).
     */
    private fun applySystemBarPadding(view: View) {
        view.setOnApplyWindowInsetsListener { v, insets ->
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                val bars = insets.getInsets(
                    WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout(),
                )
                val gestures = insets.getInsets(WindowInsets.Type.systemGestures())
                val mandatory = insets.getInsets(WindowInsets.Type.mandatorySystemGestures())
                systemBand.set(
                    maxOf(bars.left, gestures.left, mandatory.left),
                    maxOf(bars.top, gestures.top, mandatory.top),
                    maxOf(bars.right, gestures.right, mandatory.right),
                    maxOf(bars.bottom, gestures.bottom, mandatory.bottom),
                )
                Log.i(
                    ButterRuntime.TAG,
                    "window.insets bars=$bars gestures=$gestures mandatory=$mandatory " +
                        "band=$systemBand",
                )
                v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            } else {
                @Suppress("DEPRECATION")
                val left = insets.systemWindowInsetLeft
                @Suppress("DEPRECATION")
                val top = insets.systemWindowInsetTop
                @Suppress("DEPRECATION")
                val right = insets.systemWindowInsetRight
                @Suppress("DEPRECATION")
                val bottom = insets.systemWindowInsetBottom
                systemBand.set(left, top, right, bottom)
                Log.i(ButterRuntime.TAG, "window.insets band=$systemBand")
                v.setPadding(left, top, right, bottom)
            }
            insets
        }
    }

    override fun onDestroy() {
        if (::geckoView.isInitialized) {
            geckoView.releaseSession()
        }
        if (::sessionController.isInitialized) {
            sessionController.close()
        }
        Log.i(ButterRuntime.TAG, "activity.destroy")
        super.onDestroy()
    }

    private companion object {
        /**
         * Delay between the first page load finishing and starting the deferred
         * uBlock Origin install, so hydration is not raced by extension startup.
         */
        const val UBO_INSTALL_DELAY_MS = 1_500L

        /** POST_NOTIFICATIONS / legacy storage request code for M4. */
        const val REQUEST_MEDIA_PERMISSIONS = 4711
    }
}
