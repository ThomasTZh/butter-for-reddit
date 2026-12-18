package io.github.thomastzh.butter.media

import android.content.Context
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.widget.Toast
import java.util.Locale
import java.util.concurrent.Executors
import org.mozilla.geckoview.GeckoRuntime
import org.mozilla.geckoview.GeckoWebExecutor
import org.mozilla.geckoview.WebRequest
import org.mozilla.geckoview.WebResponse

/**
 * Saves an image from the page into Pictures/Butter.
 *
 * The download goes through [GeckoWebExecutor] so the request uses the same
 * profile, cookies and referer as the page (Reddit's image CDN rejects bare
 * hot-links). `ContextElement.srcUri` is the full-size source, not the
 * thumbnail Reddit painted.
 */
object ImageSaver {

    private const val TAG = "ButterConsole"

    private val worker = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "butter-image-save").apply { isDaemon = true }
    }
    private val mainHandler = Handler(Looper.getMainLooper())

    fun save(
        context: Context,
        runtime: GeckoRuntime,
        imageUrl: String,
        pageUrl: String?,
        onDone: ((Uri?) -> Unit)? = null,
    ) {
        val appContext = context.applicationContext
        Log.i(TAG, "image.save.start url=$imageUrl page=$pageUrl")
        val request = WebRequest.Builder(imageUrl).apply {
            if (pageUrl != null) {
                referrer(pageUrl)
            }
        }.build()

        GeckoWebExecutor(runtime).fetch(request).accept(
            { response ->
                if (response == null || response.statusCode !in 200..299 || response.body == null) {
                    Log.e(TAG, "image.save.http.error status=${response?.statusCode}")
                    finish(appContext, null, onDone)
                    return@accept
                }
                val body = response.body ?: run {
                    Log.e(TAG, "image.save.http.error empty body")
                    finish(appContext, null, onDone)
                    return@accept
                }
                val contentType = response.headers["Content-Type"].orEmpty()
                val mimeType = contentType.substringBefore(';').trim()
                    .ifBlank { guessMimeType(imageUrl) }
                    .ifBlank { "image/jpeg" }
                val displayName = displayName(imageUrl, mimeType)
                worker.execute {
                    val uri = try {
                        body.use { input ->
                            MediaStoreSaver.saveImage(appContext, displayName, mimeType, input)
                        }
                    } catch (e: Exception) {
                        Log.e(
                            TAG,
                            "image.save.write.error ${e.javaClass.simpleName}: ${e.message}",
                        )
                        null
                    }
                    Log.i(TAG, "image.save.done name=$displayName mime=$mimeType uri=$uri")
                    mainHandler.post { finish(appContext, uri, onDone) }
                }
            },
            { error ->
                Log.e(
                    TAG,
                    "image.save.fetch.error " +
                        "${error?.javaClass?.simpleName}: ${error?.message}",
                )
                finish(appContext, null, onDone)
            },
        )
    }

    /** Reports the save result to the caller and to the user on the main thread. */
    private fun finish(appContext: Context, uri: Uri?, onDone: ((Uri?) -> Unit)?) {
        notify(
            appContext,
            if (uri != null) "Image saved to Pictures/Butter" else "Could not save image",
        )
        onDone?.invoke(uri)
    }

    private fun notify(context: Context, message: String) {
        Toast.makeText(context, message, Toast.LENGTH_SHORT).show()
    }

    private fun displayName(imageUrl: String, mimeType: String): String {
        val extension = when (mimeType.lowercase(Locale.ROOT)) {
            "image/png" -> "png"
            "image/gif" -> "gif"
            "image/webp" -> "webp"
            "image/avif" -> "avif"
            "image/jpeg" -> "jpg"
            else -> imageUrl.substringAfterLast('.', "jpg").substringBefore('?').take(5)
        }
        return "butter_${System.currentTimeMillis()}.$extension"
    }

    private fun guessMimeType(imageUrl: String): String {
        val extension = imageUrl.substringAfterLast('.', "").substringBefore('?').lowercase(Locale.ROOT)
        return when (extension) {
            "png" -> "image/png"
            "gif" -> "image/gif"
            "webp" -> "image/webp"
            "avif" -> "image/avif"
            else -> "image/jpeg"
        }
    }
}
