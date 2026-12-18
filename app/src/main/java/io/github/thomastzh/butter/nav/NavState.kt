package io.github.thomastzh.butter.nav

import android.util.Log

/**
 * Navigation state reported by the skin's content script over the existing
 * `butter` native bridge. [NavBridge] parses the messages; the activity reads the
 * state to decide what a back press means and whether pull-to-refresh may start.
 *
 * Defaults are deliberately conservative: with no signal yet, back walks history
 * and pull-to-refresh is allowed only when the page reports the top.
 */
object NavState {

    private const val TAG = "ButterConsole"

    @Volatile
    var overlayOpen: Boolean = false
        private set

    @Volatile
    var overlayKind: String? = null
        private set

    @Volatile
    var atTop: Boolean = true
        private set

    /** True once the content script reported overlay or scroll state. */
    @Volatile
    var hasSignal: Boolean = false
        private set

    fun updateOverlay(open: Boolean, kind: String?) {
        val changed = open != overlayOpen || kind != overlayKind
        overlayOpen = open
        overlayKind = if (open) kind else null
        hasSignal = true
        if (changed) {
            Log.i(TAG, "nav.overlay open=$open kind=${overlayKind ?: "none"}")
        }
    }

    fun updateAtTop(atTop: Boolean) {
        if (atTop != this.atTop) {
            Log.i(TAG, "nav.atTop=$atTop")
        }
        this.atTop = atTop
        hasSignal = true
    }

    /**
     * Called by SessionController when a new top-level page starts: overlays of
     * the previous page are gone and the new page starts at the top until its own
     * content script reports otherwise.
     */
    fun onPageStarted() {
        overlayOpen = false
        overlayKind = null
        atTop = true
    }

    /**
     * The post overlay closed: drop any Reddit sheet/lightbox state it reported
     * but keep the feed's atTop/scroll signal, which the paused feed never
     * changed. Resetting atTop here made pull-to-refresh swallow upward drags
     * after every overlay close.
     */
    fun clearOverlay() {
        if (overlayOpen || overlayKind != null) {
            Log.i(TAG, "nav.overlay clear (feed atTop=$atTop preserved)")
        }
        overlayOpen = false
        overlayKind = null
    }

    /** Test/reset hook; not used by the app at runtime. */
    fun reset() {
        overlayOpen = false
        overlayKind = null
        atTop = true
        hasSignal = false
    }
}
