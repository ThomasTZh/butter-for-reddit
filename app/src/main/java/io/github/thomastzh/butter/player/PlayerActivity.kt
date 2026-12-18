package io.github.thomastzh.butter.player

import android.content.Context
import android.content.Intent
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.ColorFilter
import android.graphics.Paint
import android.graphics.PixelFormat
import android.graphics.drawable.Drawable
import android.graphics.drawable.GradientDrawable
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.text.TextUtils
import android.util.Log
import android.view.GestureDetector
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.SeekBar
import android.widget.TextView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.Tracks
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.dash.DashMediaSource
import androidx.media3.exoplayer.hls.HlsMediaSource
import androidx.media3.exoplayer.source.MediaSource
import androidx.media3.exoplayer.source.MergingMediaSource
import androidx.media3.exoplayer.source.ProgressiveMediaSource
import androidx.media3.ui.AspectRatioFrameLayout
import androidx.media3.ui.PlayerView
import io.github.thomastzh.butter.ButterRuntime
import io.github.thomastzh.butter.settings.ButterPrefs
import io.github.thomastzh.butter.media.VideoDownloadService
import io.github.thomastzh.butter.media.VideoSourceResolver
import io.github.thomastzh.butter.media.VideoTrigger
import kotlin.math.abs

/**
 * Butter's own fullscreen video player (t25).
 *
 * A short tap on a Reddit-hosted video post sends `open_player` over the butter
 * bridge; this activity resolves the post's DASH manifest with the same
 * extraction the download uses, then plays video and audio together with a
 * deliberately muted/unmuted ExoPlayer according to the sound setting. Back or a
 * swipe down returns to the untouched post (MainActivity keeps its scroll
 * position).
 *
 * v0.2b adds an explicit-source mode for comment videos: `open_player` may carry
 * `sourceUrl` (plus optional `mimeHint`/`audioUrl`), in which case that stream is
 * played directly and the post's own video is never resolved. Progressive, HLS
 * and DASH are inferred from the URL/manifest (see [PlayerSources]). Without
 * `sourceUrl` the original post-URL path below is unchanged.
 *
 * v0.2g keeps the chrome minimal: a 3 dp progress line with compact time labels
 * and small play/pause, mute and download glyphs, all auto-hiding after 2.5 s
 * (a tap toggles them). The download glyph saves the *played* video with sound
 * through [VideoDownloadService]; for an explicit comment source it resolves
 * that media id and never the post URL, so the wrong video cannot be saved.
 */
class PlayerActivity : ComponentActivity() {

    private lateinit var player: ExoPlayer
    private lateinit var playerView: PlayerView
    private lateinit var loading: ProgressBar
    private lateinit var errorView: TextView
    private lateinit var hintView: TextView
    private lateinit var seekBar: SeekBar
    private lateinit var positionText: TextView
    private lateinit var durationText: TextView
    private lateinit var playPause: PlayerGlyphButton
    private lateinit var muteButton: PlayerGlyphButton
    private lateinit var downloadButton: PlayerGlyphButton
    private lateinit var downloadLabel: TextView
    private lateinit var controls: LinearLayout
    private lateinit var closeButton: TextView

    private lateinit var postId: String
    private lateinit var pageUrl: String
    private var title: String? = null

    /** v0.2b explicit source: set when the caller knows the exact stream. */
    private var sourceUrl: String? = null
    private var sourceMimeHint: String? = null
    private var sourceAudioUrl: String? = null
    private var explicitSource = false

    private var preparedLogged = false
    private var closed = false
    private var lastSources: VideoSourceResolver.Sources? = null
    private var triedFallback = false

    private var downX = 0f
    private var downY = 0f
    private var swipeDismiss = false

    /** v0.2g minimal chrome: controls hide after this long, tap toggles them. */
    private var controlsVisible = true
    private var awaitedDownload = false

    /** v0.2g in-player download: what the play button may save. */
    private var downloadAvailable = true
    private var downloadUnavailableReason: String? = null
    private var downloadUnavailableLabel: String? = null
    private var downloadMediaId: String? = null
    private var downloadExplicit = false

    private val hideControls = Runnable { hideControlsNow() }

    private val downloadTicker = object : Runnable {
        override fun run() {
            if (closed) return
            updateDownloadUi()
            mainHandler.postDelayed(this, DOWNLOAD_POLL_MS)
        }
    }

    private val mainHandler = Handler(Looper.getMainLooper())

    private val screenWidth: Int
        get() = resources.displayMetrics.widthPixels

    private val screenHeight: Int
        get() = resources.displayMetrics.heightPixels

    private val ticker = object : Runnable {
        override fun run() {
            if (closed) return
            updateProgress()
            mainHandler.postDelayed(this, 250)
        }
    }

    private val gestureDetector by lazy {
        GestureDetector(this, object : GestureDetector.SimpleOnGestureListener() {
            override fun onDown(e: MotionEvent): Boolean = true

            override fun onSingleTapConfirmed(e: MotionEvent): Boolean {
                if (closed) return true
                if (controlsVisible && isInsideControls(e.rawX, e.rawY)) {
                    // Tapping the bar itself just keeps it alive; never hide it
                    // from under the finger.
                    showControls()
                } else if (controlsVisible) {
                    hideControlsNow()
                } else {
                    showControls()
                }
                return true
            }

            override fun onDoubleTap(e: MotionEvent): Boolean {
                if (e.y > screenHeight - dp(170)) return false
                val delta = 10_000L
                if (e.x < screenWidth / 2f) {
                    val target = (player.currentPosition - delta).coerceAtLeast(0)
                    player.seekTo(target)
                    Log.i(TAG, "player.seek.double direction=back position=$target")
                    showHint("\u2212 10 s")
                } else {
                    val target = (player.currentPosition + delta)
                        .coerceAtMost(player.duration.coerceAtLeast(0L))
                    player.seekTo(target)
                    Log.i(TAG, "player.seek.double direction=forward position=$target")
                    showHint("+ 10 s")
                }
                return true
            }
        })
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        postId = intent.getStringExtra(EXTRA_POST_ID).orEmpty()
        title = intent.getStringExtra(EXTRA_TITLE)
        pageUrl = intent.getStringExtra(EXTRA_POST_URL).orEmpty().ifBlank {
            if (postId.isNotBlank()) {
                "https://www.reddit.com/comments/${postId.removePrefix("t3_")}"
            } else {
                ""
            }
        }
        // v0.2b explicit source. An invalid scheme is refused here as well as in
        // MediaBridge, so a stale intent cannot turn the player into a generic
        // file/URL opener.
        val rawSource = intent.getStringExtra(EXTRA_SOURCE_URL)?.trim().orEmpty()
        sourceUrl = rawSource.takeIf { it.startsWith("https://") || it.startsWith("http://") }
        sourceMimeHint = intent.getStringExtra(EXTRA_SOURCE_MIME)?.trim()?.takeIf { it.isNotBlank() }
        sourceAudioUrl = intent.getStringExtra(EXTRA_AUDIO_URL)?.trim()?.takeIf { it.isNotBlank() }
        explicitSource = sourceUrl != null
        if (rawSource.isNotBlank() && sourceUrl == null) {
            Log.w(TAG, "player.source.rejected reason=scheme url=$rawSource")
        }
        Log.i(
            TAG,
            "player.open postId=$postId postUrl=$pageUrl explicit=$explicitSource " +
                "source=$sourceUrl mime=$sourceMimeHint audio=$sourceAudioUrl",
        )
        if (pageUrl.isBlank()) {
            showFatal("No post to play")
            return
        }
        resolveDownloadTarget()

        val startMuted = !ButterPrefs.read(this).playSound
        buildUi(startMuted)
        player = ExoPlayer.Builder(this).build().also { exo ->
            // v0.3.1f: audio focus follows the sound state. media3's
            // AudioFocusManager requests AUDIOFOCUS_GAIN as soon as
            // playWhenReady is true, regardless of volume, so a player that
            // opens muted (sound setting off) still paused background music.
            // handleAudioFocus=false is media3's supported switch for a session
            // that must not take focus; toggleMute() flips it when the user
            // changes sound. Measured: docs/evidence/v031/audio-focus/.
            exo.setAudioAttributes(playerAudioAttributes(), !startMuted)
            // User verdict: deliberate playback follows the sound setting. With
            // sound off, open muted and make the toggle show "Unmute"; the tap
            // itself no longer implies sound. The toggle can always unmute.
            exo.volume = if (startMuted) 0f else 1f
            Log.i(
                TAG,
                "player.mute.start muted=$startMuted volume=${exo.volume} " +
                    "settingPlaySound=${!startMuted} focusHandling=${!startMuted}",
            )
            exo.addListener(object : Player.Listener {
                override fun onPlaybackStateChanged(playbackState: Int) {
                    loading.visibility =
                        if (playbackState == Player.STATE_BUFFERING) View.VISIBLE else View.GONE
                    if (playbackState == Player.STATE_READY && !preparedLogged) {
                        preparedLogged = true
                        Log.i(TAG, "player.state prepared duration=${exo.duration}")
                        Log.i(
                            TAG,
                            "player.audio unmuted=${exo.volume > 0f} volume=${exo.volume}",
                        )
                    }
                    updatePlayPause()
                }

                override fun onPlayerError(error: PlaybackException) {
                    Log.e(
                        TAG,
                        "player.state error reason=${error.errorCodeName}: ${error.message} " +
                            "explicit=$explicitSource",
                    )
                    val sources = lastSources
                    if (!preparedLogged && !triedFallback && sources != null) {
                        triedFallback = true
                        Log.i(TAG, "player.fallback kind=progressive reason=dash-error")
                        play(sources, preferDash = false)
                    } else if (explicitSource) {
                        // Comment video: do not fall back to the post's own
                        // video, surface a readable error and return.
                        Log.i(TAG, "player.source.error explicit=true url=$sourceUrl")
                        showError(EXPLICIT_ERROR)
                    } else {
                        showError("Video could not be played")
                    }
                }

                override fun onIsPlayingChanged(isPlaying: Boolean) {
                    updatePlayPause()
                }

                override fun onTracksChanged(tracks: Tracks) {
                    var audio = 0
                    var video = 0
                    var audioMime = ""
                    for (group in tracks.groups) {
                        if (!group.isSupported) continue
                        val format = group.getTrackFormat(0)
                        when {
                            format.sampleMimeType?.startsWith("audio/") == true -> {
                                audio++
                                audioMime = format.sampleMimeType.orEmpty()
                            }
                            format.sampleMimeType?.startsWith("video/") == true -> video++
                        }
                    }
                    Log.i(TAG, "player.tracks audio=$audio video=$video mime=$audioMime")
                }
            })
        }
        playerView.player = player
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                Log.i(TAG, "back.dispatch activity=Player canGoBack=false action=close")
                close("back")
            }
        })
        resolveAndPlay()
        mainHandler.post(ticker)
        mainHandler.post(downloadTicker)
    }

    /**
     * v0.2g minimal chrome: no panel, no large buttons. A soft bottom scrim
     * holds a small icon row (play/pause, mute, download + status text) above a
     * 3 dp seek line with 10 sp time labels. The bar auto-hides after
     * [CONTROLS_HIDE_MS]; a tap toggles it.
     */
    private fun buildUi(startMuted: Boolean) {
        val root = FrameLayout(this).apply { setBackgroundColor(Color.BLACK) }
        applySystemBarInsets(root)
        playerView = PlayerView(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
            useController = false
            resizeMode = AspectRatioFrameLayout.RESIZE_MODE_FIT
        }
        root.addView(playerView)

        loading = ProgressBar(this).apply {
            layoutParams = FrameLayout.LayoutParams(dp(48), dp(48), Gravity.CENTER)
            visibility = View.VISIBLE
        }
        errorView = overlayText("").apply {
            visibility = View.GONE
            textSize = 18f
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.WRAP_CONTENT,
                FrameLayout.LayoutParams.WRAP_CONTENT,
                Gravity.CENTER,
            ).apply { marginStart = dp(24); marginEnd = dp(24) }
        }
        hintView = overlayText("").apply {
            visibility = View.GONE
            textSize = 20f
        }
        closeButton = overlayText("\u2715").apply {
            layoutParams = FrameLayout.LayoutParams(dp(44), dp(44), Gravity.TOP or Gravity.START)
                .apply { topMargin = dp(8); marginStart = dp(4) }
            contentDescription = "Close player"
            setOnClickListener { close("button") }
        }

        controls = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.BOTTOM
            background = GradientDrawable(
                GradientDrawable.Orientation.BOTTOM_TOP,
                intArrayOf(0xCC000000.toInt(), 0x00000000),
            )
            setPadding(dp(10), dp(22), dp(10), dp(4))
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
                Gravity.BOTTOM,
            )
        }

        val iconRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        playPause = PlayerGlyphButton(this, PlayerGlyph.PAUSE).apply {
            layoutParams = LinearLayout.LayoutParams(dp(38), dp(38))
            contentDescription = "Pause"
            setOnClickListener { togglePlayback() }
        }
        muteButton = PlayerGlyphButton(
            this,
            if (startMuted) PlayerGlyph.MUTE else PlayerGlyph.UNMUTE,
        ).apply {
            layoutParams = LinearLayout.LayoutParams(dp(38), dp(38))
            contentDescription = "Mute or unmute"
            setOnClickListener { toggleMute() }
        }
        downloadButton = PlayerGlyphButton(this, PlayerGlyph.DOWNLOAD).apply {
            layoutParams = LinearLayout.LayoutParams(dp(38), dp(38))
            contentDescription = "Download this video"
            setOnClickListener { startDownload() }
        }
        downloadLabel = TextView(this).apply {
            text = "Download"
            setTextColor(0xDDFFFFFF.toInt())
            textSize = 11f
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
                .apply { marginStart = dp(2) }
        }
        iconRow.addView(playPause)
        iconRow.addView(muteButton)
        iconRow.addView(downloadButton)
        iconRow.addView(downloadLabel)

        val seekRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        positionText = compactTimeText("0:00")
        durationText = compactTimeText("0:00")
        seekBar = SeekBar(this).apply {
            layoutParams = LinearLayout.LayoutParams(0, dp(24), 1f)
            progressDrawable = ThinProgressDrawable(
                trackColor = 0x38FFFFFF,
                progressColor = 0xFFFF4500.toInt(),
                thicknessPx = dp(3),
            )
            thumb = GradientDrawable().apply {
                shape = GradientDrawable.OVAL
                setColor(0xFFFFFFFF.toInt())
                setSize(dp(8), dp(8))
            }
            splitTrack = false
            thumbOffset = 0
            setPadding(dp(6), 0, dp(6), 0)
        }
        seekBar.setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
            override fun onProgressChanged(bar: SeekBar, progress: Int, fromUser: Boolean) {
                if (fromUser) positionText.text = format(progress.toLong())
            }

            override fun onStartTrackingTouch(bar: SeekBar) {
                showControls()
            }

            override fun onStopTrackingTouch(bar: SeekBar) {
                player.seekTo(bar.progress.toLong())
                Log.i(TAG, "player.seek position=${bar.progress} source=bar")
                showControls()
            }
        })
        seekRow.addView(positionText)
        seekRow.addView(seekBar)
        seekRow.addView(durationText)

        controls.addView(iconRow)
        controls.addView(seekRow)

        // Painting order: video, control bar, transient overlays, close on top.
        root.addView(controls)
        root.addView(loading)
        root.addView(errorView)
        root.addView(hintView)
        root.addView(closeButton)
        setContentView(root)
        updatePlayPause()
        updateMuteGlyph()
        updateDownloadUi(force = true)
        showControls()
    }

    // --- v0.2g minimal chrome ---------------------------------------------

    private fun showControls() {
        if (closed || !::controls.isInitialized) return
        if (!controlsVisible) {
            Log.i(TAG, "player.controls visible=true")
        }
        controls.visibility = View.VISIBLE
        controlsVisible = true
        mainHandler.removeCallbacks(hideControls)
        mainHandler.postDelayed(hideControls, CONTROLS_HIDE_MS)
    }

    private fun hideControlsNow() {
        if (closed || !::controls.isInitialized) return
        if (controlsVisible) {
            Log.i(TAG, "player.controls visible=false")
        }
        controls.visibility = View.GONE
        controlsVisible = false
        mainHandler.removeCallbacks(hideControls)
    }

    private fun isInsideControls(rawX: Float, rawY: Float): Boolean {
        if (!::controls.isInitialized || controls.width == 0) return false
        val location = IntArray(2)
        controls.getLocationOnScreen(location)
        return rawX >= location[0] && rawX <= location[0] + controls.width &&
            rawY >= location[1] && rawY <= location[1] + controls.height
    }

    private fun togglePlayback() {
        if (player.isPlaying) {
            player.pause()
            Log.i(TAG, "player.control playing=false")
        } else {
            player.play()
            Log.i(TAG, "player.control playing=true")
        }
        updatePlayPause()
        showControls()
    }

    private fun toggleMute() {
        val wasMuted = player.volume <= 0f
        val nowMuted = !wasMuted
        // v0.3.1f: mute means no sound, so it also means no audio focus. The
        // order is deliberate: silence (or restore sound) first, then flip
        // media3's focus handling. handleAudioFocus=false makes media3 abandon
        // a held request; true requests focus again while playing, so
        // background music pauses only when the user actually unmutes.
        player.volume = if (nowMuted) 0f else 1f
        player.setAudioAttributes(playerAudioAttributes(), !nowMuted)
        Log.i(
            TAG,
            "player.mute muted=$nowMuted volume=${player.volume} focusHandling=${!nowMuted}",
        )
        updateMuteGlyph()
        showControls()
    }

    /**
     * v0.3.1f: the media audio attributes used for focus requests, shared by
     * the ExoPlayer setup and [toggleMute] so the attributes cannot drift.
     */
    private fun playerAudioAttributes(): AudioAttributes = AudioAttributes.Builder()
        .setUsage(C.USAGE_MEDIA)
        .setContentType(C.AUDIO_CONTENT_TYPE_MOVIE)
        .build()

    private fun updateMuteGlyph() {
        if (!::muteButton.isInitialized || !::player.isInitialized) return
        val muted = player.volume <= 0f
        muteButton.glyph = if (muted) PlayerGlyph.MUTE else PlayerGlyph.UNMUTE
        muteButton.contentDescription =
            if (muted) "Muted, tap to unmute" else "Sound on, tap to mute"
    }

    // --- v0.2g in-player download -----------------------------------------

    /**
     * Decides what the download glyph may save. The post path downloads the
     * post's own video through the existing resolver. An explicit comment
     * source is downloaded by its v.redd.it media id (DASH video+audio) or, for
     * a non-Reddit host, only when the caller supplied a separate audio track;
     * otherwise the button is disabled with a reason. The post URL is never used
     * for an explicit source, so the wrong video cannot be downloaded.
     */
    private fun resolveDownloadTarget() {
        val explicit = sourceUrl
        if (explicit == null) {
            downloadAvailable = true
            Log.i(TAG, "player.download.availability explicit=false available=true post=$pageUrl")
            return
        }
        downloadExplicit = true
        downloadMediaId = PlayerSources.redditMediaId(explicit)
        val hasAudio = sourceAudioUrl != null
        downloadAvailable = downloadMediaId != null || hasAudio
        downloadUnavailableReason = if (downloadAvailable) {
            null
        } else {
            "This comment video has no downloadable audio track"
        }
        downloadUnavailableLabel = if (downloadAvailable) null else "No downloadable audio"
        Log.i(
            TAG,
            "player.download.availability explicit=true available=$downloadAvailable " +
                "mediaId=$downloadMediaId audio=$sourceAudioUrl " +
                "reason=$downloadUnavailableReason",
        )
    }

    private fun startDownload() {
        if (closed) return
        showControls()
        if (!downloadAvailable) {
            Log.i(TAG, "player.download.unavailable reason=$downloadUnavailableReason")
            Toast.makeText(
                this,
                downloadUnavailableReason ?: "This video cannot be downloaded",
                Toast.LENGTH_SHORT,
            ).show()
            return
        }
        val status = VideoDownloadService.currentStatus()
        if (status.running) {
            Log.i(TAG, "player.download.skip reason=running percent=${status.percent}")
            return
        }
        val directVideo = if (downloadExplicit && downloadMediaId == null) sourceUrl else null
        val directAudio = if (downloadExplicit && downloadMediaId == null) sourceAudioUrl else null
        VideoDownloadService.start(
            context = this,
            pageUrl = pageUrl,
            title = title,
            videoUrl = directVideo,
            audioUrl = directAudio,
            sourceUrl = if (downloadExplicit) sourceUrl else null,
        )
        awaitedDownload = true
        Log.i(
            TAG,
            "player.download.start page=$pageUrl explicit=$downloadExplicit " +
                "mediaId=$downloadMediaId source=${if (downloadExplicit) sourceUrl else null}",
        )
        Toast.makeText(this, "Downloading video with sound\u2026", Toast.LENGTH_SHORT).show()
        updateDownloadUi(force = true)
    }

    private fun updateDownloadUi(force: Boolean = false) {
        if (closed || !::downloadLabel.isInitialized) return
        val status = VideoDownloadService.currentStatus()
        val terminalFresh = status.finishedAt > 0L &&
            System.currentTimeMillis() - status.finishedAt < DOWNLOAD_RESULT_TTL_MS
        val label: String
        var enabled = downloadAvailable
        when {
            status.running -> {
                enabled = false
                label = "Downloading\u2026 ${status.percent}%"
            }
            !downloadAvailable -> label = downloadUnavailableLabel ?: "Not downloadable"
            (awaitedDownload || terminalFresh) && status.error != null -> label = "Download failed"
            (awaitedDownload || terminalFresh) && status.savedName != null ->
                label = "Saved: ${status.savedName}"
            else -> label = "Download"
        }
        if (awaitedDownload && !status.running &&
            (status.savedName != null || status.error != null)
        ) {
            awaitedDownload = false
            val message = status.error?.let { "Download failed" }
                ?: status.savedName?.let { "Saved: $it" }
            if (message != null) {
                Toast.makeText(this, message, Toast.LENGTH_SHORT).show()
            }
        }
        downloadButton.isEnabled = enabled
        if (label != downloadLabel.text.toString()) {
            downloadLabel.text = label
            Log.i(TAG, "player.download.ui label=$label enabled=$enabled running=${status.running}")
        }
        val description = when {
            !downloadAvailable -> downloadUnavailableReason ?: "Download unavailable"
            status.running -> "Download in progress"
            else -> "Download this video"
        }
        if (downloadButton.contentDescription != description) {
            downloadButton.contentDescription = description
        }
        if (force) {
            Log.i(
                TAG,
                "player.download.ui label=$label enabled=$enabled running=${status.running}",
            )
        }
    }

    private fun resolveAndPlay() {
        val explicit = sourceUrl
        if (explicit != null) {
            Log.i(TAG, "player.source explicit=true url=$explicit")
            playExplicit(explicit)
            return
        }
        Log.i(TAG, "player.source explicit=false url=$pageUrl")
        loading.visibility = View.VISIBLE
        try {
            VideoTrigger.probe(this, ButterRuntime.get(this), pageUrl) { sources ->
                if (isFinishing || isDestroyed || closed) return@probe
                if (sources == null) {
                    Log.w(TAG, "player.resolve.missing page=$pageUrl")
                    showError("No playable video found for this post")
                    return@probe
                }
                play(sources)
            }
        } catch (error: Exception) {
            Log.e(TAG, "player.resolve.error ${error.javaClass.simpleName}: ${error.message}")
            showError("No playable video found for this post")
        }
    }

    // --- v0.2b explicit source ---------------------------------------------

    /**
     * Plays the caller-provided stream directly. There is deliberately no
     * fallback to the post's own video: for a comment video that would play the
     * wrong media, which is the defect v0.2b exists to avoid. A failure shows a
     * readable message and closes the player back to the caller.
     */
    private fun playExplicit(url: String) {
        loading.visibility = View.VISIBLE
        try {
            val mediaSource = buildExplicitMediaSource(url, sourceMimeHint, sourceAudioUrl)
            player.setMediaSource(mediaSource)
            player.prepare()
            player.playWhenReady = true
        } catch (error: Exception) {
            Log.e(
                TAG,
                "player.source.error explicit=true url=$url " +
                    "${error.javaClass.simpleName}: ${error.message}",
            )
            showError(EXPLICIT_ERROR)
        }
    }

    private fun buildExplicitMediaSource(
        videoUrl: String,
        mimeHint: String?,
        audioUrl: String?,
    ): MediaSource {
        val dataSource = httpDataSourceFactory()
        val kind = PlayerSources.kindOf(videoUrl, mimeHint)
        Log.i(
            TAG,
            "player.source.explicit kind=${kind.name.lowercase()} url=$videoUrl " +
                "mime=$mimeHint audio=$audioUrl referer=$pageUrl",
        )
        return when (kind) {
            PlayerSourceKind.DASH -> DashMediaSource.Factory(dataSource)
                .createMediaSource(MediaItem.fromUri(videoUrl))

            PlayerSourceKind.HLS -> HlsMediaSource.Factory(dataSource)
                .createMediaSource(MediaItem.fromUri(videoUrl))

            PlayerSourceKind.PROGRESSIVE -> {
                val video = ProgressiveMediaSource.Factory(dataSource)
                    .createMediaSource(MediaItem.fromUri(videoUrl))
                val audio = audioUrl
                if (audio == null) {
                    video
                } else {
                    Log.i(TAG, "player.source.explicit kind=merge audio=$audio")
                    MergingMediaSource(
                        video,
                        ProgressiveMediaSource.Factory(dataSource)
                            .createMediaSource(MediaItem.fromUri(audio)),
                    )
                }
            }
        }
    }

    private fun play(sources: VideoSourceResolver.Sources, preferDash: Boolean = true) {
        lastSources = sources
        val mediaSource = buildMediaSource(sources, preferDash)
        player.setMediaSource(mediaSource)
        player.prepare()
        player.playWhenReady = true
    }

    private fun httpDataSourceFactory(): DefaultHttpDataSource.Factory =
        DefaultHttpDataSource.Factory()
            .setUserAgent(USER_AGENT)
            .setAllowCrossProtocolRedirects(true)
            .setDefaultRequestProperties(
                mapOf(
                    "Referer" to pageUrl,
                    "Origin" to "https://www.reddit.com",
                ),
            )

    private fun buildMediaSource(
        sources: VideoSourceResolver.Sources,
        preferDash: Boolean = true,
    ): MediaSource {
        val dataSource = httpDataSourceFactory()
        // The MPD exists for every v.redd.it video, even when the HTML
        // extraction only found a CMAF/MP4 URL; preferring it gives audio.
        val mpd = if (preferDash) {
            DASH_ID.find(sources.videoUrl)?.groupValues?.getOrNull(1)
                ?.let { "https://v.redd.it/$it/DASHPlaylist.mpd" }
        } else {
            null
        }
        return when {
            mpd != null -> {
                Log.i(TAG, "player.source kind=dash url=$mpd")
                DashMediaSource.Factory(dataSource)
                    .createMediaSource(MediaItem.fromUri(mpd))
            }
            sources.audioUrl != null -> {
                Log.i(
                    TAG,
                    "player.source kind=merge video=${sources.videoUrl} audio=${sources.audioUrl}",
                )
                MergingMediaSource(
                    ProgressiveMediaSource.Factory(dataSource)
                        .createMediaSource(MediaItem.fromUri(sources.videoUrl)),
                    ProgressiveMediaSource.Factory(dataSource)
                        .createMediaSource(MediaItem.fromUri(sources.audioUrl)),
                )
            }
            else -> {
                Log.i(TAG, "player.source kind=progressive url=${sources.videoUrl}")
                ProgressiveMediaSource.Factory(dataSource)
                    .createMediaSource(MediaItem.fromUri(sources.videoUrl))
            }
        }
    }

    private fun updateProgress() {
        val duration = player.duration.coerceAtLeast(0L)
        val max = duration.coerceAtMost(Int.MAX_VALUE.toLong()).toInt()
        if (max > 0) seekBar.max = max
        if (!seekBar.isPressed) {
            seekBar.progress = player.currentPosition.coerceIn(0L, max.toLong()).toInt()
        }
        positionText.text = format(player.currentPosition)
        durationText.text = format(duration)
    }

    private fun updatePlayPause() {
        if (!::playPause.isInitialized || !::player.isInitialized) return
        val playing = player.isPlaying
        playPause.glyph = if (playing) PlayerGlyph.PAUSE else PlayerGlyph.PLAY
        playPause.contentDescription = if (playing) "Pause" else "Play"
    }

    private fun compactTimeText(text: String): TextView = TextView(this).apply {
        this.text = text
        setTextColor(0xCCFFFFFF.toInt())
        textSize = 10f
        gravity = Gravity.CENTER
        minWidth = dp(34)
        includeFontPadding = false
        setShadowLayer(2f, 0f, 1f, 0x99000000.toInt())
    }

    private fun showHint(text: String) {
        hintView.text = text
        hintView.visibility = View.VISIBLE
        mainHandler.removeCallbacksAndMessages(hintView)
        mainHandler.postDelayed({ hintView.visibility = View.GONE }, 700)
    }

    private fun showError(message: String) {
        if (closed) return
        hideControlsNow()
        errorView.text = message
        errorView.visibility = View.VISIBLE
        loading.visibility = View.GONE
        mainHandler.postDelayed({ close("error") }, 2_500)
    }

    private fun showFatal(message: String) {
        Log.w(TAG, "player.skip reason=$message")
        closed = true
        finish()
    }

    private fun close(reason: String) {
        if (closed) return
        closed = true
        Log.i(TAG, "player.close reason=$reason")
        mainHandler.removeCallbacksAndMessages(null)
        runCatching { player.release() }
        finish()
    }

    override fun dispatchTouchEvent(event: MotionEvent): Boolean {
        gestureDetector.onTouchEvent(event)
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                downX = event.rawX
                downY = event.rawY
                swipeDismiss = false
            }
            MotionEvent.ACTION_MOVE -> {
                if (swipeDismiss) return super.dispatchTouchEvent(event)
                val dy = event.rawY - downY
                val dx = event.rawX - downX
                if (event.rawY < screenHeight - dp(200) && dy > dp(120) &&
                    abs(dy) > abs(dx) * 1.4f
                ) {
                    swipeDismiss = true
                }
            }
            MotionEvent.ACTION_UP -> {
                if (swipeDismiss) {
                    swipeDismiss = false
                    close("swipe")
                    return true
                }
            }
        }
        return super.dispatchTouchEvent(event)
    }

    private fun applySystemBarInsets(view: View) {
        if (android.os.Build.VERSION.SDK_INT >= 30) {
            view.setOnApplyWindowInsetsListener { v, insets ->
                val bars = insets.getInsets(android.view.WindowInsets.Type.systemBars())
                v.setPadding(0, bars.top, 0, bars.bottom)
                insets
            }
        }
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        Log.i(TAG, "back.focus activity=Player hasFocus=$hasFocus")
    }

    override fun onDestroy() {
        Log.i(TAG, "back.finish activity=Player")
        mainHandler.removeCallbacksAndMessages(null)
        if (::player.isInitialized) runCatching { player.release() }
        super.onDestroy()
    }

    private fun overlayText(text: String): TextView = TextView(this).apply {
        this.text = text
        setTextColor(Color.WHITE)
        textSize = 16f
        gravity = Gravity.CENTER
        setPadding(dp(8), dp(4), dp(8), dp(4))
        setBackgroundColor(0x66000000)
    }

    private fun format(ms: Long): String {
        val total = (ms.coerceAtLeast(0L) / 1000).toInt()
        val hours = total / 3600
        val minutes = (total % 3600) / 60
        val seconds = total % 60
        return if (hours > 0) {
            "%d:%02d:%02d".format(hours, minutes, seconds)
        } else {
            "%d:%02d".format(minutes, seconds)
        }
    }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()

    companion object {
        const val TAG = "ButterConsole"
        const val EXTRA_POST_ID = "postId"
        const val EXTRA_TITLE = "title"
        const val EXTRA_POST_URL = "postUrl"

        /** v0.2b explicit stream, used by comment videos. */
        const val EXTRA_SOURCE_URL = "sourceUrl"
        const val EXTRA_SOURCE_MIME = "mimeHint"
        const val EXTRA_AUDIO_URL = "audioUrl"

        private const val USER_AGENT =
            "Mozilla/5.0 (Android 15; Mobile; rv:153.0) Gecko/153.0 Butter/0.1"

        /** Readable, user-facing failure for an explicit (comment) source. */
        private const val EXPLICIT_ERROR = "This video could not be played"

        /** v0.2g minimal chrome: controls hide after this long. */
        private const val CONTROLS_HIDE_MS = 2_500L

        /** v0.2g in-player download: status poll interval and result display. */
        private const val DOWNLOAD_POLL_MS = 500L
        private const val DOWNLOAD_RESULT_TTL_MS = 15_000L

        private val DASH_ID = Regex("""https://v\.redd\.it/([A-Za-z0-9]+)/""")

        /**
         * The original post-page entry point. Left untouched for v0.2b: without
         * an explicit source the player resolves and plays the post exactly as
         * before.
         */
        fun intent(
            context: Context,
            postId: String,
            title: String?,
            postUrl: String?,
        ): Intent = Intent(context, PlayerActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            putExtra(EXTRA_POST_ID, postId)
            putExtra(EXTRA_TITLE, title)
            putExtra(EXTRA_POST_URL, postUrl.orEmpty())
        }

        /**
         * v0.2b entry point for comment videos: a known stream URL is played
         * directly, with optional mime hint and separate audio track. [postUrl]
         * still names the post (HTTP Referer and the return/close behaviour).
         */
        fun intent(
            context: Context,
            postId: String,
            title: String?,
            postUrl: String?,
            sourceUrl: String?,
            mimeHint: String?,
            audioUrl: String?,
        ): Intent = intent(context, postId, title, postUrl).apply {
            if (sourceUrl != null) {
                putExtra(EXTRA_SOURCE_URL, sourceUrl)
            }
            if (mimeHint != null) {
                putExtra(EXTRA_SOURCE_MIME, mimeHint)
            }
            if (audioUrl != null) {
                putExtra(EXTRA_AUDIO_URL, audioUrl)
            }
        }
    }
}

/**
 * v0.2g thin seek line: a 3 dp rounded track with an accent progress fill, drawn
 * centred inside the SeekBar's bounds so the touch target stays 24 dp while the
 * visible line stays thin. The SeekBar sets level 0..10000 as it does for its
 * stock drawable.
 */
private class ThinProgressDrawable(
    private val trackColor: Int,
    private val progressColor: Int,
    private val thicknessPx: Int,
) : Drawable() {

    private val paint = Paint(Paint.ANTI_ALIAS_FLAG)
    private val radius = thicknessPx / 2f

    override fun draw(canvas: Canvas) {
        val bounds = bounds
        if (bounds.isEmpty) {
            return
        }
        val height = thicknessPx.toFloat()
        val top = bounds.top + (bounds.height() - height) / 2f
        val bottom = top + height
        paint.color = trackColor
        canvas.drawRoundRect(
            bounds.left.toFloat(), top, bounds.right.toFloat(), bottom, radius, radius, paint,
        )
        val fraction = (level.coerceIn(0, 10_000)) / 10_000f
        if (fraction <= 0f) {
            return
        }
        paint.color = progressColor
        val right = bounds.left + bounds.width() * fraction
        canvas.drawRoundRect(
            bounds.left.toFloat(), top, right, bottom, radius, radius, paint,
        )
    }

    override fun onLevelChange(level: Int): Boolean {
        invalidateSelf()
        return true
    }

    override fun setAlpha(alpha: Int) {
        paint.alpha = alpha
        invalidateSelf()
    }

    override fun setColorFilter(colorFilter: ColorFilter?) {
        paint.colorFilter = colorFilter
        invalidateSelf()
    }

    @Deprecated("Deprecated in Java")
    override fun getOpacity(): Int = PixelFormat.TRANSLUCENT
}
