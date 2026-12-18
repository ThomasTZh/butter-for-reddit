package io.github.thomastzh.butter.overlay

import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.graphics.Rect
import android.os.Build
import android.os.Bundle
import android.util.Log
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.view.WindowInsets
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import io.github.thomastzh.butter.ButterLinks
import io.github.thomastzh.butter.ButterRuntime
import io.github.thomastzh.butter.media.LongPressGate
import io.github.thomastzh.butter.media.MediaContextMenu
import io.github.thomastzh.butter.media.PageFullscreen
import io.github.thomastzh.butter.nav.NavState
import org.mozilla.geckoview.AllowOrDeny
import org.mozilla.geckoview.GeckoResult
import org.mozilla.geckoview.GeckoRuntime
import org.mozilla.geckoview.GeckoSession
import org.mozilla.geckoview.GeckoSessionSettings
import org.mozilla.geckoview.GeckoView

/**
 * Fullscreen post overlay (t28).
 *
 * A second [GeckoSession] on the shared runtime loads the post while the feed
 * activity and its session stay alive underneath. Back walks the overlay's own
 * history first and then simply finishes this activity, so the feed document is
 * never reloaded and its scroll position is untouched.
 *
 * The skin extension content scripts match reddit.com globally, so the gallery
 * and video triggers, image save, settings row and long-press download all work
 * inside this session through the existing "butter" bridge and MediaBridge.
 */
class PostOverlayActivity : ComponentActivity() {

    private lateinit var runtime: GeckoRuntime
    private lateinit var session: GeckoSession
    private lateinit var geckoView: GeckoView
    private lateinit var mediaMenu: MediaContextMenu
    private var lastUrl: String? = null
    private var overlayCanGoBack = false
    private var closed = false

    private val mainHandler = android.os.Handler(android.os.Looper.getMainLooper())

    /** Lifecycle-aware long-press gate; see [LongPressGate] and v0.2a evidence. */
    private lateinit var longPressGate: LongPressGate

    /** Bands (screen px) reserved for system bars and system gestures. */
    private val systemBand = Rect()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val url = intent.getStringExtra(EXTRA_URL)?.trim().orEmpty()
        if (url.isBlank()) {
            Log.w(TAG, "overlay.skip reason=no-url")
            finish()
            return
        }
        Log.i(TAG, "overlay.open url=$url")
        isOpen = true

        runtime = ButterRuntime.get(this)
        session = GeckoSession(
            GeckoSessionSettings.Builder()
                .usePrivateMode(false)
                .build(),
        )
        mediaMenu = MediaContextMenu(this, runtime) { lastUrl }
        session.navigationDelegate = navigationDelegate
        session.contentDelegate = mediaMenu
        session.progressDelegate = progressDelegate
        // v0.2m: the overlay comments get the same muted-autoplay policy as the feed.
        io.github.thomastzh.butter.media.AutoplayPolicy("overlay").install(session)
        session.open(runtime)
        lastUrl = url

        val root = OverlayFrameLayout(this)
        root.setBackgroundColor(Color.BLACK)
        longPressGate = LongPressGate(this, "overlay", { safeContentRect(root) }) { x, y ->
            if (!isFinishing && !isDestroyed) {
                mediaMenu.handleLongPress(lastUrl, x, y)
            }
        }
        geckoView = GeckoView(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
            setSession(this@PostOverlayActivity.session)
        }
        val close = TextView(this).apply {
            text = "\u2715"
            setTextColor(Color.WHITE)
            textSize = 20f
            gravity = Gravity.CENTER
            setPadding(dp(10), dp(6), dp(10), dp(6))
            setBackgroundColor(0x66000000)
            contentDescription = "Close post overlay"
            layoutParams = FrameLayout.LayoutParams(dp(48), dp(48), Gravity.TOP or Gravity.END)
                .apply { topMargin = dp(10); marginEnd = dp(10) }
            setOnClickListener { close("button") }
        }
        applySystemBarInsets(root)
        root.addView(geckoView)
        root.addView(close)
        setContentView(root)
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() = onOverlayBack()
        })
        session.loadUri(url)
    }

    override fun onStart() {
        super.onStart()
        if (::mediaMenu.isInitialized) {
            mediaMenu.onActivityStarted()
        }
    }

    /**
     * v0.2.1a: this overlay's page can be left in HTML5 fullscreen when one of
     * Butter's own surfaces (the native player for a comment video) closes over
     * it. Exit it on the first resume after that surface so Back returns to the
     * post instead of a frozen fullscreen video.
     */
    override fun onResume() {
        super.onResume()
        if (::session.isInitialized) {
            PageFullscreen.onPageActivityResumed(session, "Overlay")
        }
    }

    override fun onPause() {
        if (::longPressGate.isInitialized) {
            longPressGate.cancel("activity-pause")
        }
        super.onPause()
    }

    override fun onStop() {
        if (::longPressGate.isInitialized) {
            longPressGate.cancel("activity-stop")
        }
        if (::mediaMenu.isInitialized) {
            mediaMenu.onActivityStopped()
        }
        super.onStop()
    }

    /**
     * Touchable content area for the long-press gate: the window minus the
     * status/navigation bar and the system gesture bands. Presses that start
     * there can be stolen by the system without an ACTION_CANCEL, so they must
     * not start a media action (v0.2a).
     */
    private fun safeContentRect(view: View): Rect {
        if (view.width == 0 || view.height == 0) {
            return Rect(0, 0, 0, 0)
        }
        return Rect(
            systemBand.left,
            systemBand.top,
            view.width - systemBand.right,
            view.height - systemBand.bottom,
        )
    }

    /**
     * Back leaves an HTML5 fullscreen page surface first (Reddit's player
     * fullscreen for a comment video) so one press closes the surface and the
     * next press walks this overlay's history / closes it as before.
     */
    private fun onOverlayBack() {
        val fullscreen = PageFullscreen.isFullScreen(session)
        val canGoBack = overlayCanGoBack
        Log.i(TAG, "back.dispatch activity=Overlay canGoBack=$canGoBack action=${if (fullscreen) "fullscreen" else if (canGoBack) "pop" else "close"}")
        Log.i(TAG, "overlay.back canGoBack=$canGoBack fullscreen=$fullscreen url=$lastUrl")
        if (fullscreen) {
            PageFullscreen.exitIfActive(session, "back")
            return
        }
        if (canGoBack) {
            session.goBack()
        } else {
            close("back")
        }
    }
    private fun close(reason: String) {
        if (closed) return
        closed = true
        Log.i(TAG, "overlay.close reason=$reason")
        // The overlay's skin messages may have left nav state set; the feed's
        // next back press must not consume a phantom overlay.
        NavState.clearOverlay()
        PageFullscreen.forget(session)
        runCatching { session.close() }
        finish()
    }

    private val navigationDelegate = object : GeckoSession.NavigationDelegate {
        override fun onLocationChange(
            session: GeckoSession,
            url: String?,
            permissions: MutableList<GeckoSession.PermissionDelegate.ContentPermission>,
            hasUserGesture: Boolean,
        ) {
            lastUrl = url
            Log.i(TAG, "overlay.location url=$url gesture=$hasUserGesture")
        }

        override fun onCanGoBack(session: GeckoSession, canGoBack: Boolean) {
            overlayCanGoBack = canGoBack
            Log.i(TAG, "overlay.canGoBack=$canGoBack")
        }

        override fun onLoadRequest(
            session: GeckoSession,
            request: GeckoSession.NavigationDelegate.LoadRequest,
        ): GeckoResult<AllowOrDeny> {
            val uri = request.uri
            Log.i(TAG, "overlay.loadRequest uri=$uri gesture=${request.hasUserGesture}")
            if (!ButterLinks.isInAppNavigation(uri)) {
                openInBrowser(uri)
                return GeckoResult.deny()
            }
            if (request.target == GeckoSession.NavigationDelegate.TARGET_WINDOW_NEW) {
                session.loadUri(uri)
                return GeckoResult.deny()
            }
            return GeckoResult.allow()
        }

        override fun onNewSession(session: GeckoSession, uri: String): GeckoResult<GeckoSession>? {
            Log.i(TAG, "overlay.newSession uri=$uri")
            if (!ButterLinks.isInAppNavigation(uri)) {
                openInBrowser(uri)
            }
            return null
        }
    }

    private val progressDelegate = object : GeckoSession.ProgressDelegate {
        override fun onPageStart(session: GeckoSession, url: String) {
            Log.i(TAG, "overlay.page.start url=$url")
        }

        override fun onPageStop(session: GeckoSession, success: Boolean) {
            Log.i(TAG, "overlay.page.stop success=$success url=$lastUrl")
        }
    }

    private fun openInBrowser(uri: String) {
        // v0.3.1c: same ExternalLinks routing as the feed session and the
        // long-press link dialog.
        io.github.thomastzh.butter.media.ExternalLinks.openInBrowser(
            this,
            uri,
            logScope = "overlay.external",
        )
    }

    /**
     * Insets the overlay content and records the bands the system may take a
     * touch from. The long-press gate refuses to start inside them, so a
     * swipe-up-to-Home/Recents on a post page cannot turn into a download
     * dialog after the app is gone (v0.2a).
     */
    private fun applySystemBarInsets(view: View) {
        view.setOnApplyWindowInsetsListener { v, insets ->
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                val bars = insets.getInsets(WindowInsets.Type.systemBars())
                val gestures = insets.getInsets(WindowInsets.Type.systemGestures())
                val mandatory = insets.getInsets(WindowInsets.Type.mandatorySystemGestures())
                systemBand.set(
                    maxOf(bars.left, gestures.left, mandatory.left),
                    maxOf(bars.top, gestures.top, mandatory.top),
                    maxOf(bars.right, gestures.right, mandatory.right),
                    maxOf(bars.bottom, gestures.bottom, mandatory.bottom),
                )
                Log.i(
                    TAG,
                    "overlay.insets bars=$bars gestures=$gestures mandatory=$mandatory " +
                        "band=$systemBand",
                )
                v.setPadding(0, bars.top, 0, bars.bottom)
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
                Log.i(TAG, "overlay.insets band=$systemBand")
                v.setPadding(left, top, right, bottom)
            }
            insets
        }
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        Log.i(TAG, "back.focus activity=Overlay hasFocus=$hasFocus")
    }

    override fun onDestroy() {
        isOpen = false
        Log.i(TAG, "back.finish activity=Overlay")
        mainHandler.removeCallbacksAndMessages(null)
        if (::session.isInitialized && !closed) {
            runCatching { session.close() }
        }
        super.onDestroy()
    }

    /** Feeds the long-press gate before GeckoView consumes the gesture. */
    private inner class OverlayFrameLayout(context: Context) : FrameLayout(context) {
        override fun dispatchTouchEvent(ev: MotionEvent): Boolean {
            if (::longPressGate.isInitialized) {
                longPressGate.onTouchEvent(ev)
            }
            return super.dispatchTouchEvent(ev)
        }
    }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()

    companion object {
        const val TAG = "ButterConsole"
        const val EXTRA_URL = "url"

        /** True while an overlay activity is alive; used to dedupe the skin and native paths. */
        @Volatile
        var isOpen: Boolean = false
            private set

        fun intent(context: Context, url: String): Intent =
            Intent(context, PostOverlayActivity::class.java).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                putExtra(EXTRA_URL, url)
            }
    }
}
