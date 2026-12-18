package io.github.thomastzh.butter.skin

import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.widget.Toast
import io.github.thomastzh.butter.media.MediaBridge
import io.github.thomastzh.butter.nav.NavBridge
import io.github.thomastzh.butter.settings.ButterSettings
import io.github.thomastzh.butter.settings.RedditLinks
import io.github.thomastzh.butter.settings.SettingsApplier
import org.json.JSONObject
import org.mozilla.gecko.util.GeckoBundle
import org.mozilla.geckoview.GeckoResult
import org.mozilla.geckoview.GeckoRuntime
import org.mozilla.geckoview.WebExtension

/**
 * Native half of the Butter skin bridge (M3a).
 *
 * The bundled WebExtension in `//skin` is installed from the app assets with
 * `WebExtensionController.installBuiltIn` (`resource://android/assets/skin/`)
 * and its content script reports through
 * `runtime.sendNativeMessage("butter", …)`:
 *
 * ```
 * content_skin.js -> background.js -> sendNativeMessage("butter") -> SkinBridge
 * ```
 *
 * The extension needs `geckoViewAddons` plus `nativeMessaging` in its manifest
 * for these APIs; `install()` (as opposed to `installBuiltIn`) rejects the
 * assets URI with an InstallException on this engine build.
 *
 * The only message v1 needs is `open_app_settings`: the skin's marker badge
 * (debug) or, from M3c on, the injected row in Reddit's user menu asks the app
 * to open [SETTINGS_ACTIVITY]. Until that activity exists the bridge answers
 * with a stub toast instead, so the path can be verified end to end before M3c
 * lands.
 *
 * Replies must be [GeckoBundle] (or a primitive). Returning an
 * `org.json.JSONObject` reaches the app code but the extension's
 * `sendNativeMessage` promise then rejects with "An unexpected error occurred";
 * GeckoBundle replies round-trip cleanly (verified on the device).
 *
 * Everything this bridge learns is logged to logcat under [TAG]
 * (`ButterConsole`). Content-script `[butter]` lines land under the engine's
 * `Isolated Web Content` tag and background-page lines under `GeckoConsole`;
 * GeckoView 153 has no ConsoleDelegate to re-tag them, so the team filter is
 * `adb logcat -d | grep -a '\[butter'` (see docs/SKIN-RULES.md).
 */
object SkinBridge {

    const val TAG = "ButterConsole"

    /** Native application name the extension sends to. */
    const val NATIVE_APP = "butter"

    /** GeckoView bundles the skin from app assets through this URI. */
    const val SKIN_URI = "resource://android/assets/skin/"

    /** Must match browser_specific_settings.gecko.id in skin/manifest.json. */
    const val EXTENSION_ID = "skin@butter.app"

    /** Created in M3c; absent until then and reported as a stub toast. */
    const val SETTINGS_ACTIVITY = "io.github.thomastzh.butter.settings.SettingsActivity"

    private const val STUB_TOAST = "App settings arrive in M3c"

    private val mainHandler = Handler(Looper.getMainLooper())

    /** One-shot in-app navigation request returned on the next get_settings. */
    @Volatile
    private var pendingNavigation: String? = null

    @Volatile
    private var appContext: Context? = null

    @Volatile
    private var extension: WebExtension? = null

    private var installStarted = false

    /**
     * Installs the bundled skin once per process and registers the message
     * delegate. Safe to call more than once; failures are logged and leave the
     * app usable without a skin.
     */
    fun install(context: Context, runtime: GeckoRuntime) {
        synchronized(this) {
            if (installStarted) {
                return
            }
            installStarted = true
            appContext = context.applicationContext
        }
        // Load the stored settings before the first page so the content script
        // gets the right snapshot when it asks on boot.
        SettingsApplier.start(context.applicationContext)

        Log.i(TAG, "skin.install uri=$SKIN_URI app=$NATIVE_APP method=installBuiltIn")
        runtime.webExtensionController.installBuiltIn(SKIN_URI).accept(
            GeckoResult.Consumer<WebExtension> { installed ->
                if (installed != null) {
                    onInstalled(installed)
                }
            },
            GeckoResult.Consumer<Throwable> { error ->
                // An already-registered built-in extension falls through here
                // on some engine builds; ensureBuiltIn returns the existing one.
                Log.w(
                    TAG,
                    "skin.install installBuiltIn failed: ${error?.javaClass?.name}: " +
                        "${error?.message}; retrying with ensureBuiltIn",
                )
                runtime.webExtensionController.ensureBuiltIn(SKIN_URI, EXTENSION_ID).accept(
                    GeckoResult.Consumer<WebExtension> { installed ->
                        if (installed != null) {
                            onInstalled(installed)
                        }
                    },
                    GeckoResult.Consumer<Throwable> { ensureError ->
                        Log.e(
                            TAG,
                            "skin.install ensureBuiltIn failed: ${ensureError?.javaClass?.name}: " +
                                "${ensureError?.message}",
                        )
                    },
                )
            },
        )
    }

    private fun onInstalled(installed: WebExtension) {
        extension = installed
        installed.setMessageDelegate(messageDelegate, NATIVE_APP)
        val meta = installed.metaData
        Log.i(
            TAG,
            "skin.install ok id=${installed.id} version=${meta.version} " +
                "temporary=${meta.temporary} enabled=${meta.enabled} " +
                "signedState=${meta.signedState} builtIn=${installed.isBuiltIn} nativeApp=$NATIVE_APP",
        )
    }

    /**
     * The feed activity's GeckoSession. Navigation state messages (at_top,
     * overlay_state) are only accepted from this session; the post overlay's
     * second session must not overwrite the feed's pull-to-refresh state.
     */
    @Volatile
    private var feedSession: org.mozilla.geckoview.GeckoSession? = null

    fun setFeedSession(session: org.mozilla.geckoview.GeckoSession) {
        feedSession = session
    }

    /** True once the extension was installed and the delegate registered. */
    fun isInstalled(): Boolean = extension != null

    private val messageDelegate = object : WebExtension.MessageDelegate {
        override fun onMessage(
            nativeApp: String,
            message: Any,
            sender: WebExtension.MessageSender,
        ): GeckoResult<Any> {
            val json = asJsonObject(message)
            val type = json.optString("type")
            Log.i(
                TAG,
                "skin.bridge message app=$nativeApp type=$type " +
                    "sender=${sender.url} env=${sender.environmentType}",
            )

            // M5 nav bridge: overlay_state/at_top are consumed here; returns
            // null for the skin's own message types so they fall through.
            // Only the feed session may drive NavState: the overlay session is a
            // separate post document and its at_top/overlay state would corrupt
            // the feed's pull-to-refresh gate after the overlay closes.
            // Native messaging is relayed through the extension background page,
            // so sender.session is null and the URL is the moz-extension page:
            // the two GeckoSessions cannot be told apart here. The feed is
            // inert while the post overlay is open, so every at_top/overlay_state
            // arriving in that window belongs to the overlay and must not touch
            // the feed's pull-to-refresh state.
            val overlayOpen = io.github.thomastzh.butter.overlay.PostOverlayActivity.isOpen
            if ((type == "at_top" || type == "overlay_state") && overlayOpen) {
                Log.i(TAG, "nav.bridge.skip reason=overlay-open type=$type")
                logReply(type, true, "ignored while overlay open")
                return GeckoResult.fromValue(
                    GeckoBundle().apply {
                        putBoolean("ok", true)
                        putString("type", type)
                    },
                )
            }
            NavBridge.handle(json)?.let { navReply ->
                logReply(type, true, "delegated to nav bridge")
                return GeckoResult.fromValue(navReply)
            }

            // M4 media bridge (t17 hook): MediaBridge returns null for
            // non-download actions so the skin's own messages fall through.
            MediaBridge.handle(json)?.let { mediaReply ->
                logReply(type, true, "delegated to media bridge")
                return GeckoResult.fromValue(mediaReply)
            }

            return when (type) {
                "open_app_settings" -> {
                    openSettings()
                    logReply(type, true, "dispatched")
                    GeckoResult.fromValue(
                        GeckoBundle().apply {
                            putBoolean("ok", true)
                            putString("type", type)
                            putString("handled", "open_app_settings")
                        },
                    )
                }

                "get_settings" -> {
                    val settings = SettingsApplier.current
                    logReply(type, true, "settings sent")
                    GeckoResult.fromValue(settingsBundle(settings))
                }

                else -> {
                    Log.w(TAG, "skin.bridge unsupported type=$type payload=$json")
                    logReply(type, false, "unsupported")
                    GeckoResult.fromValue(
                        GeckoBundle().apply {
                            putBoolean("ok", false)
                            putString("type", type)
                            putString("error", "unsupported message type")
                        },
                    )
                }
            }
        }

        override fun onConnect(port: WebExtension.Port) {
            // Content-script connectNative lands on the session MessageDelegate in
            // this engine, so this is not expected to fire; the log makes it
            // obvious if a future engine build changes that.
            Log.i(TAG, "skin.bridge port connected name=${port.name} (not used for settings)")
        }
    }

    /**
     * Stores nothing itself: the content script polls `get_settings` over the
     * background relay, so the settings screen only has to write the preference
     * and log here. Kept as the single live-apply entry point.
     */
    fun applySettings(settings: ButterSettings) {
        Log.i(
            TAG,
            "skin.settings cache sound=${settings.playSound} " +
                "font=${settings.fontSize.id} " +
                "(content script polls get_settings)",
        )
    }

    /** Opens Reddit's own preferences page in the live in-app tab. */
    fun openRedditPreferences() {
        val url = RedditLinks.PREFERENCES
        if (!url.startsWith("https://www.reddit.com/")) {
            Log.w(TAG, "skin.navigate rejected url=$url")
            return
        }
        synchronized(this) { pendingNavigation = url }
        Log.i(TAG, "skin.navigate request url=$url (delivered on next get_settings)")
        bringAppForward()
    }

    private fun bringAppForward() {
        val context = appContext ?: return
        try {
            val intent = Intent()
                .setClassName(context, "io.github.thomastzh.butter.MainActivity")
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            context.startActivity(intent)
        } catch (error: Exception) {
            Log.w(TAG, "skin.navigate bringForward failed: ${error.message}")
        }
    }

    private fun settingsBundle(settings: ButterSettings): GeckoBundle {
        val bundle = GeckoBundle().apply {
            putBoolean("ok", true)
            putString("type", "settings")
            putBoolean("playSound", settings.playSound)
            // v0.2e text size: the level id drives the marker attribute and
            // logging in the content script, the numeric factor is written to
            // the --butter-font-scale CSS variable. Both come from
            // ButterFontSize so the app stays the single source of truth.
            putString("fontSize", settings.fontSize.id)
            putDouble("fontScale", settings.fontSize.scale.toDouble())
        }
        // Deliver a pending "Reddit preferences" navigation exactly once.
        val navigation = synchronized(this) {
            pendingNavigation.also { pendingNavigation = null }
        }
        if (navigation != null) {
            bundle.putString("navigateUrl", navigation)
            Log.i(TAG, "skin.navigate delivered via get_settings url=$navigation")
        }
        return bundle
    }

    private fun logReply(type: String, ok: Boolean, detail: String) {
        Log.i(TAG, "skin.bridge reply type=$type ok=$ok detail=$detail")
    }

    private fun asJsonObject(message: Any?): JSONObject {
        return when (message) {
            is JSONObject -> message
            is String -> try {
                JSONObject(message)
            } catch (error: Exception) {
                JSONObject()
            }
            is Map<*, *> -> JSONObject(message)
            else -> JSONObject()
        }
    }

    private fun openSettings() {
        val context = appContext ?: run {
            Log.w(TAG, "skin.bridge.openSettings skipped: no application context")
            return
        }

        val settingsClass = try {
            Class.forName(SETTINGS_ACTIVITY)
        } catch (error: ClassNotFoundException) {
            null
        }

        if (settingsClass == null) {
            Log.i(TAG, "skin.bridge.openSettings missing=$SETTINGS_ACTIVITY (M3c); stub toast")
            mainHandler.post {
                Toast.makeText(context, STUB_TOAST, Toast.LENGTH_SHORT).show()
            }
            return
        }

        try {
            val intent = Intent(context, settingsClass).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            context.startActivity(intent)
            Log.i(TAG, "skin.bridge.openSettings started=$SETTINGS_ACTIVITY")
        } catch (error: Exception) {
            Log.e(TAG, "skin.bridge.openSettings failed: ${error.javaClass.name}: ${error.message}")
            mainHandler.post {
                Toast.makeText(context, "Butter settings could not open", Toast.LENGTH_SHORT).show()
            }
        }
    }
}
