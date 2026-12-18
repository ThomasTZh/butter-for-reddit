package io.github.thomastzh.butter.media

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.util.Log
import io.github.thomastzh.butter.ButterLinks

/**
 * Opens a URL in the phone's browser with Butter's external-link routing.
 *
 * This is the exact intent [io.github.thomastzh.butter.SessionController] uses
 * when a page navigates off reddit.com: ACTION_VIEW, CATEGORY_BROWSABLE for
 * http(s) (so a web link reaches a browser, not an app claiming the scheme) and
 * FLAG_ACTIVITY_NEW_TASK from an application context. The post overlay and the
 * v0.3.1c long-press link dialog share it, so "Open in browser" is the same
 * path everywhere.
 *
 * [logScope] keeps the existing log names: `external.*` for the feed session,
 * `overlay.external.*` for the post overlay.
 */
object ExternalLinks {

    private const val TAG = "ButterConsole"

    /** @return true when a handler activity was started. */
    fun openInBrowser(context: Context, uri: String, logScope: String = "external"): Boolean {
        val intent = Intent(Intent.ACTION_VIEW, Uri.parse(uri)).apply {
            if (ButterLinks.isWebUri(uri)) {
                addCategory(Intent.CATEGORY_BROWSABLE)
            }
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        return try {
            context.startActivity(intent)
            Log.i(TAG, "$logScope.open uri=$uri")
            true
        } catch (e: ActivityNotFoundException) {
            Log.w(TAG, "$logScope.noHandler uri=$uri")
            false
        } catch (e: SecurityException) {
            Log.w(TAG, "$logScope.deniedBySystem uri=$uri")
            false
        }
    }
}
