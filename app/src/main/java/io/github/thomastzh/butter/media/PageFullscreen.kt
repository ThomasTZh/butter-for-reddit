package io.github.thomastzh.butter.media

import android.os.Handler
import android.os.Looper
import android.util.Log
import java.util.WeakHashMap
import org.mozilla.geckoview.GeckoSession

/**
 * v0.2.1a: tracks HTML5 fullscreen state per [GeckoSession] and keeps Butter's
 * own surfaces from leaving the page waiting in fullscreen behind them.
 *
 * Device finding (`docs/evidence/v021/stuck-player/`, build `647090ce…`): a
 * double tap on an inline video makes Reddit's own player request DOM
 * fullscreen in the page, milliseconds before the skin's `open_player` reaches
 * native and [io.github.thomastzh.butter.player.PlayerActivity] starts. The
 * native navigation itself is correct (task stack
 * `[MainActivity, PlayerActivity]` -> `[MainActivity]`, `back.dispatch
 * activity=Player … action=close`, `player.close reason=back`,
 * `back.finish activity=Player`), but the *page* underneath stays in
 * fullscreen: GeckoView keeps painting the frozen fullscreen video with no page
 * chrome, DOM fullscreen adds no history entry and nothing consumes Back for
 * it. A second Back then closed the app while the fullscreen video stayed on
 * screen; only a reload escaped. That is the "stuck in the overlay video
 * player" the user reported.
 *
 * The rule enforced here: **a Butter surface never leaves the page in
 * fullscreen behind it**. Two moments matter:
 *
 * - the page enters fullscreen while one of our surfaces covers it. Exiting
 *   inside the enter callback is too early - the fullscreen transition is still
 *   running and the engine answers `TypeError: Not in fullscreen mode`
 *   (measured: request 20 ms after `onFullScreen(true)`). The exit is
 *   therefore scheduled after [EXIT_SETTLE_MS] and retried [MAX_ATTEMPTS]
 *   times while the engine still reports fullscreen;
 * - the surface closes and the page activity resumes: any fullscreen still
 *   active is exited there immediately (the state is fully established by
 *   then), which is the guarantee Back returns to the real screen.
 *
 * The engine confirms the exit with `onFullScreen(false)`; until that arrives
 * the session stays marked active so a later resume can retry instead of
 * believing a stale "exited" state.
 *
 * All calls arrive on the main thread (GeckoView delegates and activity
 * lifecycle); state is synchronized so a future background caller is safe.
 */
object PageFullscreen {

    private const val TAG = "ButterConsole"

    /**
     * Wait before asking the engine to exit a fullscreen requested while our
     * surface was opening: measured, an exit dispatched 20 ms after
     * `onFullScreen(true)` is rejected because the transition has not finished.
     */
    private const val EXIT_SETTLE_MS = 400L

    /** Retry spacing and cap for a page that stays in fullscreen. */
    private const val EXIT_RETRY_MS = 700L
    private const val MAX_ATTEMPTS = 3

    private val mainHandler = Handler(Looper.getMainLooper())

    /** Sessions the engine reports as fullscreen, with the owning activity label. */
    private val active = WeakHashMap<GeckoSession, String>()

    /** Exit attempts per session since the last engine-confirmed enter. */
    private val attempts = WeakHashMap<GeckoSession, Int>()

    /**
     * The most recent Butter surface opened over a page (`player`, `gallery`,
     * `overlay`). Consumed by the page activity's first resume, so an ordinary
     * app foreground never exits a fullscreen the user asked for.
     */
    private var coveringSurface: String? = null

    /** Latest engine notification: enter/leave DOM fullscreen for [session]. */
    fun onFullScreenChanged(session: GeckoSession, fullScreen: Boolean, owner: String) {
        if (!fullScreen) {
            synchronized(this) {
                active.remove(session)
                attempts.remove(session)
            }
            Log.i(TAG, "page.fullscreen exit activity=$owner engine=true")
            return
        }
        synchronized(this) {
            active[session] = owner
            attempts[session] = 0
        }
        val covering = synchronized(this) { coveringSurface }
        Log.i(TAG, "page.fullscreen enter activity=$owner covering=${covering ?: "none"}")
        if (covering != null) {
            // Too early to ask the engine here (see EXIT_SETTLE_MS): schedule
            // the first attempt instead of dispatching it in the enter callback.
            scheduleExitAttempt(session, "covered-by-$covering", EXIT_SETTLE_MS)
        }
    }

    /** True while [session] is in DOM fullscreen according to the engine. */
    fun isFullScreen(session: GeckoSession?): Boolean {
        if (session == null) {
            return false
        }
        return synchronized(this) { active.containsKey(session) }
    }

    /**
     * Records that a Butter fullscreen surface was opened over the page, so the
     * page activity's next resume can drop a fullscreen the page kept. Called
     * right before the surface activity starts; a later surface overwrites the
     * label (the newest one owns the Back that resumes the page).
     */
    fun noteSurfaceOpened(surface: String) {
        synchronized(this) { coveringSurface = surface }
        Log.i(TAG, "page.fullscreen.surface open=$surface")
    }

    /**
     * Called from a page activity's `onResume`. Consumes the covering marker
     * (whether or not a fullscreen is active, so it cannot leak into a later
     * user-requested fullscreen) and exits a fullscreen the page kept while our
     * surface was on top.
     *
     * @return true when an exit was requested.
     */
    fun onPageActivityResumed(session: GeckoSession?, label: String): Boolean {
        val surface = synchronized(this) {
            coveringSurface.also { coveringSurface = null }
        }
        if (surface == null) {
            return false
        }
        Log.i(TAG, "page.fullscreen.resume activity=$label surface=$surface")
        if (session == null || !isFullScreen(session)) {
            Log.i(TAG, "page.fullscreen.resume activity=$label state=normal")
            return false
        }
        val reason = "resume-$label-after-$surface"
        synchronized(this) { attempts[session] = 0 }
        // The state is fully established by now; ask immediately and retry if
        // the engine still reports fullscreen.
        requestExit(session, reason)
        scheduleExitAttempt(session, reason, EXIT_RETRY_MS)
        return true
    }

    /** Exits DOM fullscreen on [session] when it is active; true if requested. */
    fun exitIfActive(session: GeckoSession?, reason: String): Boolean {
        if (session == null || !isFullScreen(session)) {
            return false
        }
        requestExit(session, reason)
        scheduleExitAttempt(session, reason, EXIT_RETRY_MS)
        return true
    }

    /** Exits every tracked fullscreen; used before launching a covering surface. */
    fun exitAllActive(reason: String): Int {
        val sessions = synchronized(this) { active.keys.toList() }
        for (session in sessions) {
            requestExit(session, reason)
            scheduleExitAttempt(session, reason, EXIT_RETRY_MS)
        }
        return sessions.size
    }

    /** Drops the state of a session that is being closed (overlay teardown). */
    fun forget(session: GeckoSession?) {
        if (session == null) {
            return
        }
        val wasActive = synchronized(this) {
            attempts.remove(session)
            active.remove(session) != null
        }
        Log.i(TAG, "page.fullscreen.forget sessionActive=$wasActive")
    }

    /**
     * Asks the engine to leave fullscreen. The session stays marked active until
     * `onFullScreen(false)` arrives, so a rejected request can be retried.
     */
    private fun requestExit(session: GeckoSession, reason: String) {
        val owner: String?
        val attempt: Int
        synchronized(this) {
            owner = active[session]
            attempt = (attempts[session] ?: 0) + 1
            attempts[session] = attempt
        }
        Log.i(
            TAG,
            "page.fullscreen.exit.request activity=${owner ?: "unknown"} reason=$reason " +
                "attempt=$attempt",
        )
        runOnMain {
            try {
                session.exitFullScreen()
            } catch (error: Exception) {
                Log.w(
                    TAG,
                    "page.fullscreen.exit.error reason=$reason " +
                        "${error.javaClass.simpleName}: ${error.message}",
                )
            }
        }
    }

    /**
     * One delayed retry while the engine still reports fullscreen. Each retry
     * reschedules itself until [MAX_ATTEMPTS] is reached, so the page activity
     * resume path has a clean state even if the first request raced the
     * fullscreen transition.
     */
    private fun scheduleExitAttempt(session: GeckoSession, reason: String, delayMs: Long) {
        mainHandler.postDelayed({
            if (!isFullScreen(session)) {
                return@postDelayed
            }
            if (attempts(session) >= MAX_ATTEMPTS) {
                Log.w(
                    TAG,
                    "page.fullscreen.exit.gaveUp reason=$reason attempts=${attempts(session)}",
                )
                return@postDelayed
            }
            requestExit(session, reason)
            scheduleExitAttempt(session, reason, EXIT_RETRY_MS)
        }, delayMs)
    }

    private fun attempts(session: GeckoSession): Int =
        synchronized(this) { attempts[session] ?: 0 }

    private fun runOnMain(block: () -> Unit) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            block()
        } else {
            mainHandler.post(block)
        }
    }
}
