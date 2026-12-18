package io.github.thomastzh.butter.viewer

import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.os.Bundle
import android.util.Log
import android.view.GestureDetector
import android.view.Gravity
import android.view.MotionEvent
import android.view.ScaleGestureDetector
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.viewpager2.widget.ViewPager2
import io.github.thomastzh.butter.ButterRuntime
import io.github.thomastzh.butter.media.ImageSaver
import org.json.JSONArray
import org.json.JSONObject
import kotlin.math.abs

/**
 * Butter's own fullscreen gallery viewer (t23).
 *
 * Reddit's carousel only advances on a fast fling; this activity pages at any
 * drag speed through ViewPager2, adds pinch/double-tap zoom with pan, a page
 * counter, save to Pictures/Butter, swipe-down dismissal and a back press that
 * simply returns to the post (the MainActivity below is untouched, so its
 * scroll position survives).
 */
class GalleryActivity : ComponentActivity() {

    data class ImageItem(val url: String, val width: Int, val height: Int)

    private lateinit var images: List<ImageItem>
    private lateinit var pager: ViewPager2
    private lateinit var counter: TextView
    private lateinit var closeButton: TextView
    private lateinit var saveButton: TextView
    private lateinit var adapter: GalleryPagerAdapter
    private var startIndex = 0
    private var closed = false
    private var saveInFlight = false

    private var downX = 0f
    private var downY = 0f
    private var lastX = 0f
    private var lastY = 0f
    private var swipeDismiss = false

    private val scaleDetector by lazy {
        ScaleGestureDetector(this, object : ScaleGestureDetector.SimpleOnScaleGestureListener() {
            override fun onScale(detector: ScaleGestureDetector): Boolean {
                currentPage()?.zoomBy(detector.scaleFactor, detector.focusX, detector.focusY)
                updatePagerGate()
                return true
            }
        })
    }

    private val tapDetector by lazy {
        GestureDetector(this, object : GestureDetector.SimpleOnGestureListener() {
            override fun onDown(e: MotionEvent): Boolean = true

            override fun onDoubleTap(e: MotionEvent): Boolean {
                currentPage()?.toggleZoom(e.x, e.y)
                updatePagerGate()
                return true
            }
        })
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        images = parseImages(intent.getStringExtra(EXTRA_IMAGES))
        if (images.isEmpty()) {
            Log.w(TAG, "viewer.skip reason=no-images")
            finish()
            return
        }
        startIndex = intent.getIntExtra(EXTRA_INDEX, 0).coerceIn(0, images.size - 1)

        val root = FrameLayout(this).apply { setBackgroundColor(Color.BLACK) }
        adapter = GalleryPagerAdapter(images)
        pager = ViewPager2(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
            orientation = ViewPager2.ORIENTATION_HORIZONTAL
            offscreenPageLimit = 2
            adapter = this@GalleryActivity.adapter
            registerOnPageChangeCallback(object : ViewPager2.OnPageChangeCallback() {
                override fun onPageSelected(position: Int) {
                    updateCounter(position)
                }

                override fun onPageScrollStateChanged(state: Int) {
                    if (state == ViewPager2.SCROLL_STATE_IDLE) {
                        Log.i(TAG, "viewer.page index=${pager.currentItem}")
                    }
                }
            })
        }
        root.addView(pager)

        counter = overlayText("1/${images.size}").apply {
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.WRAP_CONTENT,
                FrameLayout.LayoutParams.WRAP_CONTENT,
                Gravity.TOP or Gravity.CENTER_HORIZONTAL,
            ).apply { topMargin = dp(28) }
        }
        closeButton = overlayText("\u2715").apply {
            layoutParams = FrameLayout.LayoutParams(dp(48), dp(48), Gravity.TOP or Gravity.START)
                .apply { topMargin = dp(12); marginStart = dp(8) }
            contentDescription = "Close viewer"
            setOnClickListener { close("button") }
        }
        saveButton = overlayText("Save").apply {
            layoutParams = FrameLayout.LayoutParams(dp(72), dp(44), Gravity.BOTTOM or Gravity.END)
                .apply { bottomMargin = dp(28); marginEnd = dp(20) }
            contentDescription = "Save image"
            setOnClickListener { saveCurrent() }
        }
        root.addView(counter)
        root.addView(closeButton)
        root.addView(saveButton)
        setContentView(root)
        applySystemBarInsets(root)

        pager.setCurrentItem(startIndex, false)
        updateCounter(startIndex)
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                Log.i(TAG, "back.dispatch activity=Gallery canGoBack=false action=close")
                close("back")
            }
        })
        Log.i(TAG, "viewer.open index=$startIndex count=${images.size}")
    }

    /** Opens the viewer from a bridge payload (MediaBridge handler). */
    
    private fun applySystemBarInsets(view: View) {
        if (android.os.Build.VERSION.SDK_INT >= 30) {
            view.setOnApplyWindowInsetsListener { v, insets ->
                val bars = insets.getInsets(android.view.WindowInsets.Type.systemBars())
                v.setPadding(0, bars.top, 0, bars.bottom)
                insets
            }
        }
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        Log.i(TAG, "back.focus activity=Gallery hasFocus=$hasFocus")
    }

    override fun onDestroy() {
        Log.i(TAG, "back.finish activity=Gallery")
        super.onDestroy()
    }

companion object {
        const val TAG = "ButterConsole"
        const val EXTRA_IMAGES = "images"
        const val EXTRA_INDEX = "index"
        const val EXTRA_POST_ID = "postId"
        const val EXTRA_TITLE = "title"

        fun intent(context: Context, payload: JSONObject): Intent =
            Intent(context, GalleryActivity::class.java).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                putExtra(EXTRA_IMAGES, payload.optJSONArray("images")?.toString() ?: "[]")
                putExtra(EXTRA_INDEX, payload.optInt("index", 0))
                putExtra(EXTRA_POST_ID, payload.optString("postId"))
                putExtra(EXTRA_TITLE, payload.optString("title"))
            }

        private fun parseImages(raw: String?): List<ImageItem> {
            if (raw.isNullOrBlank()) return emptyList()
            return try {
                val array = JSONArray(raw)
                (0 until array.length()).mapNotNull { index ->
                    val item = array.optJSONObject(index) ?: return@mapNotNull null
                    val url = item.optString("url").trim()
                    if (url.isEmpty()) return@mapNotNull null
                    ImageItem(
                        url = url,
                        width = item.optInt("width", 0),
                        height = item.optInt("height", 0),
                    )
                }
            } catch (error: Exception) {
                Log.w(TAG, "viewer.skip reason=bad-payload ${error.javaClass.simpleName}")
                emptyList()
            }
        }
    }

    private fun currentPage(): ZoomablePageView? = adapter.pages.get(pager.currentItem)

    private fun updatePagerGate() {
        pager.isUserInputEnabled = currentPage()?.isZoomed != true
    }

    private fun updateCounter(position: Int) {
        counter.text = "${position + 1}/${images.size}"
    }

    private fun saveCurrent() {
        val item = images.getOrNull(pager.currentItem) ?: return
        if (saveInFlight) {
            Log.i(TAG, "viewer.save skipped reason=in-flight")
            return
        }
        saveInFlight = true
        val postId = intent.getStringExtra(EXTRA_POST_ID).orEmpty()
        val pageUrl = postId.takeIf { it.isNotBlank() }
            ?.let { "https://www.reddit.com/comments/${it.removePrefix("t3_")}" }
        ImageSaver.save(this, ButterRuntime.get(this), item.url, pageUrl) { uri ->
            saveInFlight = false
            if (uri != null) {
                Log.i(TAG, "viewer.save ok uri=$uri")
            } else {
                Log.w(TAG, "viewer.save failed reason=write")
            }
        }
    }

    private fun close(reason: String) {
        if (closed) return
        closed = true
        Log.i(TAG, "viewer.close reason=$reason")
        finish()
    }

    override fun dispatchTouchEvent(event: MotionEvent): Boolean {
        tapDetector.onTouchEvent(event)
        scaleDetector.onTouchEvent(event)
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                downX = event.rawX
                downY = event.rawY
                lastX = event.x
                lastY = event.y
                swipeDismiss = false
            }
            MotionEvent.ACTION_POINTER_DOWN -> pager.isUserInputEnabled = false
            MotionEvent.ACTION_MOVE -> {
                if (event.pointerCount == 1) {
                    val page = currentPage()
                    if (page?.isZoomed == true) {
                        page.panBy(event.x - lastX, event.y - lastY)
                    } else {
                        val dy = event.rawY - downY
                        val dx = event.rawX - downX
                        if (!swipeDismiss && dy > dp(90) && abs(dy) > abs(dx) * 1.4f &&
                            pager.scrollState == ViewPager2.SCROLL_STATE_IDLE
                        ) {
                            swipeDismiss = true
                        }
                    }
                    lastX = event.x
                    lastY = event.y
                }
            }
            MotionEvent.ACTION_UP -> {
                if (swipeDismiss) {
                    swipeDismiss = false
                    close("swipe")
                    return true
                }
                updatePagerGate()
            }
            MotionEvent.ACTION_CANCEL -> updatePagerGate()
        }
        return super.dispatchTouchEvent(event)
    }

    private fun overlayText(text: String): TextView = TextView(this).apply {
        this.text = text
        setTextColor(Color.WHITE)
        textSize = 16f
        gravity = Gravity.CENTER
        setPadding(dp(8), dp(4), dp(8), dp(4))
        setBackgroundColor(0x66000000)
    }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()
}
