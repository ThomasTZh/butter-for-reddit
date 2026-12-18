package io.github.thomastzh.butter.settings

import android.content.Context
import android.util.Log
import io.github.thomastzh.butter.skin.SkinBridge

/**
 * Single place where a stored preference becomes behaviour.
 *
 * Every change does three things: update the in-memory snapshot, apply it to
 * the content script through [SkinBridge] (sound and text size change without
 * a page reload), and log the result. The content script also asks for this
 * snapshot when it boots, so a cold start is correct even if no settings screen
 * was opened. NSFW blur is Reddit's own preference (v0.2.1) and has no entry
 * here.
 */
object SettingsApplier {

    private const val TAG = "ButterConsole"

    @Volatile
    private var appContext: Context? = null

    @Volatile
    var current: ButterSettings = ButterSettings.DEFAULT
        private set

    /** Loads the stored snapshot once per process. Safe to call repeatedly. */
    fun start(context: Context) {
        val application = context.applicationContext
        synchronized(this) {
            if (appContext != null) {
                return
            }
            appContext = application
        }
        val stored = ButterPrefs.read(application)
        current = stored
        Log.i(TAG, "settings.load ${describe(stored)}")
    }

    /** Reads the store again (e.g. on settings-screen resume). */
    fun refresh(context: Context) {
        val application = context.applicationContext
        val stored = ButterPrefs.read(application)
        current = stored
        SkinBridge.applySettings(stored)
        Log.i(TAG, "settings.refresh ${describe(stored)}")
    }

    /**
     * Writes one boolean key and applies it live. Returns the new snapshot.
     * The caller (SettingsActivity) owns the key; [ButterPrefs] rejects unknown
     * keys so a typo cannot create a third preference.
     */
    fun update(context: Context, key: String, value: Boolean): ButterSettings {
        val stored = ButterPrefs.write(context, key, value)
        current = stored
        SkinBridge.applySettings(stored)
        Log.i(TAG, "settings.update key=$key value=$value -> ${describe(stored)}")
        return stored
    }

    /**
     * Writes the text level and applies it live. The content script picks the
     * new value up on its next `get_settings` poll, so text resizes without a
     * reload (the relay is the only channel in GeckoView 153, see
     * docs/SKIN-RULES.md).
     */
    fun updateFontSize(context: Context, size: ButterFontSize): ButterSettings {
        val stored = ButterPrefs.writeFontSize(context, size)
        current = stored
        SkinBridge.applySettings(stored)
        Log.i(
            TAG,
            "settings.update key=${ButterSettingsKeys.FONT_SIZE} value=${size.id} " +
                "-> ${describe(stored)}",
        )
        return stored
    }

    /** True when the switch is currently "on" in the stored snapshot. */
    fun value(key: String): Boolean = when (key) {
        ButterSettingsKeys.PLAY_SOUND -> current.playSound
        else -> false
    }

    /** The selected text level. */
    fun fontSize(): ButterFontSize = current.fontSize

    /** Payload for the content script; see [ButterSettings.toContentPayload]. */
    fun contentPayload(): Map<String, Any> = current.toContentPayload()

    private fun describe(settings: ButterSettings): String =
        "sound=${settings.playSound} font=${settings.fontSize.id}"
}
