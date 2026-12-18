package io.github.thomastzh.butter.media

import android.util.Log
import java.io.ByteArrayOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.Locale
import javax.xml.parsers.DocumentBuilderFactory
import org.json.JSONArray
import org.json.JSONObject

/**
 * Resolves a Reddit post page into the v.redd.it video and audio track URLs.
 *
 * Reddit's inline player holds the same data in `packaged-media-json`; the skin
 * can send those URLs directly. When it does not (or for the native context-menu
 * path), this resolver reads the post's public JSON (`<post>.json`) and then the
 * DASH manifest, which lists the separate video and audio tracks v.redd.it
 * serves. `reddit_video.fallback_url` is only used when no DASH manifest is
 * available; that file is video-only, so the caller must report the missing
 * audio instead of silently saving a silent video.
 */
object VideoSourceResolver {

    private const val TAG = "ButterConsole"
    private const val USER_AGENT =
        "Mozilla/5.0 (Android 15; Mobile; rv:153.0) Gecko/153.0 Butter/0.1"

    private val VIDEO_PATTERN =
        Regex("""https://v\.redd\.it/[A-Za-z0-9]+/DASH_[0-9]+\.mp4""")
    private val AUDIO_PATTERN =
        Regex("""https://v\.redd\.it/[A-Za-z0-9]+/DASH_AUDIO_[0-9]+\.mp4""")
    private val MPD_PATTERN =
        Regex("""https://v\.redd\.it/[A-Za-z0-9]+/DASHPlaylist\.mpd""")
    private val POST_ID_PATTERN = Regex("""/comments/([A-Za-z0-9]+)""")
    private val PLAYER_TAG_PATTERN = Regex("""<shreddit-player\b[^>]*>""")
    private val HLS_PATTERN = Regex("""https://v\.redd\.it/[A-Za-z0-9]+/HLSPlaylist\.m3u8[^"' ]*""")
    private val HLS_ID_PATTERN = Regex("""https://v\.redd\.it/([A-Za-z0-9]+)/HLSPlaylist""")
    private val PREVIEW_PATTERN =
        Regex("""preview="(https://v\.redd\.it/[^"]+\.mp4[^"]*)"""")
    private val OWN_TITLE_PATTERN = Regex("""post-title="([^"]*)"""")
    private val TITLE_PATTERN = Regex("""<title[^>]*>(.*?)</title>""", RegexOption.DOT_MATCHES_ALL)

    data class Sources(
        val pageUrl: String,
        val videoUrl: String,
        val audioUrl: String?,
        val title: String?,
        val durationMs: Long?,
        val fromDash: Boolean,
    )

    /**
     * Blocking network resolution; call from a worker thread. [fallbackVideoUrl]
     * is tried after the page JSON, for the context-menu case where the player's
     * own source is already a v.redd.it file.
     */
    fun resolve(pageUrl: String, fallbackVideoUrl: String? = null): Sources {
        val normalized = normalizePostUrl(pageUrl)
        val json = try {
            fetchText("$normalized.json")
        } catch (e: Exception) {
            Log.w(TAG, "media.resolve.json.error ${e.javaClass.simpleName}: ${e.message}")
            null
        }
        Log.i(
            TAG,
            "media.resolve.json page=$normalized bytes=${json?.length ?: -1} " +
                "redditVideo=${json?.contains("reddit_video")} dashUrl=${json?.contains("dash_url")}",
        )
        val post = json?.let { parsePost(it) }
        val title = post?.optString("title")?.takeIf { it.isNotBlank() }
        val redditVideo = post?.let { findRedditVideo(it) }
        val dashUrl = redditVideo?.optString("dash_url").orEmpty()
        val fallbackUrl = redditVideo?.optString("fallback_url").orEmpty()
        val durationMs = redditVideo?.optLong("duration", 0L)?.takeIf { it > 0 }?.times(1000)

        if (dashUrl.isNotBlank()) {
            val tracks = runCatching { parseDash(dashUrl) }.getOrNull()
            if (tracks != null && tracks.first != null) {
                Log.i(
                    TAG,
                    "media.resolve.dash page=$pageUrl video=${tracks.first} audio=${tracks.second}",
                )
                return Sources(normalized, tracks.first!!, tracks.second, title, durationMs, true)
            }
            Log.w(TAG, "media.resolve.dash.failed dash=$dashUrl")
        }

        val video = fallbackUrl.ifBlank { fallbackVideoUrl.orEmpty() }
        if (video.isBlank()) {
            throw IllegalStateException("No v.redd.it source found for $pageUrl")
        }
        Log.i(TAG, "media.resolve.fallback page=$pageUrl video=$video (no audio track)")
        return Sources(normalized, video, null, title, durationMs, false)
    }

    /**
     * Last-resort native extraction: Reddit commits the player URLs into the
     * post HTML (shreddit-player attributes). The app fetches the page with its
     * own session, so this works even when the public `.json` endpoint is
     * rate-limited or blocked for anonymous requests.
     */
    fun resolveFromHtml(html: String, pageUrl: String): Sources? {
        val normalized = html.replace("\\/", "/").replace("&amp;", "&")
        val pageTitle = TITLE_PATTERN.find(normalized)?.groupValues?.getOrNull(1)
            ?.let { unescapeHtml(it) }
            ?.take(120)
        val targetPostId = POST_ID_PATTERN.find(pageUrl)?.groupValues?.getOrNull(1)
        Log.i(
            TAG,
            "media.resolve.html.markers page=$pageUrl post=$targetPostId title=$pageTitle " +
                "players=${PLAYER_TAG_PATTERN.findAll(normalized).count()} " +
                "hls=${normalized.contains("HLSPlaylist.m3u8")} " +
                "dash=${normalized.contains("DASHPlaylist.mpd")} " +
                "mpd=${normalized.contains("DASH_")}",
        )

        // The post's own <shreddit-player> tag carries post-id="t3_<id>" and its
        // HLS manifest src. Promoted/recommended cards in the same HTML carry a
        // different post-id, so match the id from the page URL first.
        val tags = PLAYER_TAG_PATTERN.findAll(normalized).map { it.value }.toList()
        val ownTag = tags.firstOrNull { targetPostId != null && it.contains("t3_$targetPostId") }
            ?: tags.firstOrNull { targetPostId == null || !it.contains("post-promoted") }
        if (ownTag != null) {
            val hls = HLS_PATTERN.find(ownTag)?.value
            val preview = PREVIEW_PATTERN.find(ownTag)?.groupValues?.getOrNull(1)
            val title = OWN_TITLE_PATTERN.find(ownTag)?.groupValues?.getOrNull(1)
                ?.let { unescapeHtml(it) }
                ?.takeIf { it.isNotBlank() }
                ?: pageTitle
            if (hls != null) {
                val videoId = HLS_ID_PATTERN.find(hls)?.groupValues?.getOrNull(1)
                if (videoId != null) {
                    val dashUrl = "https://v.redd.it/$videoId/DASHPlaylist.mpd"
                    val tracks = runCatching { parseDash(dashUrl) }.getOrNull()
                    if (tracks?.first != null) {
                        Log.i(
                            TAG,
                            "media.resolve.html.dash page=$pageUrl id=$videoId " +
                                "video=${tracks.first} audio=${tracks.second}",
                        )
                        return Sources(
                            pageUrl = normalizePostUrl(pageUrl),
                            videoUrl = tracks.first!!,
                            audioUrl = tracks.second,
                            title = title,
                            durationMs = null,
                            fromDash = tracks.second != null,
                        )
                    }
                    Log.w(TAG, "media.resolve.html.dash.failed id=$videoId dash=$dashUrl")
                }
            }
            if (preview != null) {
                Log.i(TAG, "media.resolve.html.preview page=$pageUrl preview=$preview (video only)")
                return Sources(
                    pageUrl = normalizePostUrl(pageUrl),
                    videoUrl = preview,
                    audioUrl = null,
                    title = title,
                    durationMs = null,
                    fromDash = false,
                )
            }
        }

        // Older markup sometimes embeds the track URLs directly.
        val audio = AUDIO_PATTERN.find(normalized)?.value
        val video = VIDEO_PATTERN.find(normalized)?.value
            ?: MPD_PATTERN.find(normalized)?.value
        if (video.isNullOrBlank()) {
            return null
        }
        Log.i(TAG, "media.resolve.html page=$pageUrl video=$video audio=$audio title=$pageTitle")
        return Sources(
            pageUrl = normalizePostUrl(pageUrl),
            videoUrl = video,
            audioUrl = audio,
            title = pageTitle,
            durationMs = null,
            fromDash = audio != null,
        )
    }

    private fun unescapeHtml(value: String): String = value
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")

    /**
     * v0.2g: resolves a v.redd.it media id (taken from an explicit comment-video
     * URL) into its DASH video/audio tracks. The player's in-player download uses
     * this instead of the post URL, so a comment video can never be confused with
     * the post's own video. Returns null when the manifest has no video track.
     */
    fun resolveFromMediaId(
        mediaId: String,
        pageUrl: String,
        title: String?,
    ): Sources? {
        if (mediaId.isBlank()) {
            return null
        }
        val dashUrl = "https://v.redd.it/$mediaId/DASHPlaylist.mpd"
        val tracks = runCatching { parseDash(dashUrl) }.getOrNull() ?: return null
        val video = tracks.first ?: return null
        Log.i(
            TAG,
            "media.resolve.mediaid id=$mediaId page=$pageUrl video=$video " +
                "audio=${tracks.second} title=$title",
        )
        return Sources(
            pageUrl = normalizePostUrl(pageUrl),
            videoUrl = video,
            audioUrl = tracks.second,
            title = title,
            durationMs = null,
            fromDash = tracks.second != null,
        )
    }

    /**
     * Parses a `packaged-media-json` style payload sent by the skin. A `videoUrl`
     * pointing at a DASH manifest is expanded into its video and audio tracks.
     */
    fun resolveFromPayload(
        pageUrl: String,
        videoUrl: String?,
        audioUrl: String?,
        title: String?,
    ): Sources? {
        if (videoUrl.isNullOrBlank()) {
            return null
        }
        if (videoUrl.contains("HLSPlaylist.m3u8")) {
            // Reddit's player src is the HLS manifest; the same video id serves a
            // DASH manifest with separate video/audio tracks, which Media3 can mux.
            val videoId = HLS_ID_PATTERN.find(videoUrl)?.groupValues?.getOrNull(1)
            if (videoId != null) {
                val tracks = runCatching {
                    parseDash("https://v.redd.it/$videoId/DASHPlaylist.mpd")
                }.getOrNull()
                if (tracks?.first != null) {
                    Log.i(TAG, "media.resolve.payload.hls url=$videoUrl tracks=$tracks")
                    return Sources(
                        pageUrl = normalizePostUrl(pageUrl),
                        videoUrl = tracks.first!!,
                        audioUrl = tracks.second ?: audioUrl,
                        title = title,
                        durationMs = null,
                        fromDash = true,
                    )
                }
                Log.w(TAG, "media.resolve.payload.hls.failed url=$videoUrl")
            }
        }
        if (videoUrl.contains("DASHPlaylist.mpd") || videoUrl.endsWith(".mpd")) {
            val tracks = runCatching { parseDash(videoUrl) }.getOrNull()
            if (tracks?.first != null) {
                Log.i(TAG, "media.resolve.payload.dash url=$videoUrl tracks=$tracks")
                return Sources(
                    pageUrl = normalizePostUrl(pageUrl),
                    videoUrl = tracks.first!!,
                    audioUrl = tracks.second ?: audioUrl,
                    title = title,
                    durationMs = null,
                    fromDash = true,
                )
            }
            Log.w(TAG, "media.resolve.payload.dash.failed url=$videoUrl")
        }
        return Sources(
            pageUrl = normalizePostUrl(pageUrl),
            videoUrl = videoUrl,
            audioUrl = audioUrl?.takeIf { it.isNotBlank() },
            title = title,
            durationMs = null,
            fromDash = !audioUrl.isNullOrBlank(),
        )
    }

    // --- Reddit JSON ------------------------------------------------------

    private fun parsePost(json: String): JSONObject? {
        val root = JSONArray(json)
        for (i in 0 until root.length()) {
            val listing = root.optJSONObject(i) ?: continue
            val children = listing.optJSONObject("data")?.optJSONArray("children") ?: continue
            val first = children.optJSONObject(0)?.optJSONObject("data") ?: continue
            if (first.optString("subreddit").isNotBlank()) {
                return first
            }
        }
        return null
    }

    private fun findRedditVideo(post: JSONObject): JSONObject? {
        val candidates = listOf(
            post.optJSONObject("secure_media")?.optJSONObject("reddit_video"),
            post.optJSONObject("media")?.optJSONObject("reddit_video"),
        )
        candidates.firstOrNull { it != null }?.let { return it }
        val crosspost = post.optJSONArray("crosspost_parent_list")
        if (crosspost != null && crosspost.length() > 0) {
            val parent = crosspost.optJSONObject(0)
            if (parent != null) {
                return parent.optJSONObject("secure_media")?.optJSONObject("reddit_video")
                    ?: parent.optJSONObject("media")?.optJSONObject("reddit_video")
            }
        }
        return null
    }

    // --- DASH manifest ----------------------------------------------------

    /** @return video URL first, audio URL second (audio may be null). */
    private fun parseDash(dashUrl: String): Pair<String?, String?>? {
        val xml = fetchText(dashUrl)
        val factory = DocumentBuilderFactory.newInstance().apply {
            isNamespaceAware = false
        }
        val document = factory.newDocumentBuilder()
            .parse(xml.byteInputStream(Charsets.UTF_8))
        val baseUri = URL(dashUrl)
        var videoUrl: String? = null
        var audioUrl: String? = null
        var bestVideoBandwidth = -1L

        val adaptationSets = document.getElementsByTagName("AdaptationSet")
        for (i in 0 until adaptationSets.length) {
            val adaptation = adaptationSets.item(i)
            val attributes = adaptation.attributes
            val contentType = attributes?.getNamedItem("contentType")?.nodeValue
                ?: attributes?.getNamedItem("mimeType")?.nodeValue.orEmpty()
            val isAudio = contentType.lowercase(Locale.ROOT).startsWith("audio")
            val isVideo = contentType.lowercase(Locale.ROOT).startsWith("video")
            if (!isAudio && !isVideo) {
                continue
            }
            val adaptationElement = adaptation as org.w3c.dom.Element
            val representations = adaptationElement.getElementsByTagName("Representation")
            for (j in 0 until representations.length) {
                val representationElement = representations.item(j) as org.w3c.dom.Element
                val baseUrl = representationElement.getElementsByTagName("BaseURL")
                    .item(0)?.textContent
                    ?: adaptationElement.getElementsByTagName("BaseURL").item(0)?.textContent
                    ?: continue
                if (baseUrl.isBlank()) {
                    continue
                }
                val resolved = resolveUri(baseUri, baseUrl.trim())
                if (isAudio) {
                    if (audioUrl == null) {
                        audioUrl = resolved
                    }
                } else {
                    val bandwidth = representationElement.getAttribute("bandwidth").toLongOrNull() ?: 0L
                    if (resolved.isNotEmpty() && (videoUrl == null || bandwidth > bestVideoBandwidth)) {
                        videoUrl = resolved
                        bestVideoBandwidth = bandwidth
                    }
                }
            }
        }
        return videoUrl to audioUrl
    }

    private fun resolveUri(base: URL, reference: String): String = try {
        URL(base, reference).toString()
    } catch (e: Exception) {
        Log.w(TAG, "media.resolve.uri.error ref=$reference ${e.message}")
        ""
    }

    // --- HTTP -------------------------------------------------------------

    private fun normalizePostUrl(pageUrl: String): String {
        val withoutQuery = pageUrl.substringBefore('?').substringBefore('#')
        val trimmed = withoutQuery.trimEnd('/')
        return if (trimmed.isBlank()) pageUrl else trimmed
    }

    private fun fetchText(url: String): String {
        val connection = (URL(url).openConnection() as HttpURLConnection).apply {
            connectTimeout = 20_000
            readTimeout = 30_000
            instanceFollowRedirects = true
            setRequestProperty("User-Agent", USER_AGENT)
            setRequestProperty(
                "Accept",
                "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            )
            setRequestProperty("Accept-Language", "en-US,en;q=0.9")
        }
        try {
            val code = connection.responseCode
            if (code !in 200..299) {
                Log.w(TAG, "media.resolve.http code=$code url=$url content-type=${connection.contentType}")
                throw IllegalStateException("HTTP $code for $url")
            }
            connection.inputStream.use { input ->
                val output = ByteArrayOutputStream()
                input.copyTo(output, 64 * 1024)
                return output.toString(Charsets.UTF_8.name())
            }
        } finally {
            connection.disconnect()
        }
    }
}
