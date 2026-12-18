package io.github.thomastzh.butter.settings

import android.content.Context
import android.content.SharedPreferences

/**
 * The on-disk store for the Butter settings.
 *
 * Deliberate deviation from the M3c task text: the task said "DataStore", the
 * team lead chose SharedPreferences for two booleans (no new dependency, no
 * extra build surface). Recorded in docs/DEV.md. The preference keys are the
 * same strings a DataStore migration would use, so swapping the backend later
 * is a one-file change: [ButterSettings.fromPreferenceValues] is the only
 * reader and [ButterPrefs] is the only writer.
 *
 * v0.2e adds the `font_size` string. Reads go through `getAll()` and the
 * type checks live in [ButterSettings.fromPreferenceValues], so an existing
 * v0.1 store (two booleans, no `font_size`) migrates with no write and no
 * crash, and an unexpected type under a known key also falls back to its
 * default rather than throwing `ClassCastException` out of `getBoolean`.
 *
 * v0.2.1 removes the NSFW blur switch. A store upgraded from v0.2 therefore
 * still contains `nsfw_blur`; it is never read (the reader asks only for the
 * known keys) and never written, so it is inert. No migration write is done:
 * rewriting user storage on upgrade buys nothing and cannot fail if it is not
 * attempted.
 */
object ButterPrefs {

    private const val FILE = "butter_settings"

    /** Reads the current snapshot; unset keys fall back to the quiet defaults. */
    fun read(context: Context): ButterSettings {
        val values = store(context).all
        return ButterSettings.fromPreferenceValues { key -> values[key] }
    }

    /**
     * Writes one boolean preference and returns the resulting snapshot. Only
     * the known boolean keys are accepted so a typo cannot silently create a
     * setting; the text level has its own typed writer below.
     */
    fun write(context: Context, key: String, value: Boolean): ButterSettings {
        require(key in ButterSettingsKeys.BOOLEAN_KEYS) { "unknown boolean setting key: $key" }
        store(context).edit().putBoolean(key, value).apply()
        return read(context)
    }

    /**
     * Writes the text level by its stable id and returns the new snapshot.
     * Storing the id (not the float) keeps the on-disk schema readable and
     * lets a level be renamed in the UI without touching the store.
     */
    fun writeFontSize(context: Context, size: ButterFontSize): ButterSettings {
        store(context).edit().putString(ButterSettingsKeys.FONT_SIZE, size.id).apply()
        return read(context)
    }

    private fun store(context: Context): SharedPreferences =
        context.getSharedPreferences(FILE, Context.MODE_PRIVATE)
}
