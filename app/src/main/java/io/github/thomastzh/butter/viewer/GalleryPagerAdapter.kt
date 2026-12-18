package io.github.thomastzh.butter.viewer

import android.graphics.Color
import android.util.SparseArray
import android.view.Gravity
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.TextView
import androidx.recyclerview.widget.RecyclerView
import coil.load

/** Supplies one [ZoomablePageView] per payload image, with a graceful error label. */
class GalleryPagerAdapter(
    private val images: List<GalleryActivity.ImageItem>,
) : RecyclerView.Adapter<GalleryPagerAdapter.Holder>() {

    val pages = SparseArray<ZoomablePageView>()

    class Holder(
        val container: FrameLayout,
        val image: ZoomablePageView,
        val error: TextView,
    ) : RecyclerView.ViewHolder(container)

    override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): Holder {
        val context = parent.context
        val container = FrameLayout(context).apply {
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
            setBackgroundColor(Color.BLACK)
        }
        val image = ZoomablePageView(context).apply {
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT,
            )
        }
        val error = TextView(context).apply {
            text = "Image unavailable"
            setTextColor(Color.WHITE)
            textSize = 16f
            gravity = Gravity.CENTER
            setBackgroundColor(0x66000000)
            visibility = TextView.GONE
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.WRAP_CONTENT,
                FrameLayout.LayoutParams.WRAP_CONTENT,
                Gravity.CENTER,
            )
        }
        container.addView(image)
        container.addView(error)
        return Holder(container, image, error)
    }

    override fun onBindViewHolder(holder: Holder, position: Int) {
        val item = images[position]
        pages.put(position, holder.image)
        holder.error.visibility = TextView.GONE
        holder.image.visibility = android.view.View.VISIBLE
        holder.image.resetToFit()
        holder.image.load(item.url) {
            listener(
                onSuccess = { _, _ ->
                    holder.error.visibility = TextView.GONE
                    holder.image.visibility = android.view.View.VISIBLE
                    holder.image.resetToFit()
                },
                onError = { _, _ ->
                    holder.image.visibility = android.view.View.INVISIBLE
                    holder.error.visibility = TextView.VISIBLE
                },
            )
        }
    }

    override fun onViewRecycled(holder: Holder) {
        val position = holder.bindingAdapterPosition
        if (position >= 0) pages.remove(position)
        super.onViewRecycled(holder)
    }

    override fun getItemCount(): Int = images.size
}
