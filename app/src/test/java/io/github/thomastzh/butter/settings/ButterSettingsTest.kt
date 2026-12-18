package io.github.thomastzh.butter.settings

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Preference-to-runtime mapping for the sound switch and the v0.2e text levels
 * (acceptance: "unit test for preference-to-runtime mapping"). Pure JVM: no
 * Android, no SharedPreferences, no GeckoView. The content-script payload field
 * names, the four scale factors and the Reddit preferences URL are asserted
 * here because both sides are edited together.
 *
 * v0.2.1d: NSFW blur is Reddit's own account preference, so the Butter model,
 * the content payload and the writable key set no longer contain it. A store
 * upgraded from v0.2 still holds `nsfw_blur`; the reader must ignore it (no
 * crash, no effect) rather than migrate it.
 */
class ButterSettingsTest {

    @Test
    fun defaultsAreQuiet() {
        val defaults = ButterSettings.DEFAULT
        assertFalse("sound must default off", defaults.playSound)
        assertEquals(
            "text size must default to the unchanged size",
            ButterFontSize.DEFAULT,
            defaults.fontSize,
        )
    }

    @Test
    fun unsetPreferencesUseDefaults() {
        val readNothing = ButterSettings.fromPreferenceValues { null }
        assertEquals(ButterSettings.DEFAULT, readNothing)
    }

    @Test
    fun storedValuesWinOverDefaults() {
        val stored = mapOf<String, Any>(
            ButterSettingsKeys.PLAY_SOUND to true,
            ButterSettingsKeys.FONT_SIZE to "large",
        )
        val settings = ButterSettings.fromPreferenceValues { stored[it] }
        assertTrue(settings.playSound)
        assertEquals(ButterFontSize.LARGE, settings.fontSize)
    }

    @Test
    fun partialPreferencesKeepOtherDefaults() {
        val settings = ButterSettings.fromPreferenceValues { key ->
            if (key == ButterSettingsKeys.PLAY_SOUND) true else null
        }
        assertTrue(settings.playSound)
        assertEquals(ButterFontSize.DEFAULT, settings.fontSize)
    }

    @Test
    fun preferenceMapRoundTrips() {
        val custom = ButterSettings(
            playSound = true,
            fontSize = ButterFontSize.EXTRA_LARGE,
        )
        val map = custom.toPreferenceMap()
        assertEquals(
            setOf(ButterSettingsKeys.PLAY_SOUND, ButterSettingsKeys.FONT_SIZE),
            map.keys,
        )
        // Booleans stay booleans; the level is stored by its stable id string.
        assertEquals(true, map[ButterSettingsKeys.PLAY_SOUND])
        assertEquals("extra_large", map[ButterSettingsKeys.FONT_SIZE])
        assertEquals(custom, ButterSettings.fromPreferenceValues { map[it] })
    }

    @Test
    fun v01StoreWithoutFontKeyMigratesToTheDefaultLevel() {
        // Exactly what a v0.1 SharedPreferences file contains: two booleans
        // (the removed NSFW blur included), no font_size key. Reading it must
        // not write or fail, and the removed key must not resurface.
        val v01 = mapOf<String, Any>(
            ButterSettingsKeys.PLAY_SOUND to false,
            ButterSettingsKeys.LEGACY_NSFW_BLUR to true,
        )
        val migrated = ButterSettings.fromPreferenceValues { v01[it] }
        assertEquals(ButterFontSize.DEFAULT, migrated.fontSize)
        assertEquals(ButterSettings.DEFAULT, migrated)
        assertFalse(
            "the removed NSFW blur key must never be written back",
            migrated.toPreferenceMap().containsKey(ButterSettingsKeys.LEGACY_NSFW_BLUR),
        )
        assertFalse(
            "the removed NSFW blur key must not be in the content payload",
            migrated.toContentPayload().containsKey("nsfwBlur"),
        )
    }

    @Test
    fun theRemovedNsfwBlurKeyHasNoEffectInEitherState() {
        // An upgraded store can hold either value; both are inert.
        for (legacyValue in listOf(true, false)) {
            val store = mapOf<String, Any>(
                ButterSettingsKeys.PLAY_SOUND to true,
                ButterSettingsKeys.LEGACY_NSFW_BLUR to legacyValue,
                ButterSettingsKeys.FONT_SIZE to "small",
            )
            val settings = ButterSettings.fromPreferenceValues { store[it] }
            assertEquals("sound still reads", true, settings.playSound)
            assertEquals("text still reads", ButterFontSize.SMALL, settings.fontSize)
            assertEquals(
                "legacy key $legacyValue may not change the model",
                ButterSettings(playSound = true, fontSize = ButterFontSize.SMALL),
                settings,
            )
        }
    }

    @Test
    fun corruptStoredFontSizeFallsBackToTheDefaultLevel() {
        val cases = listOf<Any?>(null, "", "huge", 115, 1.15f, true)
        for (value in cases) {
            assertEquals(
                "stored value $value must fall back to default",
                ButterFontSize.DEFAULT,
                ButterFontSize.fromStored(value),
            )
        }
    }

    @Test
    fun corruptStoredBooleanFallsBackToItsDefault() {
        // A string under a boolean key used to throw ClassCastException from
        // SharedPreferences.getBoolean; the reader type-checks instead.
        val stored = mapOf<String, Any>(
            ButterSettingsKeys.PLAY_SOUND to "yes",
        )
        val settings = ButterSettings.fromPreferenceValues { stored[it] }
        assertEquals(ButterSettings.DEFAULT, settings)
    }

    @Test
    fun theFourTextLevelsHaveTheAgreedIdsAndScales() {
        assertEquals(
            listOf("small", "default", "large", "extra_large"),
            ButterFontSize.ORDERED.map { it.id },
        )
        assertEquals(0.9f, ButterFontSize.SMALL.scale, 0.0001f)
        assertEquals(1.0f, ButterFontSize.DEFAULT.scale, 0.0001f)
        assertEquals(1.15f, ButterFontSize.LARGE.scale, 0.0001f)
        assertEquals(1.3f, ButterFontSize.EXTRA_LARGE.scale, 0.0001f)
        assertEquals(ButterFontSize.DEFAULT, ButterFontSize.DEFAULT_LEVEL)
    }

    @Test
    fun everyStoredLevelIdParsesBackToItsLevel() {
        for (level in ButterFontSize.ORDERED) {
            assertEquals(level, ButterFontSize.fromStored(level.id))
        }
    }

    @Test
    fun keysAreTheExpectedOnDiskSchema() {
        assertEquals(
            "only the sound switch and the text level are Butter preferences",
            listOf("play_sound", "font_size"),
            ButterSettingsKeys.ALL,
        )
        assertEquals(
            "only the sound switch may be written as a boolean",
            listOf("play_sound"),
            ButterSettingsKeys.BOOLEAN_KEYS,
        )
        assertEquals(2, ButterSettingsKeys.ALL.toSet().size)
        assertEquals("nsfw_blur", ButterSettingsKeys.LEGACY_NSFW_BLUR)
        assertFalse(
            "the removed key is not writable",
            ButterSettingsKeys.LEGACY_NSFW_BLUR in ButterSettingsKeys.BOOLEAN_KEYS,
        )
        assertFalse(
            "the removed key is not part of the current schema",
            ButterSettingsKeys.LEGACY_NSFW_BLUR in ButterSettingsKeys.ALL,
        )
    }

    @Test
    fun quietPolicyMutesMedia() {
        val policy = ButterSettings.DEFAULT.mediaPolicy()
        assertTrue("sound off must mute media", policy.muteMedia)
    }

    @Test
    fun theSoundSwitchMapsToThePolicyBit() {
        assertEquals(
            ButterSettings.DEFAULT.copy(playSound = true).mediaPolicy(),
            ButterSettings.DEFAULT.mediaPolicy().copy(muteMedia = false),
        )
    }

    @Test
    fun theTextLevelDoesNotChangeTheMediaPolicy() {
        // The scale is a text only setting: it must never mute media.
        assertEquals(
            ButterSettings.DEFAULT.mediaPolicy(),
            ButterSettings.DEFAULT.copy(fontSize = ButterFontSize.EXTRA_LARGE).mediaPolicy(),
        )
    }

    @Test
    fun contentPayloadUsesTheContentScriptFieldNames() {
        val payload = ButterSettings.DEFAULT.toContentPayload()
        assertEquals(
            setOf("playSound", "fontSize", "fontScale"),
            payload.keys,
        )
        assertEquals(false, payload.getValue("playSound"))
        assertEquals("default", payload.getValue("fontSize"))
        assertEquals(1.0f, payload.getValue("fontScale"))
        assertNull(
            "v0.2.1d removed the NSFW blur field from the payload",
            payload["nsfwBlur"],
        )
    }

    @Test
    fun contentPayloadCarriesTheSelectedLevelAndItsScale() {
        for (level in ButterFontSize.ORDERED) {
            val payload = ButterSettings.DEFAULT.copy(fontSize = level).toContentPayload()
            assertEquals(level.id, payload.getValue("fontSize"))
            assertEquals(level.scale, payload.getValue("fontScale"))
        }
        assertNull("no stray scale key", ButterSettings.DEFAULT.toContentPayload()["other"])
    }

    @Test
    fun levelsHaveReadableLabels() {
        assertEquals(
            listOf("Small", "Default", "Large", "Extra large"),
            ButterFontSize.ORDERED.map { it.label },
        )
    }

    @Test
    fun redditPreferencesLinkIsTheInAppPreferencesPage() {
        assertEquals(
            "https://www.reddit.com/settings/preferences",
            RedditLinks.PREFERENCES,
        )
        assertTrue(
            "the preferences page must stay on reddit.com so it opens in-app",
            RedditLinks.PREFERENCES.startsWith("https://www.reddit.com/"),
        )
    }
}
