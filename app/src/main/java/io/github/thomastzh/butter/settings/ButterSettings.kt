package io.github.thomastzh.butter.settings

/**
 * The sound switch and the v0.2 text-size level, with their quiet defaults.
 *
 * v0.2.1 drops Butter's own NSFW blur: autoplay, NSFW blur and show/hide NSFW
 * are all Reddit account preferences, delegated to
 * reddit.com/settings/preferences (PLAN.md decision 11, PLAN-V0.2.1.md finding
 * 4). The old `nsfw_blur` key is deliberately not read any more - an upgraded
 * store keeps the stale value and it has no effect ([legacy keys] below).
 * v0.2e adds [ButterFontSize]: four preset text levels because presets are
 * predictable, testable and cannot drift (PLAN-V0.2.md decision 2).
 *
 * This file is deliberately free of Android imports: the mapping from stored
 * preference keys to behaviour is the part that must stay testable on a plain
 * JVM (see ButterSettingsTest), and the content script mirrors the same level
 * ids and scale factors in `skin/content_skin.js`. Storage is
 * SharedPreferences ([ButterPrefs]); the team lead chose that over DataStore
 * for two booleans, recorded in docs/DEV.md.
 */
data class ButterSettings(
    /** Let video/audio through. Quiet default: off (media starts muted). */
    val playSound: Boolean = DEFAULT_PLAY_SOUND,
    /** Reddit text scale. Default level = Reddit's own size, unchanged. */
    val fontSize: ButterFontSize = DEFAULT_FONT_SIZE,
) {

    /**
     * Preference-key view, the single shape written to SharedPreferences.
     * Booleans stay booleans and the text level is stored by its stable id
     * string, so an existing v0.1 store (two booleans, no `font_size` key)
     * reads as [ButterFontSize.DEFAULT] without a migration step.
     */
    fun toPreferenceMap(): Map<String, Any> = mapOf(
        ButterSettingsKeys.PLAY_SOUND to playSound,
        ButterSettingsKeys.FONT_SIZE to fontSize.id,
    )

    /**
     * Payload pushed to the content script over the native port. Field names
     * match `state.settings` in `skin/content_skin.js`; keep both sides in sync.
     * The level id is for logging and the `data-butter-font-scale` attribute,
     * the numeric factor is what the CSS variable is set to, so this file stays
     * the single source of truth for the four scales.
     */
    fun toContentPayload(): Map<String, Any> = mapOf(
        "playSound" to playSound,
        "fontSize" to fontSize.id,
        "fontScale" to fontSize.scale,
    )

    /**
     * What the content script must do to feed media for this snapshot. Exposed
     * as a small value object so the mapping can be asserted in a unit test
     * without a browser.
     */
    fun mediaPolicy(): MediaPolicy = MediaPolicy(
        muteMedia = !playSound,
    )

    companion object {
        const val DEFAULT_PLAY_SOUND = false
        val DEFAULT_FONT_SIZE = ButterFontSize.DEFAULT

        val DEFAULT = ButterSettings()

        /**
         * Reads the known keys through [read], which returns the raw stored
         * value or null when unset. Type checks happen here, not in the store:
         * a foreign or corrupt value under a known key (an old build, a manual
         * edit, a future type) falls back to the default instead of throwing
         * the `ClassCastException` that `getBoolean` would.
         */
        fun fromPreferenceValues(read: (String) -> Any?): ButterSettings {
            fun boolean(key: String, default: Boolean): Boolean = read(key) as? Boolean ?: default
            return ButterSettings(
                playSound = boolean(ButterSettingsKeys.PLAY_SOUND, DEFAULT_PLAY_SOUND),
                fontSize = ButterFontSize.fromStored(read(ButterSettingsKeys.FONT_SIZE)),
            )
        }
    }
}

/**
 * Four text sizes, the user's "font size change function" (PLAN-V0.2.md).
 *
 * [id] is the on-disk and on-the-wire name; never rename a shipped id, it is
 * the stored schema. [scale] multiplies Reddit's own text sizes in
 * `skin/cleanup.css`; 1.0 therefore renders exactly like v0.1.
 */
enum class ButterFontSize(val id: String, val scale: Float) {
    SMALL("small", 0.9f),
    DEFAULT("default", 1.0f),
    LARGE("large", 1.15f),
    EXTRA_LARGE("extra_large", 1.3f),
    ;

    /** Label shown in the settings screen. */
    val label: String
        get() = when (this) {
            SMALL -> "Small"
            DEFAULT -> "Default"
            LARGE -> "Large"
            EXTRA_LARGE -> "Extra large"
        }

    companion object {
        /** The level used when nothing is stored or the stored value is unknown. */
        val DEFAULT_LEVEL: ButterFontSize = DEFAULT

        /**
         * Parses a stored value. Missing, unknown or non-string values migrate
         * to [DEFAULT]: a v0.1 store has no `font_size` key at all, and a
         * renamed or corrupt id must never crash the settings screen.
         */
        fun fromStored(value: Any?): ButterFontSize {
            for (level in values()) {
                if (level.id == value) {
                    return level
                }
            }
            return DEFAULT
        }

        /** All four levels, smallest first: the settings screen order. */
        val ORDERED: List<ButterFontSize> = listOf(SMALL, DEFAULT, LARGE, EXTRA_LARGE)
    }
}

/**
 * Preference key names. Stable: they are the on-disk schema.
 *
 * `nsfw_blur` was removed in v0.2.1 (Reddit owns NSFW blur). The name stays
 * documented here, and only here, because upgraded stores still contain it:
 * [ButterSettings.fromPreferenceValues] reads known keys only, so the stale
 * value is ignored, and [ButterPrefs.write] rejects it, so nothing can
 * reintroduce it. No migration write is needed or performed.
 */
object ButterSettingsKeys {
    const val PLAY_SOUND = "play_sound"
    const val FONT_SIZE = "font_size"

    /** Removed in v0.2.1; an old store may still contain it. Never read. */
    const val LEGACY_NSFW_BLUR = "nsfw_blur"

    /** Keys stored as booleans; [ButterPrefs.write] accepts only these. */
    val BOOLEAN_KEYS = listOf(PLAY_SOUND)

    val ALL = listOf(PLAY_SOUND, FONT_SIZE)
}

/** Derived feed-media policy handed to the content script. */
data class MediaPolicy(
    /** Sound off: no video may be audible; an autoplay stays muted either way. */
    val muteMedia: Boolean,
)

/** Where the "Reddit preferences" row sends the page (in-app). */
object RedditLinks {
    const val PREFERENCES = "https://www.reddit.com/settings/preferences"
}
