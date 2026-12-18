package io.github.thomastzh.butter.media

import android.content.ContentValues
import android.content.Context
import android.media.MediaScannerConnection
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.util.Log
import java.io.File
import java.io.FileOutputStream
import java.io.InputStream

/**
 * Writes saved media into the phone's shared collections so it shows up in the
 * gallery / player apps:
 *
 * - images  -> Pictures/Butter
 * - videos  -> Movies/Butter
 * - audio   -> Music/Butter (only used by the split-file fallback)
 *
 * On API 29+ everything goes through MediaStore with RELATIVE_PATH and
 * IS_PENDING. On API 26-28 the file is written to the public directory and
 * registered with MediaStore/MediaScanner instead.
 */
object MediaStoreSaver {

    private const val TAG = "ButterConsole"
    private const val SUBDIR = "Butter"

    fun saveImage(
        context: Context,
        displayName: String,
        mimeType: String,
        input: InputStream,
    ): Uri? = insertStream(
        context = context,
        collection = MediaStore.Images.Media.EXTERNAL_CONTENT_URI,
        displayName = displayName,
        mimeType = mimeType,
        relativeDir = Environment.DIRECTORY_PICTURES,
        legacyDir = Environment.DIRECTORY_PICTURES,
        input = input,
    )

    fun saveVideoFile(context: Context, file: File, displayName: String): Uri? = insertFile(
        context = context,
        collection = MediaStore.Video.Media.EXTERNAL_CONTENT_URI,
        displayName = displayName,
        mimeType = "video/mp4",
        relativeDir = Environment.DIRECTORY_MOVIES,
        legacyDir = Environment.DIRECTORY_MOVIES,
        file = file,
    )

    fun saveAudioFile(context: Context, file: File, displayName: String): Uri? = insertFile(
        context = context,
        collection = MediaStore.Audio.Media.EXTERNAL_CONTENT_URI,
        displayName = displayName,
        mimeType = "audio/mp4",
        relativeDir = Environment.DIRECTORY_MUSIC,
        legacyDir = Environment.DIRECTORY_MUSIC,
        file = file,
    )

    private fun insertFile(
        context: Context,
        collection: Uri,
        displayName: String,
        mimeType: String,
        relativeDir: String,
        legacyDir: String,
        file: File,
    ): Uri? = file.inputStream().use { input ->
        insertStream(context, collection, displayName, mimeType, relativeDir, legacyDir, input)
    }

    private fun insertStream(
        context: Context,
        collection: Uri,
        displayName: String,
        mimeType: String,
        relativeDir: String,
        legacyDir: String,
        input: InputStream,
    ): Uri? {
        val resolver = context.contentResolver
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val values = ContentValues().apply {
                put(MediaStore.MediaColumns.DISPLAY_NAME, displayName)
                put(MediaStore.MediaColumns.MIME_TYPE, mimeType)
                put(MediaStore.MediaColumns.RELATIVE_PATH, "$relativeDir/$SUBDIR")
                put(MediaStore.MediaColumns.IS_PENDING, 1)
            }
            val uri = try {
                resolver.insert(collection, values)
            } catch (e: Exception) {
                Log.e(TAG, "media.store.insert.error ${e.javaClass.simpleName}: ${e.message}")
                null
            } ?: return null
            try {
                resolver.openOutputStream(uri)?.use { output -> input.copyTo(output) }
                    ?: throw IllegalStateException("no output stream for $uri")
                values.clear()
                values.put(MediaStore.MediaColumns.IS_PENDING, 0)
                resolver.update(uri, values, null, null)
                Log.i(TAG, "media.store.ok uri=$uri name=$displayName mime=$mimeType dir=$relativeDir/$SUBDIR")
                uri
            } catch (e: Exception) {
                Log.e(TAG, "media.store.write.error ${e.javaClass.simpleName}: ${e.message}")
                try {
                    resolver.delete(uri, null, null)
                } catch (ignored: Exception) {
                    // best effort
                }
                null
            }
        } else {
            insertLegacy(context, collection, displayName, mimeType, legacyDir, input)
        }
    }

    @Suppress("DEPRECATION")
    private fun insertLegacy(
        context: Context,
        collection: Uri,
        displayName: String,
        mimeType: String,
        legacyDir: String,
        input: InputStream,
    ): Uri? {
        val dir = File(Environment.getExternalStoragePublicDirectory(legacyDir), SUBDIR)
        if (!dir.exists() && !dir.mkdirs()) {
            Log.e(TAG, "media.store.legacy.mkdirFailed dir=$dir")
            return null
        }
        val file = File(dir, displayName)
        try {
            FileOutputStream(file).use { output -> input.copyTo(output) }
        } catch (e: Exception) {
            Log.e(TAG, "media.store.legacy.write.error ${e.javaClass.simpleName}: ${e.message}")
            return null
        }
        val values = ContentValues().apply {
            put(MediaStore.MediaColumns.DISPLAY_NAME, displayName)
            put(MediaStore.MediaColumns.MIME_TYPE, mimeType)
            put(MediaStore.MediaColumns.DATA, file.absolutePath)
        }
        val uri = try {
            context.contentResolver.insert(collection, values)
        } catch (e: Exception) {
            Log.e(TAG, "media.store.legacy.insert.error ${e.javaClass.simpleName}: ${e.message}")
            null
        }
        if (uri == null) {
            MediaScannerConnection.scanFile(context, arrayOf(file.absolutePath), arrayOf(mimeType), null)
        }
        Log.i(TAG, "media.store.legacy.ok file=${file.absolutePath} uri=$uri")
        return uri ?: Uri.fromFile(file)
    }
}
