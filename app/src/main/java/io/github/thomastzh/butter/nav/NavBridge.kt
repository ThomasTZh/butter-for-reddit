package io.github.thomastzh.butter.nav

import android.util.Log
import org.json.JSONObject
import org.mozilla.gecko.util.GeckoBundle

/**
 * Native receiver for the skin's navigation messages, forwarded by
 * `SkinBridge.onMessage` with one line:
 *
 * ```
 * NavBridge.handle(json)?.let { return GeckoResult.fromValue(it) }
 * ```
 *
 * Payloads (one-shot, no ports):
 * - `{type:"overlay_state", open:Boolean, kind:"options_sheet"|"share_sheet"|
 *    "lightbox"|"dialog"}` - a Reddit overlay opened/closed; back must dismiss it
 *    before walking history.
 * - `{type:"at_top", atTop:Boolean}` - page scroll crossed the top; gates
 *    pull-to-refresh so it never fires mid-feed.
 *
 * Returns null for other message types so the skin bridge keeps handling them.
 */
object NavBridge {

    private const val TAG = "ButterConsole"

    fun handle(payload: JSONObject): GeckoBundle? {
        return when (payload.optString("type")) {
            "overlay_state" -> {
                val open = payload.optBoolean("open", false)
                val kind = payload.optString("kind").takeIf { it.isNotBlank() }
                Log.i(TAG, "nav.bridge.overlay open=$open kind=${kind ?: "none"}")
                NavState.updateOverlay(open, kind)
                reply("overlay_state", true)
            }

            "at_top" -> {
                val atTop = payload.optBoolean("atTop", true)
                Log.i(TAG, "nav.bridge.atTop=$atTop")
                NavState.updateAtTop(atTop)
                reply("at_top", true)
            }

            else -> null
        }
    }

    private fun reply(type: String, ok: Boolean): GeckoBundle = GeckoBundle().apply {
        putBoolean("ok", ok)
        putString("type", type)
    }
}
