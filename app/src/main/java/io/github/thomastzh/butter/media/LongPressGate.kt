package io.github.thomastzh.butter.media

import android.content.Context
import android.graphics.Rect
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.view.MotionEvent
import android.view.ViewConfiguration

/**
 * Long-press detection for the media download menu, with lifecycle control and
 * system-gesture awareness.
 *
 * [android.view.GestureDetector] is not enough on Android 15 gesture
 * navigation: a swipe up from the bottom gesture bar to Home or Recents is
 * taken over by the system after ACTION_DOWN, and the app never receives
 * ACTION_UP or ACTION_CANCEL. GestureDetector's 500 ms timer then fires a
 * "long press" while the app is already leaving the foreground. That was the
 * stray "Open the post to download the video" toast (v0.2a): the press was the
 * start of a close gesture, not a press on a post.
 *
 * This gate therefore:
 * - only starts a press inside [boundsProvider], i.e. outside the status bar,
 *   the navigation bar and the system gesture bands (bottom Home/Recents area,
 *   left/right back areas). A press that starts there belongs to the system, so
 *   its timer must never run app actions;
 * - cancels on ACTION_UP, ACTION_CANCEL, movement past touch slop, an extra
 *   pointer, or an explicit [cancel] from the activity lifecycle;
 * - uses [LONG_PRESS_TIMEOUT_MS] (700 ms) instead of Android's 500 ms, so a
 *   slow scroll start or a deliberate system gesture is not misread as a press.
 *
 * The gate never consumes the event; it only observes it, exactly like the
 * GestureDetector it replaces.
 */
class LongPressGate(
    context: Context,
    private val label: String,
    private val boundsProvider: () -> Rect?,
    private val onLongPress: (Float, Float) -> Unit,
) {

    private val handler = Handler(Looper.getMainLooper())
    private val touchSlop = ViewConfiguration.get(context).scaledTouchSlop

    private var tracking = false
    private var downX = 0f
    private var downY = 0f

    private val fire = Runnable {
        if (!tracking) {
            return@Runnable
        }
        tracking = false
        Log.i(TAG, "gesture.longpress source=$label x=$downX y=$downY")
        onLongPress(downX, downY)
    }

    /** Feed one dispatched touch event to the gate. */
    fun onTouchEvent(ev: MotionEvent) {
        when (ev.actionMasked) {
            MotionEvent.ACTION_DOWN -> begin(ev)
            MotionEvent.ACTION_MOVE -> {
                if (tracking) {
                    val dx = ev.x - downX
                    val dy = ev.y - downY
                    if (dx * dx + dy * dy > touchSlop.toFloat() * touchSlop) {
                        cancelInternal()
                    }
                }
            }
            MotionEvent.ACTION_POINTER_DOWN -> cancelInternal()
            MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> cancelInternal()
        }
    }

    /**
     * Drops any pending press. Called from the activity lifecycle (onPause/
     * onStop) so a press that never got its UP/CANCEL cannot run after the app
     * is no longer in front.
     */
    fun cancel(reason: String) {
        if (tracking) {
            Log.i(TAG, "gesture.longpress.cancel source=$label reason=$reason")
        }
        cancelInternal()
    }

    private fun begin(ev: MotionEvent) {
        cancelInternal()
        val bounds = boundsProvider()
        if (bounds == null || !bounds.contains(ev.x.toInt(), ev.y.toInt())) {
            // System bar / system gesture band: the system owns this press and
            // may steal it without delivering UP/CANCEL. Never start a timer.
            Log.i(
                TAG,
                "gesture.press.skip source=$label reason=system-band x=${ev.x} y=${ev.y}",
            )
            return
        }
        tracking = true
        downX = ev.x
        downY = ev.y
        handler.postDelayed(fire, LONG_PRESS_TIMEOUT_MS)
    }

    private fun cancelInternal() {
        handler.removeCallbacks(fire)
        tracking = false
    }

    companion object {
        private const val TAG = "ButterConsole"

        /**
         * Android's own long-press timeout is 500 ms. The extra 200 ms gives a
         * scrolling start and the system gesture recogniser time to win, so a
         * press that is really a swipe never becomes a download action.
         */
        const val LONG_PRESS_TIMEOUT_MS = 700L
    }
}
