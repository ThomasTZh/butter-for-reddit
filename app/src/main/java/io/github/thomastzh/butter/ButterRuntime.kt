package io.github.thomastzh.butter

import android.content.Context
import android.content.pm.ApplicationInfo
import android.util.Log
import io.github.thomastzh.butter.skin.SkinBridge
import org.mozilla.geckoview.GeckoRuntime
import org.mozilla.geckoview.GeckoRuntimeSettings
import org.mozilla.geckoview.BuildConfig as GeckoBuildConfig

/**
 * Owns the process-wide [GeckoRuntime] and its debug settings.
 *
 * Logging contract for the team:
 * - [TAG] (`ButterConsole`) carries Butter's own lifecycle, navigation and
 *   bridge lines. `adb logcat -s ButterConsole` is the filter the skin work uses.
 * - Page `console.*` output is written by the engine itself under
 *   [GECKO_CONSOLE_TAG] once [GeckoRuntimeSettings.Builder.consoleOutput] is on
 *   for debug builds. GeckoView 153/161 ship no `ConsoleDelegate` any more
 *   (verified against the AARs), so there is no supported native hook to re-tag
 *   those messages; the M3a WebExtension bridge is the path to ButterConsole-
 *   tagged page-side messages.
 */
object ButterRuntime {

    const val TAG = "ButterConsole"
    const val GECKO_CONSOLE_TAG = "GeckoConsole"

    @Volatile
    private var runtime: GeckoRuntime? = null

    /** Returns the single runtime, creating it on first use. */
    fun get(context: Context): GeckoRuntime {
        runtime?.let { return it }
        return synchronized(this) {
            runtime ?: create(context.applicationContext).also { runtime = it }
        }
    }

    private fun create(context: Context): GeckoRuntime {
        val debuggable =
            context.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0
        Log.i(
            TAG,
            "engine geckoview=${GeckoBuildConfig.MOZILLA_VERSION} " +
                "buildid=${GeckoBuildConfig.MOZ_APP_BUILDID} debuggable=$debuggable",
        )

        val settings = GeckoRuntimeSettings.Builder()
            // Debug builds only: page console.* to logcat and the remote
            // debugging server that about:debugging connects to.
            .consoleOutput(debuggable)
            .remoteDebuggingEnabled(debuggable)
            .build()

        return GeckoRuntime.create(context, settings).also {
            Log.i(TAG, "runtime ready; page console output is logcat tag $GECKO_CONSOLE_TAG")
            // M3a skin hook: installs //skin from assets and registers the
            // nativeMessage delegate (SkinBridge). Keep this call when the
            // runtime setup changes; the skin depends on it.
            SkinBridge.install(context, it)
            // M2: the bundled uBlock Origin XPI is installed by MainActivity
            // after the first page load stops. Installing extensions this early
            // pushes their startup into the first navigation and breaks Reddit's
            // feed hydration on GeckoView 153; see UblockInstaller.
        }
    }
}
