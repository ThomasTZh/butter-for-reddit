package io.github.thomastzh.butter

import android.content.Context
import android.util.Log
import java.util.Locale
import org.mozilla.geckoview.AllowOrDeny
import org.mozilla.geckoview.GeckoResult
import org.mozilla.geckoview.GeckoRuntime
import org.mozilla.geckoview.GeckoSession
import org.mozilla.geckoview.GeckoSessionSettings

/**
 * Owns Butter's single browsing session.
 *
 * M1 responsibilities:
 * - a persistent, non-private Gecko profile, so a Reddit login outlives the process;
 * - in-app navigation stays on reddit.com and its subdomains, everything else
 *   opens in the phone's browser and is denied in the engine;
 * - back/forward history state and the reload entry point pull-to-refresh uses later.
 */
class SessionController(
    context: Context,
    private val runtime: GeckoRuntime,
) : GeckoSession.ProgressDelegate, GeckoSession.NavigationDelegate {

    private val appContext = context.applicationContext

    val session: GeckoSession = GeckoSession(
        GeckoSessionSettings.Builder()
            // The default profile is persistent. `usePrivateMode(false)` is
            // explicit so a future refactor cannot silently drop Reddit logins.
            .usePrivateMode(false)
            .build(),
    )

    @Volatile
    var canGoBack: Boolean = false
        private set

    @Volatile
    var lastUrl: String? = null
        private set

    /** True after the first successful page stop; the very first load is never intercepted. */
    @Volatile
    private var feedLoadedOnce = false

    @Volatile
    private var lastInterceptedPostUrl: String? = null

    private var lastInterceptedAt = 0L

    @Volatile
    private var lastRouteInterceptUrl: String? = null

    private var lastRouteInterceptAt = 0L

    init {
        session.progressDelegate = this
        session.navigationDelegate = this
        // v0.2m: muted comment GIFs may autoplay; audible autoplay stays blocked.
        io.github.thomastzh.butter.media.AutoplayPolicy("feed").install(session)
        io.github.thomastzh.butter.skin.SkinBridge.setFeedSession(session)
        session.open(runtime)
        Log.i(
            TAG,
            "session.open privateMode=${session.settings.usePrivateMode} " +
                "contextId=${session.settings.contextId ?: "default"}",
        )
    }

    /** Every launch starts on the Reddit home feed. */
    fun loadHome() {
        loadUrl(ButterLinks.HOME_URL)
    }

    /** Loads a specific Reddit URL (used by the debug test hooks). */
    fun loadUrl(url: String) {
        Log.i(TAG, "load url=$url")
        session.loadUri(url)
    }

    /** Reload entry point for the pull-to-refresh gesture in the navigation task. */
    fun reload() {
        Log.i(TAG, "reload url=$lastUrl")
        session.reload()
    }

    /** @return true when the back press was consumed by session history. */
    fun goBack(): Boolean {
        if (!canGoBack) {
            Log.i(TAG, "history.back unavailable")
            return false
        }
        Log.i(TAG, "history.back url=$lastUrl")
        session.goBack()
        return true
    }

    fun close() {
        Log.i(TAG, "session.close")
        session.close()
    }

    /**
     * Cold-start home guard: Reddit's client router (or a stale task intent) can
     * land on a post page without a user action; acceptance step 1 requires the
     * home feed. While the guard is armed, a gesturless detour off home is
     * corrected once by loading home again. Any real user gesture disarms it, so
     * ordinary in-app navigation is untouched.
     */
    private var homeGuardArmed = false
    private var homeGuardUserGesture = false

    fun loadHomeGuarded() {
        homeGuardArmed = true
        homeGuardUserGesture = false
        Log.i(TAG, "nav.guard.armed")
        loadHome()
    }

    /**
     * Runs on the UI thread every time a page load stops; the pull-to-refresh
     * container uses it to retire its spinner.
     */
    var onPageStopped: (() -> Unit)? = null

    /**
     * Native long-press hook for the media menu. Called by the activity's
     * lifecycle-aware detector where GeckoView's context-menu event is swallowed
     * by Reddit's video player (post pages) or by the feed card overlay.
     *
     * The hint for a feed video is decided in
     * [io.github.thomastzh.butter.media.MediaContextMenu]: this method never
     * shows it by itself, because the detector also sees system-gesture presses
     * (swipe up to Home/Recents) that must never produce a toast (v0.2a).
     */
    fun mediaMenuLongPress(x: Float, y: Float) {
        val page = lastUrl ?: return
        (contentMenuDelegate as? io.github.thomastzh.butter.media.MediaContextMenu)
            ?.handleLongPress(page, x, y)
    }

    /**
     * Runs [action] once, on the UI thread, after the first real page load stops
     * (about:blank does not count). Used for deferred setup that must not race
     * the first navigation, such as installing the bundled blocker.
     */
    fun onFirstPageStop(action: () -> Unit) {
        firstPageStop = action
    }

    @Volatile
    private var firstPageStop: (() -> Unit)? = null

    /**
     * Content delegate (context menus for media). Assigned by MainActivity once
     * the activity is available; GeckoView calls it for long-press events.
     */
    var contentMenuDelegate: GeckoSession.ContentDelegate? = null
        set(value) {
            field = value
            session.contentDelegate = value
        }

    // --- GeckoSession.ProgressDelegate -------------------------------------

    override fun onPageStart(session: GeckoSession, url: String) {
        lastUrl = url
        io.github.thomastzh.butter.nav.NavState.onPageStarted()
        Log.i(TAG, "page.start url=$url")
    }

    override fun onPageStop(session: GeckoSession, success: Boolean) {
        if (success) feedLoadedOnce = true
        Log.i(TAG, "page.stop success=$success url=$lastUrl")
        onPageStopped?.invoke()
        if (homeGuardArmed) {
            when {
                homeGuardUserGesture -> {
                    homeGuardArmed = false
                    Log.i(TAG, "nav.guard.disarmed reason=userGesture")
                }
                ButterLinks.isHomeUrl(lastUrl) -> {
                    homeGuardArmed = false
                    Log.i(TAG, "nav.guard.disarmed reason=home")
                }
                lastUrl?.startsWith("http") == true -> {
                    Log.i(TAG, "nav.guard.restore from=${lastUrl} to=home")
                    homeGuardArmed = false
                    loadHome()
                }
                else -> {
                    // about:blank and other engine documents are the normal first
                    // stop of the home load; stay armed for the real result.
                    Log.i(TAG, "nav.guard.waiting url=${lastUrl}")
                }
            }
        }
        val url = lastUrl
        val callback = firstPageStop
        if (callback != null && url != null && url.startsWith("http")) {
            firstPageStop = null
            callback()
        }
    }

    // --- GeckoSession.NavigationDelegate -----------------------------------

    override fun onCanGoBack(session: GeckoSession, canGoBack: Boolean) {
        this.canGoBack = canGoBack
        Log.i(TAG, "history.canGoBack=$canGoBack")
    }

    override fun onLocationChange(
        session: GeckoSession,
        url: String?,
        permissions: MutableList<GeckoSession.PermissionDelegate.ContentPermission>,
        hasUserGesture: Boolean,
    ) {
        val previous = lastUrl
        Log.i(TAG, "location url=$url gesture=$hasUserGesture")
        lastUrl = url
        if (hasUserGesture) {
            homeGuardUserGesture = true
        }
        if (shouldInterceptPostRoute(previous, url, hasUserGesture)) {
            interceptPostRoute(url!!)
        }
    }

    /**
     * SPA route safety net: Reddit's comment pill can change the feed document's
     * route to /comments/ without a load request (pushState), so the navigation
     * guard never sees it. When that happens while the feed is the current page,
     * open the overlay and restore the feed route.
     */
    private fun shouldInterceptPostRoute(previous: String?, url: String?, gesture: Boolean): Boolean {
        if (!feedLoadedOnce || url == null) return false
        if (!url.contains("/comments/")) return false
        if (!ButterLinks.isInAppNavigation(url)) return false
        if (previous == null || previous.contains("/comments/")) return false
        // Only route changes away from a feed document, and never the very first load.
        return true
    }

    private fun interceptPostRoute(url: String) {
        val now = android.os.SystemClock.uptimeMillis()
        if (url == lastRouteInterceptUrl && now - lastRouteInterceptAt < 1500L) {
            Log.i(TAG, "nav.location.post.dedupe url=$url")
        } else {
            lastRouteInterceptUrl = url
            lastRouteInterceptAt = now
            Log.i(TAG, "nav.location.post url=$url")
            if (io.github.thomastzh.butter.overlay.PostOverlayActivity.isOpen) {
                Log.i(TAG, "nav.location.post.skip reason=overlay-open url=$url")
            } else {
                try {
                    appContext.startActivity(
                        io.github.thomastzh.butter.overlay.PostOverlayActivity.intent(appContext, url),
                    )
                } catch (e: Exception) {
                    Log.e(TAG, "nav.location.post.error ${e.javaClass.simpleName}: ${e.message}")
                }
            }
        }
        val restored = try {
            if (canGoBack) {
                session.goBack()
            } else {
                loadHome()
            }
            true
        } catch (e: Exception) {
            Log.e(TAG, "nav.location.restore.error ${e.javaClass.simpleName}: ${e.message}")
            false
        }
        Log.i(TAG, "nav.location.restore ok=$restored")
    }

    override fun onLoadRequest(
        session: GeckoSession,
        request: GeckoSession.NavigationDelegate.LoadRequest,
    ): GeckoResult<AllowOrDeny> {
        val uri = request.uri
        Log.i(
            TAG,
            "loadRequest uri=$uri target=${targetName(request.target)} " +
                "redirect=${request.isRedirect} gesture=${request.hasUserGesture}",
        )

        if (!ButterLinks.isInAppNavigation(uri)) {
            openInBrowser(uri)
            return GeckoResult.deny()
        }

        // Native fallback for the comment pill: Reddit can retarget the click
        // inside a closed shadow tree, so the skin cannot always stop it. A
        // top-level /comments/ load while the feed is current is denied and
        // handed to the post overlay instead of navigating the feed.
        if (shouldInterceptPostLoad(request)) {
            return interceptPostLoad(uri)
        }

        if (request.hasUserGesture) {
            homeGuardUserGesture = true
        }

        if (request.target == GeckoSession.NavigationDelegate.TARGET_WINDOW_NEW) {
            // Butter has a single session, so a Reddit target=_blank link is an
            // in-place navigation instead of a second window.
            Log.i(TAG, "loadRequest.inPlace uri=$uri")
            session.loadUri(uri)
            return GeckoResult.deny()
        }

        return GeckoResult.allow()
    }

    private fun shouldInterceptPostLoad(
        request: GeckoSession.NavigationDelegate.LoadRequest,
    ): Boolean {
        val uri = request.uri
        val current = lastUrl
        val feedIsCurrent = current != null && !current.contains("/comments/")
        val isCommentUrl = uri.contains("/comments/")
        if (!feedLoadedOnce || !feedIsCurrent || !isCommentUrl) return false
        if (request.isRedirect) return false
        if (request.target != GeckoSession.NavigationDelegate.TARGET_WINDOW_CURRENT) return false
        if (!ButterLinks.isInAppNavigation(uri)) return false
        return true
    }

    private fun interceptPostLoad(uri: String): GeckoResult<AllowOrDeny> {
        val now = android.os.SystemClock.uptimeMillis()
        if (uri == lastInterceptedPostUrl && now - lastInterceptedAt < 1500L) {
            Log.i(TAG, "nav.intercept.post.dedupe url=$uri")
            return GeckoResult.deny()
        }
        lastInterceptedPostUrl = uri
        lastInterceptedAt = now
        if (io.github.thomastzh.butter.overlay.PostOverlayActivity.isOpen) {
            Log.i(TAG, "nav.intercept.post.skip reason=overlay-open url=$uri")
            return GeckoResult.deny()
        }
        Log.i(TAG, "nav.intercept.post url=$uri")
        return try {
            appContext.startActivity(
                io.github.thomastzh.butter.overlay.PostOverlayActivity.intent(appContext, uri),
            )
            GeckoResult.deny()
        } catch (e: Exception) {
            Log.e(TAG, "nav.intercept.post.error ${e.javaClass.simpleName}: ${e.message}")
            GeckoResult.allow()
        }
    }

    override fun onNewSession(session: GeckoSession, uri: String): GeckoResult<GeckoSession>? {
        Log.i(TAG, "newSession uri=$uri")
        if (!ButterLinks.isInAppNavigation(uri)) {
            openInBrowser(uri)
        } else {
            // The load for ordinary target=_blank links is already handled in
            // onLoadRequest. A JS window.open() cannot be given its own session.
            Log.w(TAG, "newSession.denied single-session app uri=$uri")
        }
        // null cancels the request; window.open() then returns null to the page.
        return null
    }

    private fun openInBrowser(uri: String) {
        // v0.3.1c: the intent lives in ExternalLinks so the long-press link
        // dialog opens the browser through exactly the same routing.
        io.github.thomastzh.butter.media.ExternalLinks.openInBrowser(
            appContext,
            uri,
            logScope = "external",
        )
    }

    private fun targetName(target: Int): String = when (target) {
        GeckoSession.NavigationDelegate.TARGET_WINDOW_NEW -> "new"
        GeckoSession.NavigationDelegate.TARGET_WINDOW_CURRENT -> "current"
        else -> "none"
    }

    private companion object {
        const val TAG = ButterRuntime.TAG
    }
}

/**
 * Which URIs stay inside Butter.
 *
 * Reddit and its subdomains are in-app; every other host goes to the phone's
 * browser. Reddit's short domain `redd.it` is deliberately not treated as
 * Reddit, matching the M1 contract; revisit if short links matter.
 *
 * Host/scheme parsing is deliberately hand-rolled instead of using
 * `java.net.URI` (which throws on the raw characters browsers accept) or
 * `android.net.Uri` (not available in plain JVM unit tests).
 */
internal object ButterLinks {

    const val HOME_URL = "https://www.reddit.com/"

    private const val REDDIT_HOST = "reddit.com"

    /** True for the Reddit home feed in any of its URL spellings. */
    fun isHomeUrl(url: String?): Boolean {
        val normalized = url?.substringBefore('#')?.substringBefore('?')?.trimEnd('/') ?: return false
        return normalized == "https://www.reddit.com" ||
            normalized == "https://reddit.com" ||
            normalized == "http://www.reddit.com" ||
            normalized == "http://reddit.com"
    }

    /**
     * Reddit's share/short domains. They resolve to reddit.com, so opening them
     * in the phone browser surprises people; keep them in Butter like reddit.com.
     */
    private val REDDIT_SHARE_HOSTS = setOf("redd.it", "reddit.app.link")

    /** True when the URI should load inside Butter rather than externally. */
    fun isInAppNavigation(uri: String): Boolean {
        if (uri.isBlank()) {
            return false
        }
        return when (val scheme = schemeOf(uri)) {
            // Engine-generated documents (popups, error pages, inline data).
            null, "about", "data", "blob" -> true
            "http", "https" -> isRedditNavigationHost(hostOf(uri))
            else -> false
        }
    }

    fun isWebUri(uri: String): Boolean {
        val scheme = schemeOf(uri) ?: return false
        return scheme == "http" || scheme == "https"
    }

    fun isRedditHost(host: String?): Boolean {
        val normalized = host?.lowercase(Locale.ROOT)?.trimEnd('.') ?: return false
        return normalized == REDDIT_HOST || normalized.endsWith(".$REDDIT_HOST")
    }

    /** True for reddit.com and Reddit's share/short domains (redd.it, reddit.app.link). */
    fun isRedditNavigationHost(host: String?): Boolean {
        val normalized = host?.lowercase(Locale.ROOT)?.trimEnd('.') ?: return false
        if (isRedditHost(normalized)) {
            return true
        }
        return REDDIT_SHARE_HOSTS.any { share ->
            normalized == share || normalized.endsWith(".$share")
        }
    }

    /** Scheme before the first `:` that precedes any path separator. */
    private fun schemeOf(uri: String): String? {
        val colon = uri.indexOf(':')
        if (colon <= 0) return null
        val firstSeparator = uri.indexOfAny(charArrayOf('/', '?', '#'))
        if (firstSeparator in 0..<colon) return null
        val scheme = uri.substring(0, colon)
        val first = scheme.firstOrNull() ?: return null
        if (!first.isLetter()) return null
        return scheme.lowercase(Locale.ROOT)
    }

    /** Authority of a URI that contains `://`, without userinfo and port. */
    private fun hostOf(uri: String): String? {
        val marker = uri.indexOf("://")
        if (marker < 0) return null
        val authorityStart = marker + 3
        val authorityEnd = uri.indexOfAny(charArrayOf('/', '?', '#'), authorityStart)
            .let { if (it < 0) uri.length else it }
        var authority = uri.substring(authorityStart, authorityEnd)
        if (authority.isBlank()) return null

        val userInfo = authority.lastIndexOf('@')
        if (userInfo >= 0) {
            authority = authority.substring(userInfo + 1)
        }
        authority = if (authority.startsWith("[")) {
            // IPv6 literal: keep the brackets, drop anything after them.
            val close = authority.indexOf(']')
            if (close >= 0) authority.substring(0, close + 1) else authority
        } else {
            val port = authority.lastIndexOf(':')
            if (port >= 0 && authority.substring(port + 1).all { it.isDigit() }) {
                authority.substring(0, port)
            } else {
                authority
            }
        }
        return authority.lowercase(Locale.ROOT).trimEnd('.')
    }
}
