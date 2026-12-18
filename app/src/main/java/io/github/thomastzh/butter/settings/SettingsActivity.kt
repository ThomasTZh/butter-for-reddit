package io.github.thomastzh.butter.settings

import android.graphics.Color
import android.os.Bundle
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.LinearLayout
import android.widget.RadioButton
import android.widget.RadioGroup
import android.widget.ScrollView
import android.widget.Switch
import android.widget.TextView
import io.github.thomastzh.butter.skin.SkinBridge

/**
 * Butter's own settings screen (M3c; NSFW blur removed in v0.2.1d).
 *
 * One switch (sound) and four text-size levels. Autoplay, NSFW blur and
 * show/hide NSFW are delegated to Reddit's own account preferences, so the
 * screen carries one row that opens reddit.com/settings/preferences in-app.
 * The text size is a preset list rather than a free slider (PLAN-V0.2.md
 * decision 2) and each label is rendered at its own scale, so the choice is
 * visible before it is applied.
 *
 * Built in code with plain framework widgets: no AppCompat, no layout
 * resources, no theme dependency beyond the system DeviceDefault theme. The
 * screen is reachable from Reddit's user menu (skin injects the row) and from
 * the launcher long-press shortcut.
 */
class SettingsActivity : android.app.Activity() {

    private lateinit var switches: MutableMap<String, Switch>
    private lateinit var fontGroup: RadioGroup
    private lateinit var fontRadios: MutableMap<ButterFontSize, RadioButton>

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        SettingsApplier.start(applicationContext)
        switches = mutableMapOf()
        fontRadios = mutableMapOf()
        setContentView(buildContent())
    }

    override fun onResume() {
        super.onResume()
        SettingsApplier.refresh(applicationContext)
        switches.forEach { (key, switch) ->
            switch.setOnCheckedChangeListener(null)
            switch.isChecked = SettingsApplier.value(key)
            switch.setOnCheckedChangeListener(switchListener)
        }
        val selected = SettingsApplier.fontSize()
        fontGroup.setOnCheckedChangeListener(null)
        fontRadios.forEach { (level, radio) -> radio.isChecked = level == selected }
        fontGroup.setOnCheckedChangeListener(fontListener)
    }

    private val switchListener =
        android.widget.CompoundButton.OnCheckedChangeListener { button, checked ->
            val key = button.tag as? String ?: return@OnCheckedChangeListener
            SettingsApplier.update(applicationContext, key, checked)
        }

    private val fontListener = RadioGroup.OnCheckedChangeListener { group, checkedId ->
        val level = group.findViewById<RadioButton>(checkedId)?.tag as? ButterFontSize
            ?: return@OnCheckedChangeListener
        SettingsApplier.updateFontSize(applicationContext, level)
    }

    private fun buildContent(): View {
        val density = resources.displayMetrics.density
        fun dp(value: Int): Int = (value * density + 0.5f).toInt()

        val column = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20), dp(16), dp(20), dp(24))
        }

        val header = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        val back = Button(this).apply {
            text = "\u2190"
            contentDescription = "Back"
            setBackgroundColor(Color.TRANSPARENT)
            setTextColor(Color.LTGRAY)
            setOnClickListener { finish() }
        }
        header.addView(back, LinearLayout.LayoutParams(dp(48), dp(48)))
        header.addView(
            TextView(this).apply {
                text = "Butter settings"
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 24f)
                setTextColor(Color.WHITE)
                setPadding(dp(8), 0, 0, 0)
            },
            LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f),
        )
        column.addView(header)
        column.addView(
            TextView(this).apply {
                text = "Quiet default: no sound. Autoplay, NSFW blur and " +
                    "show/hide NSFW are Reddit's own settings."
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
                setTextColor(Color.GRAY)
                setPadding(0, dp(4), 0, dp(12))
            },
        )

        column.addView(
            switchRow(
                key = ButterSettingsKeys.PLAY_SOUND,
                title = "Play sound",
                explanation = "Videos stay muted until you tap one. On plays sound " +
                    "after your tap; what Reddit autoplays stays muted.",
            ),
        )
        column.addView(fontSizeSection())

        column.addView(
            linkRow(
                title = "Reddit preferences",
                explanation = "Opens reddit.com/settings/preferences in Butter. NSFW " +
                    "blur, show/hide NSFW and autoplay are Reddit account settings.",
            ),
        )

        column.addView(
            TextView(this).apply {
                text = "Saved on this phone. Reddit's own account settings still apply."
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
                setTextColor(Color.GRAY)
                setPadding(0, dp(20), 0, 0)
            },
        )

        return ScrollView(this).apply {
            addView(column)
            setBackgroundColor(Color.rgb(18, 18, 21))
        }
    }

    /**
     * Four preset text sizes. Each option's label is drawn at its own scale,
     * which makes the four levels directly comparable; the selected one is the
     * only checked radio, so the screen also shows the live value on resume.
     * Choosing a level writes the preference and the content script applies it
     * on its next poll: no restart, no page reload.
     */
    private fun fontSizeSection(): View {
        val density = resources.displayMetrics.density
        fun dp(value: Int): Int = (value * density + 0.5f).toInt()

        val section = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(0, dp(20), 0, dp(6))
        }
        section.addView(
            TextView(this).apply {
                text = "Text size"
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 17f)
                setTextColor(Color.WHITE)
            },
        )
        section.addView(
            TextView(this).apply {
                text = "Applies to post titles, post text, comments and post " +
                    "details. Photos and videos keep their size."
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
                setTextColor(Color.GRAY)
                setPadding(0, dp(2), 0, dp(6))
            },
        )

        val group = RadioGroup(this).apply {
            orientation = RadioGroup.VERTICAL
        }
        ButterFontSize.ORDERED.forEach { level ->
            val radio = RadioButton(this).apply {
                id = View.generateViewId()
                tag = level
                text = level.label
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f * level.scale)
                setTextColor(Color.WHITE)
                setPadding(0, dp(4), 0, dp(4))
                isChecked = SettingsApplier.fontSize() == level
                contentDescription = "${level.label} text size, " +
                    "${(level.scale * 100).toInt()} percent"
            }
            fontRadios[level] = radio
            group.addView(
                radio,
                LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT,
                ),
            )
        }
        group.setOnCheckedChangeListener(fontListener)
        fontGroup = group
        section.addView(group)
        return section
    }

    private fun switchRow(key: String, title: String, explanation: String): View {
        val density = resources.displayMetrics.density
        fun dp(value: Int): Int = (value * density + 0.5f).toInt()

        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(0, dp(10), 0, dp(10))
        }

        val labels = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(0, 0, dp(12), 0)
        }
        labels.addView(
            TextView(this).apply {
                text = title
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 17f)
                setTextColor(Color.WHITE)
            },
        )
        labels.addView(
            TextView(this).apply {
                text = explanation
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
                setTextColor(Color.GRAY)
                setPadding(0, dp(2), 0, 0)
            },
        )
        row.addView(labels, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))

        val toggle = Switch(this).apply {
            tag = key
            isChecked = SettingsApplier.value(key)
            setOnCheckedChangeListener(switchListener)
        }
        switches[key] = toggle
        row.addView(
            toggle,
            LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
            ),
        )
        return row
    }

    private fun linkRow(title: String, explanation: String): View {
        val density = resources.displayMetrics.density
        fun dp(value: Int): Int = (value * density + 0.5f).toInt()

        val row = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(0, dp(14), 0, dp(14))
            isClickable = true
            isFocusable = true
            contentDescription = "$title: $explanation"
            setOnClickListener {
                SkinBridge.openRedditPreferences()
                finish()
            }
        }
        row.addView(
            TextView(this).apply {
                text = "$title \u2197"
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 17f)
                setTextColor(Color.rgb(255, 209, 102))
            },
        )
        row.addView(
            TextView(this).apply {
                text = explanation
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
                setTextColor(Color.GRAY)
                setPadding(0, dp(2), 0, 0)
            },
        )
        return row
    }
}
