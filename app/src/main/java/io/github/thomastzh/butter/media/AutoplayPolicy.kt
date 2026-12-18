package io.github.thomastzh.butter.media

import android.util.Log
import org.mozilla.geckoview.GeckoResult
import org.mozilla.geckoview.GeckoSession

/**
 * v0.2m: muted-autoplay policy for the page sessions.
 *
 * GeckoView 153 exposes **no** autoplay policy on GeckoRuntimeSettings or
 * GeckoSessionSettings: javap finds no `setAutoplayDefault`/`AUTOPLAY_DEFAULT_*`
 * anywhere in the AAR (only the permission constants below mention autoplay).
 * The supported control surface is the content-permission delegate: the engine
 * asks for `PERMISSION_AUTOPLAY_INAUDIBLE` / `PERMISSION_AUTOPLAY_AUDIBLE`, and
 * the interface's default answer is `VALUE_PROMPT`, which the engine treats as
 * a refusal. That is why a muted, looping, playsinline comment GIF still failed
 * `video.play()` with NotAllowedError on device.
 *
 * This delegate answers:
 * - inaudible (muted) autoplay → ALLOW  (comment GIFs may animate by themselves)
 * - audible autoplay           → DENY   (never enabled here or anywhere else)
 * - every other permission     → PROMPT (the interface default, unchanged)
 *
 * The other delegate callbacks (`onAndroidPermissionsRequest`,
 * `onMediaPermissionRequest`) are inherited defaults, so no other permission
 * behaviour changes. The player and gallery are native playback and unaffected.
 */
class AutoplayPolicy(private val sessionLabel: String) : GeckoSession.PermissionDelegate {

    /** Log an autoplay decision once per permission type, not per retry. */
    private val loggedTypes = mutableSetOf<Int>()

    fun install(session: GeckoSession) {
        session.permissionDelegate = this
        Log.i(
            TAG,
            "autoplay.policy value=inaudible:allow,audible:deny session=$sessionLabel",
        )
    }

    override fun onContentPermissionRequest(
        session: GeckoSession,
        permission: GeckoSession.PermissionDelegate.ContentPermission,
    ): GeckoResult<Int> {
        val decision = when (permission.permission) {
            GeckoSession.PermissionDelegate.PERMISSION_AUTOPLAY_INAUDIBLE ->
                GeckoSession.PermissionDelegate.ContentPermission.VALUE_ALLOW

            GeckoSession.PermissionDelegate.PERMISSION_AUTOPLAY_AUDIBLE ->
                GeckoSession.PermissionDelegate.ContentPermission.VALUE_DENY

            else -> GeckoSession.PermissionDelegate.ContentPermission.VALUE_PROMPT
        }
        if (isAutoplay(permission.permission) && loggedTypes.add(permission.permission)) {
            val type = if (permission.permission ==
                GeckoSession.PermissionDelegate.PERMISSION_AUTOPLAY_INAUDIBLE
            ) {
                "inaudible"
            } else {
                "audible"
            }
            val answer = if (decision ==
                GeckoSession.PermissionDelegate.ContentPermission.VALUE_ALLOW
            ) {
                "allow"
            } else {
                "deny"
            }
            Log.i(
                TAG,
                "autoplay.permission session=$sessionLabel type=$type decision=$answer " +
                    "uri=${permission.uri}",
            )
        }
        return GeckoResult.fromValue(decision)
    }

    private fun isAutoplay(permissionType: Int): Boolean =
        permissionType == GeckoSession.PermissionDelegate.PERMISSION_AUTOPLAY_INAUDIBLE ||
            permissionType == GeckoSession.PermissionDelegate.PERMISSION_AUTOPLAY_AUDIBLE

    private companion object {
        const val TAG = "ButterConsole"
    }
}
