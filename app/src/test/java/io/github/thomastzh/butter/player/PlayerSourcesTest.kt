package io.github.thomastzh.butter.player

import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * v0.2b: the explicit-source kind the player builds must follow the URL first
 * (v.redd.it always carries a manifest/file extension) and fall back to the
 * caller's mime hint only when the path has no usable extension.
 */
class PlayerSourcesTest {

    @Test
    fun dashManifestByExtension() {
        assertEquals(
            PlayerSourceKind.DASH,
            PlayerSources.kindOf("https://v.redd.it/abc123/DASHPlaylist.mpd", null),
        )
    }

    @Test
    fun hlsPlaylistByExtensionWithQuery() {
        assertEquals(
            PlayerSourceKind.HLS,
            PlayerSources.kindOf("https://v.redd.it/abc123/HLSPlaylist.m3u8?bypass=true", null),
        )
    }

    @Test
    fun m3uAlsoHls() {
        assertEquals(
            PlayerSourceKind.HLS,
            PlayerSources.kindOf("https://example.com/live/stream.m3u", null),
        )
    }

    @Test
    fun progressiveCmafByExtension() {
        assertEquals(
            PlayerSourceKind.PROGRESSIVE,
            PlayerSources.kindOf("https://v.redd.it/abc123/CMAF_720.mp4", null),
        )
    }

    @Test
    fun mimeHintUsedWhenPathHasNoExtension() {
        assertEquals(
            PlayerSourceKind.HLS,
            PlayerSources.kindOf(
                "https://packager.example.com/stream/8f2a",
                "application/x-mpegURL",
            ),
        )
        assertEquals(
            PlayerSourceKind.DASH,
            PlayerSources.kindOf("https://example.com/stream/8f2a", "application/dash+xml"),
        )
        assertEquals(
            PlayerSourceKind.PROGRESSIVE,
            PlayerSources.kindOf("https://example.com/stream/8f2a", "video/mp4"),
        )
    }

    @Test
    fun extensionWinsOverMimeHint() {
        // A stale/misleading hint must not turn a real DASH manifest into HLS.
        assertEquals(
            PlayerSourceKind.DASH,
            PlayerSources.kindOf(
                "https://v.redd.it/abc123/DASHPlaylist.mpd",
                "application/x-mpegURL",
            ),
        )
    }

    @Test
    fun redditMediaIdFromEveryStreamShape() {
        assertEquals(
            "ki2c8691mr5i1",
            PlayerSources.redditMediaId("https://v.redd.it/ki2c8691mr5i1/HLSPlaylist.m3u8"),
        )
        assertEquals(
            "ki2c8691mr5i1",
            PlayerSources.redditMediaId("https://v.redd.it/ki2c8691mr5i1/DASHPlaylist.mpd"),
        )
        assertEquals(
            "ki2c8691mr5i1",
            PlayerSources.redditMediaId("https://v.redd.it/ki2c8691mr5i1/CMAF_720.mp4"),
        )
        assertEquals(
            "ki2c8691mr5i1",
            PlayerSources.redditMediaId("https://v.redd.it/ki2c8691mr5i1"),
        )
        // Query/hash must not hide the id; other hosts must not match.
        assertEquals(
            "abc123",
            PlayerSources.redditMediaId("https://v.redd.it/abc123/?bypass=true"),
        )
        assertEquals(null, PlayerSources.redditMediaId("https://example.com/video.mp4"))
        assertEquals(null, PlayerSources.redditMediaId("https://v.redd.it.evil/abc/"))
    }

    @Test
    fun unknownDefaultsToProgressive() {
        assertEquals(
            PlayerSourceKind.PROGRESSIVE,
            PlayerSources.kindOf("https://example.com/watch/abc", null),
        )
        assertEquals(
            PlayerSourceKind.PROGRESSIVE,
            PlayerSources.kindOf("https://example.com/watch/abc", "application/octet-stream"),
        )
    }
}
