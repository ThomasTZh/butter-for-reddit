package io.github.thomastzh.butter.nav

import android.content.Context
import androidx.core.view.NestedScrollingChild3
import androidx.core.view.NestedScrollingChildHelper
import org.mozilla.geckoview.GeckoView

/**
 * GeckoView with the Android nested-scrolling protocol attached, so it can live
 * inside a [androidx.swiperefreshlayout.widget.SwipeRefreshLayout].
 *
 * GeckoView does not expose a scroll offset, so "am I at the top?" comes from the
 * page itself (the skin's content script reports `at_top` over the bridge, see
 * [NavState]). Nested scrolling is delegated to a [NestedScrollingChildHelper];
 * touch-down/up bracket a nested scroll so a parent can coordinate. The refresh
 * gesture itself is gated by `SwipeRefreshLayout.setOnChildScrollUpCallback` in
 * MainActivity, which is driven by [NavState.atTop].
 */
class NestedGeckoView(context: Context) : GeckoView(context), NestedScrollingChild3 {

    private val nestedScrollingHelper = NestedScrollingChildHelper(this).apply {
        isNestedScrollingEnabled = true
    }

    override fun setNestedScrollingEnabled(enabled: Boolean) {
        nestedScrollingHelper.isNestedScrollingEnabled = enabled
    }

    override fun isNestedScrollingEnabled(): Boolean =
        nestedScrollingHelper.isNestedScrollingEnabled

    override fun startNestedScroll(axes: Int): Boolean =
        nestedScrollingHelper.startNestedScroll(axes)

    override fun startNestedScroll(axes: Int, type: Int): Boolean =
        nestedScrollingHelper.startNestedScroll(axes, type)

    override fun stopNestedScroll() {
        nestedScrollingHelper.stopNestedScroll()
    }

    override fun stopNestedScroll(type: Int) {
        nestedScrollingHelper.stopNestedScroll(type)
    }

    override fun hasNestedScrollingParent(): Boolean =
        nestedScrollingHelper.hasNestedScrollingParent()

    override fun hasNestedScrollingParent(type: Int): Boolean =
        nestedScrollingHelper.hasNestedScrollingParent(type)

    override fun dispatchNestedScroll(
        dxConsumed: Int,
        dyConsumed: Int,
        dxUnconsumed: Int,
        dyUnconsumed: Int,
        offsetInWindow: IntArray?,
    ): Boolean = nestedScrollingHelper.dispatchNestedScroll(
        dxConsumed,
        dyConsumed,
        dxUnconsumed,
        dyUnconsumed,
        offsetInWindow,
    )

    override fun dispatchNestedScroll(
        dxConsumed: Int,
        dyConsumed: Int,
        dxUnconsumed: Int,
        dyUnconsumed: Int,
        offsetInWindow: IntArray?,
        type: Int,
    ): Boolean = nestedScrollingHelper.dispatchNestedScroll(
        dxConsumed,
        dyConsumed,
        dxUnconsumed,
        dyUnconsumed,
        offsetInWindow,
        type,
    )

    override fun dispatchNestedScroll(
        dxConsumed: Int,
        dyConsumed: Int,
        dxUnconsumed: Int,
        dyUnconsumed: Int,
        offsetInWindow: IntArray?,
        type: Int,
        consumed: IntArray,
    ) {
        nestedScrollingHelper.dispatchNestedScroll(
            dxConsumed,
            dyConsumed,
            dxUnconsumed,
            dyUnconsumed,
            offsetInWindow,
            type,
            consumed,
        )
    }

    override fun dispatchNestedPreScroll(
        dx: Int,
        dy: Int,
        consumed: IntArray?,
        offsetInWindow: IntArray?,
    ): Boolean = nestedScrollingHelper.dispatchNestedPreScroll(dx, dy, consumed, offsetInWindow)

    override fun dispatchNestedPreScroll(
        dx: Int,
        dy: Int,
        consumed: IntArray?,
        offsetInWindow: IntArray?,
        type: Int,
    ): Boolean = nestedScrollingHelper.dispatchNestedPreScroll(
        dx,
        dy,
        consumed,
        offsetInWindow,
        type,
    )

    override fun dispatchNestedFling(
        velocityX: Float,
        velocityY: Float,
        consumed: Boolean,
    ): Boolean = nestedScrollingHelper.dispatchNestedFling(velocityX, velocityY, consumed)

    override fun dispatchNestedPreFling(velocityX: Float, velocityY: Float): Boolean =
        nestedScrollingHelper.dispatchNestedPreFling(velocityX, velocityY)

    /* No nested scroll is started from touch events on purpose: GeckoView
     * reports no scroll deltas, and SwipeRefreshLayout (our nested parent)
     * refuses to intercept a drag while a touch nested scroll is in progress, so
     * auto-starting one would make pull-to-refresh impossible. The NestedScrolling
     * protocol stays implemented for other parents and for future delta sources;
     * the refresh container gates itself through NavState.atTop instead. */
}
