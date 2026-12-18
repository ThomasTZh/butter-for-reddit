package io.github.thomastzh.butter

import android.content.Context
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.util.Log
import java.io.File
import java.io.FileOutputStream
import java.security.MessageDigest
import java.util.concurrent.atomic.AtomicBoolean
import org.mozilla.geckoview.GeckoResult
import org.mozilla.geckoview.GeckoRuntime
import org.mozilla.geckoview.WebExtension
import org.mozilla.geckoview.WebExtensionController

/**
 * Bundles the AMO-signed uBlock Origin XPI and installs it into the Gecko profile
 * when the profile does not have the pinned version yet.
 *
 * The XPI ships unmodified at `assets/extensions/ublock/ublock_origin.xpi`. It is
 * copied to the app's private files directory because GeckoView installs
 * extensions from a `file://` URI, verified against the pinned SHA-256, and then
 * installed with [WebExtensionController.install]. The asset is never patched.
 *
 * Why installation is deferred until after the first page load: forcing
 * GeckoView's extension startup into the first navigation makes Reddit's feed
 * hydration fail on this engine (header paints, skeleton stays, feed inert).
 * Letting the first load start and finish before extensions activate keeps the
 * page healthy; uBlock Origin then filters every later request, which is when
 * Reddit's ad requests happen. Failed variants and evidence are in
 * docs/evidence/ubo/.
 */
object UblockInstaller {

    const val EXTENSION_ID = "uBlock0@raymondhill.net"
    const val EXPECTED_VERSION = "1.77.4"
    const val EXPECTED_SHA256 =
        "5ffd52b863d5a02a639423e90252f7a7f8866c5599e360970f4d1f69dfc4b74a"

    private const val ASSET_PATH = "extensions/ublock/ublock_origin.xpi"
    private const val COPIED_NAME = "ublock_origin.xpi"
    private const val BUILT_IN_DIR = "resource://android/assets/extensions/ublock/"
    private const val TAG = ButterRuntime.TAG

    private val mainHandler = Handler(Looper.getMainLooper())
    private val started = AtomicBoolean(false)

    /**
     * Copies, verifies and installs uBO if the profile does not already carry the
     * pinned version. [onResult] runs on the main thread and receives `true` only
     * when a new install (or version upgrade) was performed by this call.
     */
    fun ensureInstalled(
        context: Context,
        runtime: GeckoRuntime,
        onResult: (Boolean) -> Unit,
    ) {
        if (!started.compareAndSet(false, true)) {
            Log.i(TAG, "ubo.ensureInstalled skipped: already attempted this process")
            mainHandler.post { onResult(false) }
            return
        }
        val appContext = context.applicationContext
        Thread({ copyAndInstall(appContext, runtime, onResult) }, "butter-ubo-install").start()
    }

    private fun postResult(onResult: (Boolean) -> Unit, installed: Boolean) {
        mainHandler.post { onResult(installed) }
    }

    // --- background: asset handling ---------------------------------------

    private fun copyAndInstall(
        context: Context,
        runtime: GeckoRuntime,
        onResult: (Boolean) -> Unit,
    ) {
        val target = File(context.filesDir, "extensions/$COPIED_NAME")
        val sha256 = try {
            copyAsset(context, target)
        } catch (e: Exception) {
            Log.e(TAG, "ubo.asset.error ${e.javaClass.simpleName}: ${e.message}")
            postResult(onResult, false)
            return
        }
        Log.i(TAG, "ubo.asset path=$ASSET_PATH size=${target.length()} sha256=$sha256")
        if (sha256 != EXPECTED_SHA256) {
            Log.e(
                TAG,
                "ubo.asset.mismatch expected=$EXPECTED_SHA256 actual=$sha256; refusing to install",
            )
            postResult(onResult, false)
            return
        }
        val controller = runtime.webExtensionController
        mainHandler.post {
            controller.setPromptDelegate(AcceptInstallPrompt())
            resolveAndInstall(controller, target, onResult)
        }
    }

    private fun copyAsset(context: Context, target: File): String {
        target.parentFile?.mkdirs()
        val temp = File(target.parentFile, "$COPIED_NAME.tmp")
        val digest = MessageDigest.getInstance("SHA-256")
        context.assets.open(ASSET_PATH).use { input ->
            FileOutputStream(temp).use { output ->
                val buffer = ByteArray(64 * 1024)
                while (true) {
                    val read = input.read(buffer)
                    if (read < 0) break
                    digest.update(buffer, 0, read)
                    output.write(buffer, 0, read)
                }
            }
        }
        if (target.exists() && !target.delete()) {
            Log.w(TAG, "ubo.asset.deleteFailed path=${target.absolutePath}")
        }
        if (!temp.renameTo(target)) {
            temp.copyTo(target, overwrite = true)
            temp.delete()
        }
        return digest.digest().joinToString("") { byte -> "%02x".format(byte) }
    }

    // --- main thread: install ---------------------------------------------

    private fun resolveAndInstall(
        controller: WebExtensionController,
        xpi: File,
        onResult: (Boolean) -> Unit,
    ) {
        controller.list().accept(
            { extensions ->
                val existing = extensions?.firstOrNull { it.id == EXTENSION_ID }
                if (existing != null && existing.metaData.version == EXPECTED_VERSION) {
                    logInstalled("already-installed", existing)
                    onResult(false)
                } else {
                    if (existing != null) {
                        Log.i(
                            TAG,
                            "ubo.install.upgrade from=${existing.metaData.version} " +
                                "to=$EXPECTED_VERSION",
                        )
                    }
                    installFromFile(controller, xpi, onResult)
                }
            },
            { error ->
                Log.w(TAG, "ubo.list.error ${describe(error)}; installing anyway")
                installFromFile(controller, xpi, onResult)
            },
        )
    }

    private fun installFromFile(
        controller: WebExtensionController,
        xpi: File,
        onResult: (Boolean) -> Unit,
    ) {
        val uri = Uri.fromFile(xpi).toString()
        Log.i(TAG, "ubo.install.start uri=$uri")
        controller.install(uri).accept(
            { extension ->
                if (extension == null) {
                    Log.e(TAG, "ubo.install.error null extension result")
                    installBuiltIn(controller, onResult)
                } else {
                    logInstalled("ok", extension)
                    onResult(true)
                }
            },
            { error ->
                Log.e(TAG, "ubo.install.error ${describe(error)}")
                installBuiltIn(controller, onResult)
            },
        )
    }

    /**
     * Last-resort fallback required by the M2 brief. The bundled asset is a
     * signed XPI file, not an unpacked extension directory, so this path is
     * expected to fail; either way it is logged and the app continues.
     */
    private fun installBuiltIn(
        controller: WebExtensionController,
        onResult: (Boolean) -> Unit,
    ) {
        Log.w(TAG, "ubo.installBuiltIn.start uri=$BUILT_IN_DIR")
        controller.installBuiltIn(BUILT_IN_DIR).accept(
            { extension ->
                if (extension == null) {
                    Log.e(TAG, "ubo.installBuiltIn.error null extension result")
                    onResult(false)
                } else {
                    logInstalled("builtin-ok", extension)
                    onResult(true)
                }
            },
            { error ->
                Log.e(TAG, "ubo.installBuiltIn.error ${describe(error)}")
                onResult(false)
            },
        )
    }

    private fun logInstalled(stage: String, extension: WebExtension) {
        val meta = extension.metaData
        Log.i(
            TAG,
            "ubo.installed stage=$stage id=${extension.id} version=${meta.version} " +
                "enabled=${meta.enabled} signedState=${meta.signedState} " +
                "builtIn=${extension.isBuiltIn} location=${extension.location}",
        )
    }

    private fun describe(error: Throwable?): String =
        "${error?.javaClass?.simpleName ?: "unknown"}: ${error?.message ?: "no message"}"

    /**
     * Grants the permissions uBlock Origin requests at install time, the way a
     * user accepting a browser's install prompt would. uBlock declares no data
     * collection requirement, so the optional technical-data grant stays off.
     */
    private class AcceptInstallPrompt : WebExtensionController.PromptDelegate {
        override fun onInstallPromptRequest(
            extension: WebExtension,
            permissions: Array<String>,
            origins: Array<String>,
            dataCollectionPermissions: Array<String>,
        ): GeckoResult<WebExtension.PermissionPromptResponse> {
            Log.i(
                TAG,
                "ubo.install.prompt id=${extension.id} " +
                    "permissions=${permissions.joinToString(",")} " +
                    "origins=${origins.joinToString(",")} " +
                    "dataCollection=${dataCollectionPermissions.joinToString(",")}",
            )
            return GeckoResult.fromValue(
                WebExtension.PermissionPromptResponse(
                    true, // required permissions
                    true, // private browsing (Butter has one profile)
                    false, // optional technical and interaction data
                ),
            )
        }
    }
}
