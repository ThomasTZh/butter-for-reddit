package io.github.thomastzh.butter.player

/**
 * Which Media3 source to build for an explicit stream URL (v0.2b).
 *
 * Comment videos arrive as a direct URL rather than a post to resolve, so the
 * player has to pick the container itself. The URL path wins over [mimeHint]
 * because v.redd.it URLs always carry a manifest/file extension; the hint is
 * only a fallback for hosts that put the type in a query string or omit it.
 *
 * Pure string logic on purpose: it is unit-tested on the JVM, away from the
 * activity and ExoPlayer.
 */
internal enum class PlayerSourceKind {
    DASH,
    HLS,
    PROGRESSIVE,
}

internal object PlayerSources {

    private val REDDIT_MEDIA_ID = Regex("""https://v\.redd\.it/([A-Za-z0-9]+)(?:/|$)""")

    /**
     * The v.redd.it media id of an explicit stream URL (`…/HLSPlaylist.m3u8`,
     * `…/DASHPlaylist.mpd`, `…/CMAF_720.mp4`), or null for a non-Reddit host.
     * v0.2g uses it to download the *played* comment video by re-resolving its
     * DASH tracks instead of using the post URL, which would be the wrong video.
     */
    fun redditMediaId(url: String): String? =
        REDDIT_MEDIA_ID.find(url.substringBefore('?').substringBefore('#'))
            ?.groupValues?.getOrNull(1)

    fun kindOf(url: String, mimeHint: String?): PlayerSourceKind {
        val path = url.substringBefore('#').substringBefore('?').lowercase()
        when {
            path.endsWith(".mpd") -> return PlayerSourceKind.DASH
            path.endsWith(".m3u8") || path.endsWith(".m3u") -> return PlayerSourceKind.HLS
            path.endsWith(".mp4") || path.endsWith(".m4v") || path.endsWith(".webm") ||
                path.endsWith(".mkv") -> return PlayerSourceKind.PROGRESSIVE
        }
        val mime = mimeHint.orEmpty().lowercase()
        return when {
            mime.contains("mpegurl") -> PlayerSourceKind.HLS
            mime.contains("dash") -> PlayerSourceKind.DASH
            else -> PlayerSourceKind.PROGRESSIVE
        }
    }
}
