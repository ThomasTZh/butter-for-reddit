package io.github.thomastzh.butter.media

import android.content.Context
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.util.Log
import androidx.media3.common.MediaItem
import androidx.media3.common.MimeTypes
import androidx.media3.transformer.Composition
import androidx.media3.transformer.EditedMediaItem
import androidx.media3.transformer.EditedMediaItemSequence
import androidx.media3.transformer.ExportException
import androidx.media3.transformer.ExportResult
import androidx.media3.transformer.ProgressHolder
import androidx.media3.transformer.Transformer
import java.io.File

/**
 * Muxes the separate v.redd.it DASH video and audio tracks into one MP4 with
 * Media3 Transformer.
 *
 * A [Composition] with one video-only sequence and one audio-only sequence is
 * the documented way to combine separate tracks. The first attempt keeps the
 * input codecs untouched (transmux/passthrough); if the engine cannot mux them
 * as-is, a second attempt transcodes to H.264/AAC. Any failure is reported to
 * the caller with the real [ExportException] so the service can fall back to
 * saving the tracks as separate files.
 */
object Muxer {

    private const val TAG = "ButterConsole"
    private const val PROGRESS_POLL_MS = 400L

    private val mainHandler = Handler(Looper.getMainLooper())

    /**
     * Runs [onDone] on the main thread with `null` on success or the failure
     * exception. Must be called from a thread with a Looper (the service posts
     * to the main thread, the callback runs there).
     */
    fun mux(
        context: Context,
        videoFile: File,
        audioFile: File,
        outputFile: File,
        onProgress: (Int) -> Unit,
        onDone: (Throwable?) -> Unit,
    ) {
        mainHandler.post {
            attempt(context, videoFile, audioFile, outputFile, transcode = false, onProgress, onDone)
        }
    }

    private fun attempt(
        context: Context,
        videoFile: File,
        audioFile: File,
        outputFile: File,
        transcode: Boolean,
        onProgress: (Int) -> Unit,
        onDone: (Throwable?) -> Unit,
    ) {
        if (outputFile.exists() && !outputFile.delete()) {
            Log.w(TAG, "media.mux.output.deleteFailed path=${outputFile.absolutePath}")
        }
        Log.i(
            TAG,
            "media.mux.start mode=${if (transcode) "transcode" else "passthrough"} " +
                "video=${videoFile.length()} audio=${audioFile.length()} out=${outputFile.absolutePath}",
        )

        val builder = Transformer.Builder(context).setLooper(Looper.getMainLooper())
        if (transcode) {
            builder.setVideoMimeType(MimeTypes.VIDEO_H264)
            builder.setAudioMimeType(MimeTypes.AUDIO_AAC)
        }
        var polling = true
        val progressHolder = ProgressHolder()
        lateinit var transformer: Transformer
        lateinit var poller: Runnable

        poller = object : Runnable {
            override fun run() {
                if (!polling) {
                    return
                }
                val state = transformer.getProgress(progressHolder)
                if (state == Transformer.PROGRESS_STATE_AVAILABLE) {
                    onProgress(progressHolder.progress)
                }
                mainHandler.postDelayed(this, PROGRESS_POLL_MS)
            }
        }

        transformer = builder.addListener(
            object : Transformer.Listener {
                override fun onCompleted(composition: Composition, exportResult: ExportResult) {
                    polling = false
                    Log.i(
                        TAG,
                        "media.mux.ok path=${outputFile.absolutePath} size=${outputFile.length()} " +
                            "conversion=${exportResult.videoConversionProcess}",
                    )
                    onProgress(100)
                    onDone(null)
                }

                override fun onError(
                    composition: Composition,
                    exportResult: ExportResult,
                    exportException: ExportException,
                ) {
                    polling = false
                    Log.e(
                        TAG,
                        "media.mux.error mode=${if (transcode) "transcode" else "passthrough"} " +
                            "code=${exportException.errorCode} " +
                            "name=${exportException.cause?.javaClass?.name} " +
                            "message=${exportException.message}",
                    )
                    if (!transcode) {
                        attempt(
                            context,
                            videoFile,
                            audioFile,
                            outputFile,
                            transcode = true,
                            onProgress,
                            onDone,
                        )
                    } else {
                        onDone(exportException)
                    }
                }
            },
        ).build()

        mainHandler.post(poller)
        try {
            transformer.start(buildComposition(videoFile, audioFile), outputFile.absolutePath)
        } catch (e: Exception) {
            polling = false
            Log.e(TAG, "media.mux.start.error ${e.javaClass.simpleName}: ${e.message}")
            onDone(e)
        }
    }

    private fun buildComposition(videoFile: File, audioFile: File): Composition {
        val videoItem = EditedMediaItem.Builder(MediaItem.fromUri(Uri.fromFile(videoFile)))
            .setRemoveAudio(true)
            .build()
        val audioItem = EditedMediaItem.Builder(MediaItem.fromUri(Uri.fromFile(audioFile)))
            .setRemoveVideo(true)
            .build()
        return Composition.Builder(
            EditedMediaItemSequence.withVideoFrom(listOf(videoItem)),
            EditedMediaItemSequence.withAudioFrom(listOf(audioItem)),
        ).build()
    }
}
