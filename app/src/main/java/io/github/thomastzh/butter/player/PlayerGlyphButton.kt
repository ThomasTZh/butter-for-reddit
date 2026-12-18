package io.github.thomastzh.butter.player

import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RectF
import android.view.View
import kotlin.math.min

/** The small glyphs the minimal player bar draws (v0.2g). */
internal enum class PlayerGlyph {
    PLAY,
    PAUSE,
    MUTE,
    UNMUTE,
    DOWNLOAD,
}

/**
 * Minimal vector glyph button for the player's control bar.
 *
 * The bar deliberately has no large buttons or system icon backgrounds (v0.2g):
 * a 36-40 dp touch target with a ~16 dp icon drawn on a Canvas, in white/light
 * grey, no ripple chrome. [glyph] can change (play/pause, mute/unmute) and the
 * view redraws; disabled state dims the icon instead of hiding it.
 */
internal class PlayerGlyphButton(
    context: Context,
    glyph: PlayerGlyph,
) : View(context) {

    var glyph: PlayerGlyph = glyph
        set(value) {
            field = value
            invalidate()
        }

    var tint: Int = Color.WHITE
        set(value) {
            field = value
            invalidate()
        }

    private val fill = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.FILL }
    private val stroke = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        strokeCap = Paint.Cap.ROUND
        strokeJoin = Paint.Join.ROUND
    }
    private val path = Path()
    private val rect = RectF()

    init {
        isClickable = true
        isFocusable = true
        background = null
    }

    override fun onDraw(canvas: Canvas) {
        super.onDraw(canvas)
        val w = width.toFloat()
        val h = height.toFloat()
        if (w <= 0f || h <= 0f) {
            return
        }
        val size = min(w, h) * 0.42f
        val cx = w / 2f
        val cy = h / 2f
        val color = tintForState()
        fill.color = color
        stroke.color = color
        stroke.strokeWidth = size * 0.13f
        path.reset()
        when (glyph) {
            PlayerGlyph.PLAY -> {
                path.moveTo(cx - size * 0.34f, cy - size * 0.5f)
                path.lineTo(cx - size * 0.34f, cy + size * 0.5f)
                path.lineTo(cx + size * 0.5f, cy)
                path.close()
                canvas.drawPath(path, fill)
            }

            PlayerGlyph.PAUSE -> {
                val bar = size * 0.26f
                val gap = size * 0.16f
                val top = cy - size * 0.5f
                val bottom = cy + size * 0.5f
                val radius = bar * 0.3f
                canvas.drawRoundRect(
                    cx - gap / 2f - bar, top, cx - gap / 2f, bottom, radius, radius, fill,
                )
                canvas.drawRoundRect(
                    cx + gap / 2f, top, cx + gap / 2f + bar, bottom, radius, radius, fill,
                )
            }

            PlayerGlyph.MUTE, PlayerGlyph.UNMUTE -> {
                path.moveTo(cx - size * 0.62f, cy - size * 0.2f)
                path.lineTo(cx - size * 0.34f, cy - size * 0.2f)
                path.lineTo(cx - size * 0.04f, cy - size * 0.48f)
                path.lineTo(cx - size * 0.04f, cy + size * 0.48f)
                path.lineTo(cx - size * 0.34f, cy + size * 0.2f)
                path.lineTo(cx - size * 0.62f, cy + size * 0.2f)
                path.close()
                canvas.drawPath(path, fill)
                if (glyph == PlayerGlyph.UNMUTE) {
                    rect.set(cx - size * 0.16f, cy - size * 0.3f, cx + size * 0.36f, cy + size * 0.3f)
                    canvas.drawArc(rect, -45f, 90f, false, stroke)
                    rect.set(cx - size * 0.16f, cy - size * 0.5f, cx + size * 0.62f, cy + size * 0.5f)
                    canvas.drawArc(rect, -45f, 90f, false, stroke)
                } else {
                    canvas.drawLine(
                        cx - size * 0.12f, cy - size * 0.36f,
                        cx + size * 0.4f, cy + size * 0.36f,
                        stroke,
                    )
                }
            }

            PlayerGlyph.DOWNLOAD -> {
                rect.set(cx - size * 0.09f, cy - size * 0.55f, cx + size * 0.09f, cy + size * 0.12f)
                canvas.drawRoundRect(rect, size * 0.05f, size * 0.05f, fill)
                path.moveTo(cx - size * 0.32f, cy - size * 0.04f)
                path.lineTo(cx + size * 0.32f, cy - size * 0.04f)
                path.lineTo(cx, cy + size * 0.34f)
                path.close()
                canvas.drawPath(path, fill)
                path.reset()
                path.moveTo(cx - size * 0.5f, cy + size * 0.2f)
                path.lineTo(cx - size * 0.5f, cy + size * 0.56f)
                path.lineTo(cx + size * 0.5f, cy + size * 0.56f)
                path.lineTo(cx + size * 0.5f, cy + size * 0.2f)
                canvas.drawPath(path, stroke)
            }
        }
    }

    private fun tintForState(): Int {
        val baseAlpha = Color.alpha(tint)
        val alpha = baseAlpha * (if (isEnabled) 255 else 90) / 255
        return Color.argb(alpha, Color.red(tint), Color.green(tint), Color.blue(tint))
    }
}
