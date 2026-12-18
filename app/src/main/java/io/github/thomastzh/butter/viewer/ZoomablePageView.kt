package io.github.thomastzh.butter.viewer

import android.content.Context
import android.graphics.Color
import android.graphics.Matrix
import android.graphics.drawable.Drawable
import android.widget.ImageView
import kotlin.math.max
import kotlin.math.min

/**
 * One gallery page: an image that can be pinch-zoomed and panned while the
 * activity keeps ownership of the touch stream (so ViewPager2 only pages while
 * the image is at fit zoom).
 */
class ZoomablePageView(context: Context) : ImageView(context) {

    private val matrix = Matrix()
    private val values = FloatArray(9)
    private var baseScale = 1f
    private var zoom = 1f

    /** Called after any transform so the activity can gate the pager. */
    var onZoomChanged: (() -> Unit)? = null

    val isZoomed: Boolean
        get() = zoom > 1.01f

    init {
        setBackgroundColor(Color.BLACK)
        scaleType = ScaleType.MATRIX
    }

    override fun setImageDrawable(drawable: Drawable?) {
        super.setImageDrawable(drawable)
        resetToFit()
    }

    override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
        super.onSizeChanged(w, h, oldw, oldh)
        resetToFit()
    }

    /** Fits the current drawable to the view and clears any zoom/pan. */
    fun resetToFit() {
        val drawable = drawable ?: return
        if (width == 0 || height == 0) return
        val iw = drawable.intrinsicWidth.coerceAtLeast(1)
        val ih = drawable.intrinsicHeight.coerceAtLeast(1)
        baseScale = min(width / iw.toFloat(), height / ih.toFloat())
        zoom = 1f
        matrix.reset()
        matrix.postScale(baseScale, baseScale)
        matrix.postTranslate(
            (width - iw * baseScale) / 2f,
            (height - ih * baseScale) / 2f,
        )
        clampTranslation()
        imageMatrix = matrix
        onZoomChanged?.invoke()
    }

    fun zoomBy(factor: Float, focusX: Float, focusY: Float) {
        val target = (zoom * factor).coerceIn(1f, MAX_ZOOM)
        val actual = target / zoom
        if (actual == 1f) return
        if (target <= 1.01f) {
            resetToFit()
            return
        }
        matrix.postScale(actual, actual, focusX, focusY)
        zoom = target
        clampTranslation()
        imageMatrix = matrix
        onZoomChanged?.invoke()
    }

    fun panBy(dx: Float, dy: Float) {
        if (!isZoomed) return
        matrix.postTranslate(dx, dy)
        clampTranslation()
        imageMatrix = matrix
    }

    fun toggleZoom(focusX: Float, focusY: Float) {
        if (isZoomed) {
            resetToFit()
            return
        }
        matrix.postScale(DOUBLE_TAP_ZOOM, DOUBLE_TAP_ZOOM, focusX, focusY)
        zoom = DOUBLE_TAP_ZOOM
        clampTranslation()
        imageMatrix = matrix
        onZoomChanged?.invoke()
    }

    /** Keeps the image inside the viewport once it is larger than the view. */
    private fun clampTranslation() {
        val drawable = drawable ?: return
        matrix.getValues(values)
        val scaleX = values[Matrix.MSCALE_X]
        val scaleY = values[Matrix.MSCALE_Y]
        if (scaleX <= 0f || scaleY <= 0f) return
        val scaledW = drawable.intrinsicWidth * scaleX
        val scaledH = drawable.intrinsicHeight * scaleY
        val tx = values[Matrix.MTRANS_X]
        val ty = values[Matrix.MTRANS_Y]
        val clampedX = when {
            scaledW <= width -> (width - scaledW) / 2f
            else -> tx.coerceIn(width - scaledW, 0f)
        }
        val clampedY = when {
            scaledH <= height -> (height - scaledH) / 2f
            else -> ty.coerceIn(height - scaledH, 0f)
        }
        values[Matrix.MTRANS_X] = clampedX
        values[Matrix.MTRANS_Y] = clampedY
        matrix.setValues(values)
    }

    private companion object {
        const val MAX_ZOOM = 5f
        const val DOUBLE_TAP_ZOOM = 2.5f
    }
}
