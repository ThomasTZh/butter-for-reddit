package io.github.thomastzh.butter.media

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.media.MediaMetadataRetriever
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.util.Log
import android.widget.Toast
import io.github.thomastzh.butter.ButterRuntime
import java.io.ByteArrayOutputStream
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import java.util.concurrent.atomic.AtomicBoolean
import org.mozilla.geckoview.GeckoWebExecutor
import org.mozilla.geckoview.WebRequest

/**
 * Foreground (dataSync) service that downloads a v.redd.it video and its audio
 * track, muxes them with [Muxer] and inserts the result into Movies/Butter.
 *
 * Flow: resolve sources -> download video -> download audio -> mux
 * (passthrough first, transcode fallback) -> MediaStore. Progress is shown in a
 * notification; the finished notification opens the saved file in the phone's
 * player.
 *
 * Failure policy: never silent. If the mux fails the video-only and audio-only
 * files are saved separately with an explicit notification and the real error in
 * logcat. A video post without an audio track is saved with a message saying so.
 */
class VideoDownloadService : Service() {

    private val worker = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "butter-video-download").apply { isDaemon = true }
    }
    private val mainHandler = Handler(Looper.getMainLooper())
    private val cacheCleanup = AtomicBoolean(false)

    private data class Job(
        val pageUrl: String,
        val title: String?,
        val videoUrl: String?,
        val audioUrl: String?,
        /** v0.2g: exact media the player is showing; never resolved via pageUrl. */
        val sourceUrl: String?,
    )

    /**
     * Observable lifecycle of the latest download (v0.2g). The player polls
     * [currentStatus] to disable its download icon while a download runs, show
     * progress, and surface the saved file name or failure without leaving the
     * overlay. Immutable + @Volatile so worker-thread writes are safe to read.
     */
    data class DownloadStatus(
        val running: Boolean = false,
        val percent: Int = 0,
        val detail: String? = null,
        val savedName: String? = null,
        val error: String? = null,
        val finishedAt: Long = 0L,
    )

    override fun onCreate() {
        super.onCreate()
        createNotificationChannel()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action != ACTION_START) {
            stopSelf()
            return START_NOT_STICKY
        }
        val job = Job(
            pageUrl = intent.getStringExtra(EXTRA_PAGE_URL).orEmpty(),
            title = intent.getStringExtra(EXTRA_TITLE),
            videoUrl = intent.getStringExtra(EXTRA_VIDEO_URL),
            audioUrl = intent.getStringExtra(EXTRA_AUDIO_URL),
            sourceUrl = intent.getStringExtra(EXTRA_SOURCE_URL),
        )
        Log.i(
            TAG,
            "media.download.service.start page=${job.pageUrl} video=${job.videoUrl} " +
                "audio=${job.audioUrl} source=${job.sourceUrl} title=${job.title}",
        )
        publishStatus(DownloadStatus(running = true, percent = 0, detail = "Preparing video…"))
        startForegroundCompat(buildProgressNotification(0, "Preparing video…"))
        worker.execute { runJob(job) }
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        if (lastStatus.running) {
            Log.w(TAG, "media.download.stopped before completion")
            publishStatus(
                DownloadStatus(
                    running = false,
                    error = "Download stopped",
                    finishedAt = System.currentTimeMillis(),
                ),
            )
        }
        worker.shutdownNow()
        super.onDestroy()
    }

    // --- job --------------------------------------------------------------

    private fun runJob(job: Job) {
        val downloadDir = File(cacheDir, "media-downloads").apply { mkdirs() }
        var videoFile: File? = null
        var audioFile: File? = null
        var muxedFile: File? = null
        try {
            updateProgress(2, "Resolving video…")
            val sources = resolveSources(job)
            Log.i(
                TAG,
                "media.download.sources page=${sources.pageUrl} video=${sources.videoUrl} " +
                    "audio=${sources.audioUrl} dash=${sources.fromDash} title=${sources.title}",
            )
            val safeTitle = sanitize(sources.title ?: job.title ?: "reddit_video")
            val displayBase = (sources.title ?: job.title ?: "Reddit video").trim()

            videoFile = File(downloadDir, "$safeTitle-video.mp4")
            download(sources.videoUrl, videoFile) { read, total ->
                updateProgress(5 + percentage(read, total, 40), "Downloading video…")
            }
            Log.i(
                TAG,
                "media.download.video.ok file=${videoFile.absolutePath} size=${videoFile.length()}",
            )

            if (sources.audioUrl.isNullOrBlank()) {
                updateProgress(80, "Saving video…")
                val uri = MediaStoreSaver.saveVideoFile(this, videoFile, "$displayBase (no audio).mp4")
                Log.i(
                    TAG,
                    "media.download.saved kind=video-only path=Movies/Butter " +
                        "size=${videoFile.length()} durationMs=${durationOf(videoFile)} uri=$uri",
                )
                notifyFinished(
                    title = "Video saved (no audio track)",
                    text = "$displayBase — Reddit served this video without a separate audio track",
                    playUri = uri,
                    savedName = "$displayBase (no audio).mp4",
                )
                return
            }

            audioFile = File(downloadDir, "$safeTitle-audio.mp4")
            download(sources.audioUrl, audioFile) { read, total ->
                updateProgress(45 + percentage(read, total, 10), "Downloading audio…")
            }
            Log.i(
                TAG,
                "media.download.audio.ok file=${audioFile.absolutePath} size=${audioFile.length()}",
            )

            updateProgress(58, "Muxing video and audio…")
            muxedFile = File(downloadDir, "$safeTitle-muxed.mp4")
            val muxError = muxBlocking(videoFile, audioFile, muxedFile) { percent ->
                updateProgress(58 + percent * 34 / 100, "Muxing video and audio…")
            }

            if (muxError == null && muxedFile.length() > 0) {
                updateProgress(95, "Saving video…")
                val uri = MediaStoreSaver.saveVideoFile(this, muxedFile, "$displayBase.mp4")
                Log.i(
                    TAG,
                    "media.download.saved kind=muxed path=Movies/Butter size=${muxedFile.length()} " +
                        "durationMs=${durationOf(muxedFile)} uri=$uri",
                )
                if (uri == null) {
                    notifyFailure("Video could not be added to the gallery", muxError)
                } else {
                    notifyFinished(
                        title = "Video saved with sound",
                        text = displayBase,
                        playUri = uri,
                        savedName = "$displayBase.mp4",
                    )
                }
            } else {
                Log.e(
                    TAG,
                    "media.download.mux.failed error=$muxError — saving tracks separately",
                )
                saveSplitFallback(displayBase, videoFile, audioFile, muxError)
            }
        } catch (e: Exception) {
            Log.e(TAG, "media.download.failed ${e.javaClass.simpleName}: ${e.message}")
            val partialVideo = videoFile?.takeIf { it.exists() && it.length() > 0 }
            if (partialVideo != null) {
                Log.w(TAG, "media.download.failed.savingPartialVideo path=${partialVideo.absolutePath}")
                saveSplitFallback(job.title ?: "Reddit video", partialVideo, audioFile, e)
            } else {
                notifyFailure("Download failed: ${e.message}", e)
            }
        } finally {
            videoFile?.delete()
            audioFile?.delete()
            muxedFile?.delete()
            stopForegroundCompat()
            stopSelf()
        }
    }

    private fun resolveSources(job: Job): VideoSourceResolver.Sources {
        val explicitSource = job.sourceUrl
        if (explicitSource != null) {
            return resolveExplicitSources(job, explicitSource)
        }
        val explicit = VideoSourceResolver.resolveFromPayload(
            pageUrl = job.pageUrl,
            videoUrl = job.videoUrl,
            audioUrl = job.audioUrl,
            title = job.title,
        )
        if (explicit != null && explicit.audioUrl != null) {
            return explicit
        }
        if (job.pageUrl.isBlank()) {
            return explicit ?: throw IllegalStateException(
                "download needs a post URL unless the video and audio URLs are provided",
            )
        }
        val fromJson = try {
            VideoSourceResolver.resolve(job.pageUrl, job.videoUrl)
        } catch (e: Exception) {
            Log.w(
                TAG,
                "media.download.resolve.json.failed ${e.javaClass.simpleName}: ${e.message}",
            )
            null
        }
        if (fromJson?.audioUrl != null) {
            return fromJson
        }
        // Reddit's public .json endpoint can be rate-limited for anonymous
        // requests; fall back to the page HTML fetched with Butter's own
        // session, which embeds the same player URLs.
        var fromHtml: VideoSourceResolver.Sources? = null
        for (attempt in 1..HTML_FETCH_ATTEMPTS) {
            fromHtml = try {
                resolveFromPageHtml(job.pageUrl)
            } catch (e: Exception) {
                Log.w(
                    TAG,
                    "media.download.resolve.html.failed attempt=$attempt " +
                        "${e.javaClass.simpleName}: ${e.message}",
                )
                null
            }
            if (fromHtml != null) {
                break
            }
            Log.i(TAG, "media.download.resolve.html.retry attempt=$attempt")
            Thread.sleep(HTML_RETRY_DELAY_MS)
        }
        return fromHtml ?: fromJson ?: explicit
            ?: throw IllegalStateException("No video source found for ${job.pageUrl}")
    }

    /**
     * v0.2g: resolve the exact stream the player is showing for a comment video.
     * A v.redd.it media id is re-resolved into its DASH video+audio tracks; a
     * non-Reddit URL is only usable when the caller supplied the audio track.
     * There is deliberately no fallback to [Job.pageUrl]: the post's video is not
     * the media the user is watching and downloading it would be the wrong file.
     */
    private fun resolveExplicitSources(
        job: Job,
        sourceUrl: String,
    ): VideoSourceResolver.Sources {
        val mediaId = REDDIT_MEDIA_ID.find(sourceUrl)?.groupValues?.getOrNull(1)
        if (mediaId != null) {
            VideoSourceResolver.resolveFromMediaId(mediaId, job.pageUrl, job.title)
                ?.let { sources ->
                    Log.i(
                        TAG,
                        "media.download.resolve.explicit kind=mediaId id=$mediaId " +
                            "video=${sources.videoUrl} audio=${sources.audioUrl}",
                    )
                    return sources
                }
            Log.w(TAG, "media.download.resolve.explicit.dash.failed id=$mediaId url=$sourceUrl")
        }
        val explicitVideo = job.videoUrl?.takeIf { it.isNotBlank() }
        val explicitAudio = job.audioUrl?.takeIf { it.isNotBlank() }
        if (explicitVideo != null && explicitAudio != null) {
            val sources = VideoSourceResolver.resolveFromPayload(
                pageUrl = job.pageUrl,
                videoUrl = explicitVideo,
                audioUrl = explicitAudio,
                title = job.title,
            )
            if (sources != null) {
                Log.i(
                    TAG,
                    "media.download.resolve.explicit kind=payload video=$explicitVideo " +
                        "audio=$explicitAudio",
                )
                return sources
            }
        }
        // v0.3.1c: a reported target stream that carries no separate audio track
        // (for example a comment GIF/video served as an mp4) is saved as the
        // exact file the page reported, video-only, instead of failing or
        // falling back to a different post media. Manifest URLs are never saved
        // as files: a playlist whose tracks could not be parsed has nothing to
        // download. The player never reaches this branch (it only passes an
        // explicit source when it has a media id or an audio track).
        if (explicitVideo != null && !isManifestUrl(explicitVideo)) {
            val source = VideoSourceResolver.resolveFromPayload(
                pageUrl = job.pageUrl,
                videoUrl = explicitVideo,
                audioUrl = null,
                title = job.title,
            )
            if (source != null) {
                Log.i(
                    TAG,
                    "media.download.resolve.explicit kind=video-only video=$explicitVideo",
                )
                return source
            }
        }
        throw IllegalStateException("the comment video has no downloadable audio track")
    }

    /** True for HLS/DASH playlist URLs (not directly downloadable as a file). */
    private fun isManifestUrl(url: String): Boolean {
        val path = url.substringBefore('?').substringBefore('#').lowercase()
        return path.endsWith(".m3u8") || path.endsWith(".mpd") ||
            path.contains("hlsplaylist.m3u8") || path.contains("dashplaylist.mpd")
    }

    private fun resolveFromPageHtml(pageUrl: String): VideoSourceResolver.Sources? {
        val latch = CountDownLatch(1)
        var html: String? = null
        var failure: Throwable? = null
        mainHandler.post {
            try {
                val runtime = ButterRuntime.get(this)
                val request = WebRequest.Builder(pageUrl).build()
                GeckoWebExecutor(runtime).fetch(request).accept(
                    { response ->
                        try {
                            if (response != null && response.statusCode in 200..299) {
                                html = response.body?.use { input ->
                                    val output = ByteArrayOutputStream()
                                    input.copyTo(output, 64 * 1024)
                                    output.toString(Charsets.UTF_8.name())
                                }
                            } else {
                                Log.w(TAG, "media.download.resolve.html.status ${response?.statusCode}")
                            }
                        } catch (e: Exception) {
                            failure = e
                        } finally {
                            latch.countDown()
                        }
                    },
                    { error ->
                        failure = error
                        latch.countDown()
                    },
                )
            } catch (e: Exception) {
                failure = e
                latch.countDown()
            }
        }
        if (!latch.await(40, TimeUnit.SECONDS)) {
            throw TimeoutException("page HTML fetch timed out")
        }
        val pageHtml = html ?: run {
            failure?.let { throw it }
            return null
        }
        Log.i(TAG, "media.download.resolve.html page=$pageUrl bytes=${pageHtml.length}")
        return VideoSourceResolver.resolveFromHtml(pageHtml, pageUrl)
    }

    private fun saveSplitFallback(
        displayBase: String,
        videoFile: File?,
        audioFile: File?,
        error: Throwable?,
    ) {
        val videoUri = videoFile?.takeIf { it.exists() && it.length() > 0 }?.let {
            MediaStoreSaver.saveVideoFile(this, it, "$displayBase (video only).mp4")
        }
        val audioUri = audioFile?.takeIf { it.exists() && it.length() > 0 }?.let {
            MediaStoreSaver.saveAudioFile(this, it, "$displayBase (audio only).m4a")
        }
        Log.i(
            TAG,
            "media.download.saved kind=split videoUri=$videoUri audioUri=$audioUri " +
                "muxError=${error?.javaClass?.simpleName}: ${error?.message}",
        )
        notifyFinished(
            title = "Saved as separate video + audio files",
            text = "Muxing failed (${error?.javaClass?.simpleName ?: "unknown error"}); " +
                "both tracks are in Movies/Butter and Music/Butter",
            playUri = videoUri,
            savedName = "$displayBase (video only).mp4",
        )
        mainHandler.post {
            Toast.makeText(
                this,
                "Muxing failed; video and audio were saved separately",
                Toast.LENGTH_LONG,
            ).show()
        }
    }

    private fun muxBlocking(
        videoFile: File,
        audioFile: File,
        outputFile: File,
        onProgress: (Int) -> Unit,
    ): Throwable? {
        var result: Throwable? = null
        val latch = CountDownLatch(1)
        Muxer.mux(this, videoFile, audioFile, outputFile, onProgress) { error ->
            result = error
            latch.countDown()
        }
        if (!latch.await(15, TimeUnit.MINUTES)) {
            return TimeoutException("mux timed out after 15 minutes")
        }
        return result
    }

    // --- download ---------------------------------------------------------

    private fun download(url: String, target: File, onProgress: (Long, Long) -> Unit) {
        var connection: HttpURLConnection? = null
        try {
            connection = (URL(url).openConnection() as HttpURLConnection).apply {
                connectTimeout = 30_000
                readTimeout = 60_000
                instanceFollowRedirects = true
                setRequestProperty("User-Agent", USER_AGENT)
                setRequestProperty("Accept", "*/*")
            }
            val code = connection.responseCode
            if (code !in 200..299) {
                throw IllegalStateException("HTTP $code for $url")
            }
            val total = connection.contentLengthLong
            var readTotal = 0L
            var lastUpdate = 0L
            connection.inputStream.use { input ->
                target.outputStream().use { output ->
                    val buffer = ByteArray(64 * 1024)
                    while (true) {
                        val read = input.read(buffer)
                        if (read < 0) break
                        output.write(buffer, 0, read)
                        readTotal += read
                        val now = System.currentTimeMillis()
                        if (now - lastUpdate > 300) {
                            lastUpdate = now
                            onProgress(readTotal, if (total > 0) total else readTotal)
                        }
                    }
                }
            }
            onProgress(readTotal, if (total > 0) total else readTotal)
            if (target.length() == 0L) {
                throw IllegalStateException("empty download for $url")
            }
        } finally {
            connection?.disconnect()
        }
    }

    private fun percentage(read: Long, total: Long, span: Int): Int {
        if (total <= 0) {
            return 0
        }
        val fraction = (read.toDouble() / total.toDouble()).coerceIn(0.0, 1.0)
        return (fraction * span).toInt()
    }

    private fun durationOf(file: File): Long {
        val retriever = MediaMetadataRetriever()
        return try {
            retriever.setDataSource(file.absolutePath)
            retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)
                ?.toLongOrNull() ?: -1L
        } catch (e: Exception) {
            -1L
        } finally {
            try {
                retriever.release()
            } catch (ignored: Exception) {
                // best effort
            }
        }
    }

    private fun sanitize(name: String): String {
        val cleaned = name.replace(Regex("[^A-Za-z0-9._ -]"), "_").trim().take(60)
        return cleaned.ifBlank { "reddit_video" }
    }

    // --- notifications ----------------------------------------------------

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return
        }
        val manager = getSystemService(NotificationManager::class.java) ?: return
        if (manager.getNotificationChannel(CHANNEL_ID) != null) {
            return
        }
        val channel = NotificationChannel(
            CHANNEL_ID,
            "Media downloads",
            NotificationManager.IMPORTANCE_LOW,
        ).apply {
            description = "Saving Reddit videos and images"
            setShowBadge(false)
        }
        manager.createNotificationChannel(channel)
    }

    private fun buildProgressNotification(percent: Int, text: String): Notification {
        val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Notification.Builder(this, CHANNEL_ID)
        } else {
            @Suppress("DEPRECATION")
            Notification.Builder(this)
        }
        return builder
            .setSmallIcon(android.R.drawable.stat_sys_download)
            .setContentTitle("Saving Reddit video")
            .setContentText(text)
            .setProgress(100, percent.coerceIn(0, 100), false)
            .setOngoing(true)
            .setContentIntent(mainActivityIntent())
            .build()
    }

    private fun updateProgress(percent: Int, text: String) {
        if (lastStatus.running) {
            publishStatus(
                lastStatus.copy(percent = percent.coerceIn(0, 100), detail = text),
            )
        }
        val manager = getSystemService(NotificationManager::class.java) ?: return
        manager.notify(NOTIFICATION_ID, buildProgressNotification(percent, text))
    }

    private fun notifyFinished(
        title: String,
        text: String,
        playUri: Uri?,
        savedName: String? = null,
    ) {
        publishStatus(
            DownloadStatus(
                running = false,
                percent = 100,
                detail = title,
                savedName = savedName ?: text,
                finishedAt = System.currentTimeMillis(),
            ),
        )
        val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Notification.Builder(this, CHANNEL_ID)
        } else {
            @Suppress("DEPRECATION")
            Notification.Builder(this)
        }
        builder
            .setSmallIcon(android.R.drawable.stat_sys_download_done)
            .setContentTitle(title)
            .setContentText(text)
            .setAutoCancel(true)
            .setOngoing(false)
        val intent = if (playUri != null) {
            Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(playUri, "video/mp4")
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
            }
        } else {
            Intent(this, io.github.thomastzh.butter.MainActivity::class.java)
        }
        val pending = PendingIntent.getActivity(
            this,
            NOTIFICATION_ID,
            intent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        builder.setContentIntent(pending)
        val manager = getSystemService(NotificationManager::class.java) ?: return
        manager.notify(NOTIFICATION_ID, builder.build())
    }

    private fun notifyFailure(text: String, error: Throwable?) {
        Log.e(TAG, "media.download.notifyFailure text=$text error=$error")
        publishStatus(
            DownloadStatus(
                running = false,
                detail = text,
                error = text,
                finishedAt = System.currentTimeMillis(),
            ),
        )
        val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Notification.Builder(this, CHANNEL_ID)
        } else {
            @Suppress("DEPRECATION")
            Notification.Builder(this)
        }
        builder
            .setSmallIcon(android.R.drawable.stat_notify_error)
            .setContentTitle("Could not save video")
            .setContentText(text)
            .setAutoCancel(true)
            .setContentIntent(mainActivityIntent())
        val manager = getSystemService(NotificationManager::class.java) ?: return
        manager.notify(NOTIFICATION_ID, builder.build())
    }

    private fun mainActivityIntent(): PendingIntent = PendingIntent.getActivity(
        this,
        NOTIFICATION_ID,
        Intent(this, io.github.thomastzh.butter.MainActivity::class.java),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )

    private fun startForegroundCompat(notification: Notification) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(
                NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC,
            )
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    private fun stopForegroundCompat() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            stopForeground(STOP_FOREGROUND_REMOVE)
        } else {
            @Suppress("DEPRECATION")
            stopForeground(true)
        }
    }

    companion object {
        const val TAG = "ButterConsole"
        const val ACTION_START = "io.github.thomastzh.butter.media.action.START_DOWNLOAD"
        const val EXTRA_PAGE_URL = "pageUrl"
        const val EXTRA_TITLE = "title"
        const val EXTRA_VIDEO_URL = "videoUrl"
        const val EXTRA_AUDIO_URL = "audioUrl"

        /** v0.2g: exact media the player is showing (comment video). */
        const val EXTRA_SOURCE_URL = "sourceUrl"

        private val REDDIT_MEDIA_ID = Regex("""https://v\.redd\.it/([A-Za-z0-9]+)(?:/|$)""")

        @Volatile
        private var lastStatus = DownloadStatus()

        /** Latest download lifecycle, polled by the in-player download UI. */
        fun currentStatus(): DownloadStatus = lastStatus

        private fun publishStatus(status: DownloadStatus) {
            lastStatus = status
        }

        private const val CHANNEL_ID = "butter-media"
        private const val NOTIFICATION_ID = 4711
        private const val USER_AGENT =
            "Mozilla/5.0 (Android 15; Mobile; rv:153.0) Gecko/153.0 Butter/0.1"

        /** The post HTML is sometimes served as a JS shell without the player tag. */
        private const val HTML_FETCH_ATTEMPTS = 3
        private const val HTML_RETRY_DELAY_MS = 400L

        /**
         * Entry point used by the context menu, the skin's native message and the
         * player. [sourceUrl] (v0.2g) names the exact stream the player shows;
         * when set the service resolves that media and never the post URL.
         */
        fun start(
            context: Context,
            pageUrl: String,
            title: String?,
            videoUrl: String?,
            audioUrl: String?,
            sourceUrl: String? = null,
        ) {
            val intent = Intent(context, VideoDownloadService::class.java).apply {
                action = ACTION_START
                putExtra(EXTRA_PAGE_URL, pageUrl)
                putExtra(EXTRA_TITLE, title)
                putExtra(EXTRA_VIDEO_URL, videoUrl)
                putExtra(EXTRA_AUDIO_URL, audioUrl)
                putExtra(EXTRA_SOURCE_URL, sourceUrl)
            }
            Log.i(
                TAG,
                "media.download.requested page=$pageUrl title=$title video=$videoUrl " +
                    "audio=$audioUrl source=$sourceUrl",
            )
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent)
            } else {
                context.startService(intent)
            }
        }
    }
}
