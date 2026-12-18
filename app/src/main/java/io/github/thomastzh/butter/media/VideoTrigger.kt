package io.github.thomastzh.butter.media

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.util.Log
import java.io.ByteArrayOutputStream
import java.util.Collections
import java.util.concurrent.Executors
import org.mozilla.geckoview.GeckoRuntime
import org.mozilla.geckoview.GeckoWebExecutor
import org.mozilla.geckoview.WebRequest

/**
 * Resolves the video sources for a Reddit post page without the skin.
 *
 * GeckoView 153 exposes no `GeckoSession.evaluateJS`, so the trigger cannot read
 * the DOM directly. Instead the page HTML is fetched through Butter's own engine
 * session ([GeckoWebExecutor], so cookies and user-agent match the tab), and
 * [VideoSourceResolver.resolveFromHtml] extracts the post's own
 * `<shreddit-player post-id="t3_…">` source and derives the DASH tracks.
 *
 * Results are cached per post URL: the context menu stays instant on repeat
 * long-presses and after a download. A missing entry (no player in the HTML) is
 * cached as null so a gallery/image post does not refetch on every long-press.
 */
object VideoTrigger {

    private const val TAG = "ButterConsole"

    private val mainHandler = Handler(Looper.getMainLooper())
    private val cache = Collections.synchronizedMap(
        mutableMapOf<String, VideoSourceResolver.Sources?>(),
    )
    private val worker = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "butter-video-probe").apply { isDaemon = true }
    }

    /** Cached result, if the post was probed before. */
    fun cached(pageUrl: String): VideoSourceResolver.Sources? = cache[pageUrl]

    fun isCached(pageUrl: String): Boolean = cache.containsKey(pageUrl)

    /**
     * Probes the post page and calls [onResult] on the main thread with the
     * sources, or null when the page has no identifiable video.
     */
    fun probe(
        context: Context,
        runtime: GeckoRuntime,
        pageUrl: String,
        onResult: (VideoSourceResolver.Sources?) -> Unit,
    ) {
        val normalized = pageUrl.substringBefore('?').substringBefore('#')
        cache[normalized]?.let { cached ->
            Log.i(TAG, "media.trigger.cached page=$normalized hasVideo=${cached != null}")
            onResult(cached)
            return
        }
        Log.i(TAG, "media.trigger.probe page=$normalized")
        fetchHtml(runtime, pageUrl) { html ->
            worker.execute {
                val sources = if (html == null) {
                    Log.w(TAG, "media.trigger.html.missing page=$normalized")
                    null
                } else {
                    VideoSourceResolver.resolveFromHtml(html, pageUrl)
                }
                cache[normalized] = sources
                Log.i(
                    TAG,
                    "media.trigger.probe.done page=$normalized " +
                        "hasVideo=${sources?.videoUrl != null} " +
                        "video=${sources?.videoUrl} audio=${sources?.audioUrl} " +
                        "title=${sources?.title}",
                )
                mainHandler.post { onResult(sources) }
            }
        }
    }

    private fun fetchHtml(runtime: GeckoRuntime, pageUrl: String, onDone: (String?) -> Unit) {
        mainHandler.post {
            try {
                val request = WebRequest.Builder(pageUrl).build()
                GeckoWebExecutor(runtime).fetch(request).accept(
                    { response ->
                        val html = try {
                            if (response != null && response.statusCode in 200..299) {
                                response.body?.use { input ->
                                    val output = ByteArrayOutputStream()
                                    input.copyTo(output, 64 * 1024)
                                    output.toString(Charsets.UTF_8.name())
                                }
                            } else {
                                Log.w(
                                    TAG,
                                    "media.trigger.http status=${response?.statusCode} url=$pageUrl",
                                )
                                null
                            }
                        } catch (e: Exception) {
                            Log.w(TAG, "media.trigger.read.error ${e.javaClass.simpleName}")
                            null
                        }
                        Log.i(TAG, "media.trigger.html bytes=${html?.length ?: -1} page=$pageUrl")
                        onDone(html)
                    },
                    { error ->
                        Log.w(
                            TAG,
                            "media.trigger.fetch.error page=$pageUrl " +
                                "${error?.javaClass?.simpleName}: ${error?.message}",
                        )
                        onDone(null)
                    },
                )
            } catch (e: Exception) {
                Log.w(TAG, "media.trigger.fetch.exception ${e.javaClass.simpleName}: ${e.message}")
                onDone(null)
            }
        }
    }
}
