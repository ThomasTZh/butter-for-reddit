package io.github.thomastzh.butter.media

import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.util.Log
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import org.mozilla.geckoview.GeckoRuntime
import org.mozilla.geckoview.GeckoSession
import org.mozilla.geckoview.StorageController

/**
 * v0.3i recovery for the "cannot sign in after logout" incident
 * (docs/evidence/v03/login-failure/FINDINGS.md).
 *
 * Debug-only, invoked from [io.github.thomastzh.butter.MainActivity]'s gated debug
 * extras; nothing here runs from a normal launch except [applyPendingBackendReset],
 * which does nothing unless a reset was requested through this debug path.
 *
 * Two scopes, deliberately separate:
 *
 * - **Reddit origin data** ([clearRedditData]): cookies and DOM storage/IndexedDB
 *   for `reddit.com` and its subdomains only, through GeckoView's
 *   [StorageController.clearDataFromBaseDomain]. No other site, no app data, no
 *   settings, no history.
 * - **Profile storage backend** ([requestBackendReset] + [applyPendingBackendReset]):
 *   only when [isStorageBackendHealthy] reports the QuotaManager layout a
 *   different GeckoView version left behind. GeckoView 161 writes
 *   `storage.sqlite` schema 131076; GeckoView 153 initialises 131075. A profile
 *   with the newer file makes QuotaManager fail with `NS_ERROR_FAILURE`, so every
 *   content origin's localStorage/IndexedDB is dead (cookies keep working) and
 *   Reddit's client-side login cannot complete. Moving `storage/` and
 *   `storage.sqlite` aside lets the current engine recreate them; cookies,
 *   history, settings and the login state are untouched. The move cannot happen
 *   while Gecko holds the profile, so the action records a marker and the move
 *   runs at the next launch before the runtime is created.
 */
object RedditDataReset {

    private const val TAG = "ButterConsole"

    /** `PRAGMA user_version` of `storage.sqlite` that GeckoView 153 writes. */
    const val HEALTHY_STORAGE_SCHEMA = 131_075

    /** Schema GeckoView 161 wrote into this profile before the engine was reverted. */
    const val GV161_STORAGE_SCHEMA = 131_076

    const val REDDIT_BASE_DOMAIN = "reddit.com"

    private const val MARKER_NAME = "storage-backend-reset.pending"

    /** The Gecko profile directory: `<files>/mozilla/<name>.default`. */
    fun profileDir(context: Context): File? {
        val root = File(context.filesDir, "mozilla")
        val candidates = root.listFiles { file -> file.isDirectory && file.name.endsWith(".default") }
            ?: return null
        return candidates
            .filter { File(it, "prefs.js").isFile }
            .maxByOrNull { File(it, "prefs.js").lastModified() }
            ?: candidates.maxByOrNull { it.lastModified() }
    }

    /**
     * `PRAGMA user_version` of the profile's `storage.sqlite`:
     * [HEALTHY_STORAGE_SCHEMA] for a healthy current-engine profile,
     * [GV161_STORAGE_SCHEMA] for the leftover layout, [NO_STORAGE_DB] when there is
     * no file yet (Gecko will create it) and [UNREADABLE] when it cannot be read
     * now (locked); only a readable, wrong version counts as unhealthy.
     */
    fun storageSchemaVersion(context: Context): Int {
        val profile = profileDir(context) ?: return UNREADABLE
        val file = File(profile, "storage.sqlite")
        if (!file.isFile) return NO_STORAGE_DB
        return try {
            SQLiteDatabase.openDatabase(file.path, null, SQLiteDatabase.OPEN_READONLY).use { db ->
                db.version
            }
        } catch (error: Exception) {
            Log.w(TAG, "reddit.reset.schema.error ${error.javaClass.simpleName}: ${error.message}")
            UNREADABLE
        }
    }

    fun isStorageBackendHealthy(context: Context): Boolean {
        val version = storageSchemaVersion(context)
        return version == HEALTHY_STORAGE_SCHEMA || version == NO_STORAGE_DB || version == UNREADABLE
    }

    private fun describeHealth(version: Int): String = when (version) {
        HEALTHY_STORAGE_SCHEMA -> "healthy(153)"
        GV161_STORAGE_SCHEMA -> "stale(161)"
        NO_STORAGE_DB -> "missing"
        UNREADABLE -> "unreadable"
        else -> "unknown($version)"
    }

    fun resetMarker(context: Context): File = File(context.filesDir, MARKER_NAME)

    /** Records that the storage backend must be reset on the next launch. */
    fun requestBackendReset(context: Context, reason: String) {
        val marker = resetMarker(context)
        marker.writeText("$reason\n${System.currentTimeMillis()}\n")
        Log.w(TAG, "reddit.reset.pending reason=$reason marker=${marker.name}")
    }

    /**
     * Runs before the Gecko runtime is created: if a reset was requested, moves
     * `storage/` and `storage.sqlite` into a dated backup directory next to the
     * profile and lets the engine recreate them.
     */
    fun applyPendingBackendReset(context: Context) {
        val marker = resetMarker(context)
        if (!marker.isFile) {
            return
        }
        val profile = profileDir(context)
        if (profile == null) {
            Log.w(TAG, "reddit.reset.backend.skip reason=no-profile")
            marker.delete()
            return
        }
        val stamp = SimpleDateFormat("yyyyMMdd'T'HHmmss'Z'", Locale.US).format(Date())
        val backup = File(profile.parentFile, "storage-backup-$stamp")
        if (!backup.exists() && !backup.mkdirs()) {
            Log.w(TAG, "reddit.reset.backend.error reason=no-backup-dir path=${backup.absolutePath}")
            return
        }
        val moved = mutableListOf<String>()
        val failed = mutableListOf<String>()
        for (name in listOf("storage", "storage.sqlite")) {
            val source = File(profile, name)
            if (!source.exists()) {
                continue
            }
            val target = File(backup, name)
            if (target.exists()) {
                failed.add(name)
                continue
            }
            if (source.renameTo(target)) {
                moved.add(name)
            } else {
                failed.add(name)
            }
        }
        marker.delete()
        Log.i(
            TAG,
            "reddit.reset.backend backup=${backup.name} moved=${moved.joinToString(",").ifEmpty { "-" }} " +
                "failed=${failed.joinToString(",").ifEmpty { "-" }} profile=${profile.name}",
        )
    }

    /**
     * The debug action. `mode` is `status` (log the backend state only) or any
     * other non-blank value (`all`, `cookies`, ...) to clear the Reddit origin's
     * cookies and DOM storage first; the backend reset is requested afterwards
     * only when the schema probe says the storage layout is stale.
     */
    fun runAction(
        context: Context,
        session: GeckoSession?,
        runtime: GeckoRuntime?,
        mode: String,
    ) {
        val profile = profileDir(context)
        val version = storageSchemaVersion(context)
        Log.i(
            TAG,
            "reddit.reset.action mode=$mode profile=${profile?.name ?: "-"} " +
                "schema=${describeHealth(version)} healthy=${isStorageBackendHealthy(context)}",
        )
        if (mode == "status") {
            return
        }
        if (runtime == null || session == null) {
            Log.w(TAG, "reddit.reset.action.skip reason=no-runtime")
            return
        }
        val flags = StorageController.ClearFlags.COOKIES or StorageController.ClearFlags.DOM_STORAGES
        runtime.storageController
            .clearDataFromBaseDomain(REDDIT_BASE_DOMAIN, flags)
            .accept(
                {
                    Log.i(
                        TAG,
                        "reddit.reset.clear.ok domain=$REDDIT_BASE_DOMAIN cookies=1 domStorage=1 " +
                            "scope=reddit-only",
                    )
                    afterRedditClear(context)
                },
                { error ->
                    val reason = error?.let { "${it.javaClass.simpleName}: ${it.message}" } ?: "unknown"
                    Log.w(
                        TAG,
                        "reddit.reset.clear.error domain=$REDDIT_BASE_DOMAIN $reason",
                    )
                    afterRedditClear(context)
                },
            )
    }

    private fun afterRedditClear(context: Context) {
        val version = storageSchemaVersion(context)
        if (isStorageBackendHealthy(context)) {
            Log.i(TAG, "reddit.reset.backend.ok schema=${describeHealth(version)}")
            return
        }
        requestBackendReset(context, "schema=${describeHealth(version)}")
        Log.i(TAG, "reddit.reset.backend.deferred reason=restart-applies")
    }

    /** Marker for "no storage.sqlite yet": the engine will create it. */
    const val NO_STORAGE_DB = -1

    /** Marker for "could not read the schema now" (locked); treated as healthy. */
    const val UNREADABLE = -2
}
