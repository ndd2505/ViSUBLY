package xyz.duytheegg.visubly.tv

import android.graphics.Color
import android.os.Bundle
import android.view.Gravity
import android.view.View
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.RecyclerView

/** TvSeries: one folder as a series. Left: picture and Phát tiếp; right: the episodes. Giữ OK marks an episode watched. */
class SeriesActivity : Screen() {
    override val live = true
    private val key by lazy { intent.getStringExtra("folder") ?: "" }

    private lateinit var pic: FrameLayout
    private lateinit var img: ImageView
    private lateinit var name: TextView
    private lateinit var meta: TextView
    private lateinit var buttons: LinearLayout
    private lateinit var count: TextView
    private lateinit var list: RecyclerView
    private lateinit var cells: Cells<Video>
    private var first = true

    private class Holder(val pic: FrameLayout, val img: ImageView, val bar: Bar, val title: TextView, val meta: TextView, val state: TextView, val check: ImageView) {
        var video: Video? = null
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val root = FrameLayout(this)
        root.addView(row(9).apply {
            addView(logo(context, 20), lin(20, 20, context))
            addView(text("ViSUBLY", 13f, W.BOLD))
            addView(text("›  Thư mục", 12f, W.REGULAR, C.MUTED))
        }, abs(48, 22, -2, 24, this))

        // 12 dp of room on each side: focused buttons grow ~4 % and the root would cut their corners off
        val left = col().apply { setPadding(dp(12), 0, dp(12), dp(12)) }
        val (p, i) = picture(key, 12f)
        pic = p; img = i
        left.addView(pic, lin(300, 169, this))
        name = text("", 20f, W.SEMIBOLD, C.INK, 2)
        left.addView(name, lin(300, -2, this).margins(this, t = 14))
        meta = text("", 11f, W.REGULAR, C.MUTED)
        left.addView(meta, lin(300, -2, this).margins(this, t = 6))
        buttons = col(8)
        left.addView(buttons, lin(300, -2, this).margins(this, t = 16))
        root.addView(left, abs(36, 60, 324, -2, this))

        count = text("", 11f, W.REGULAR, C.MUTED)
        root.addView(row().apply {
            addView(text("Các tập", 13f, W.SEMIBOLD, C.INK2), lin(0, -2, context, 1f))
            addView(count)
        }, abs(388, 60, 524, 22, this))
        list = RecyclerView(this).apply {
            layoutManager = LinearLayoutManager(context)
            clipChildren = false
            clipToPadding = false
            itemAnimator = null
            setPadding(dp(8), dp(6), dp(8), dp(48))
        }
        cells = Cells(emptyList(), { it.id }, { cell() }, { v, video, _ -> bind(v, video) })
        list.adapter = cells
        root.addView(list, abs(380, 86, 540, 454, this))
        root.addView(hints("OK" to "Phát", "Giữ OK" to "Đánh dấu đã xem", "Back" to "Quay lại"), abs(48, 508, -2, -2, this))
        setContentView(root)
        render()
    }

    override fun onLibrary() = render()

    private fun folder(): Folder? = app.library.allFolders.firstOrNull { it.key == key }

    private fun render() {
        val f = folder() ?: return finish() // the PC opened another folder, or this one is gone
        name.text = f.name
        meta.text = listOf("${f.videos.size} video", Say.size(f.bytes), if (f.watchedCount > 0) "${f.watchedCount} đã xem" else "").filter { it.isNotEmpty() }.joinToString(" · ")
        count.text = f.meta()
        val next = f.next()
        if (next != null) app.images.into(img, next.id, dp(300))

        val hadFocus = buttons.findFocus() != null
        val focusedIndex = (0 until buttons.childCount).firstOrNull { buttons.getChildAt(it).isFocused } ?: 0
        buttons.removeAllViews()
        if (next != null) {
            val cur = f.current
            val label = if (cur != null) "Phát tiếp · Tập ${f.episode(cur)} · ${Say.left(cur.dur - cur.resume!!.position).replaceFirstChar { it.lowercase() }}"
            else "Phát · Tập ${f.episode(next)}"
            buttons.addView(iconButton(R.drawable.ic_play, label) { Play.start(this, next) }, lin(-1, 40, this))
            buttons.addView(iconButton(R.drawable.ic_restart, "Xem từ đầu · Tập 1") { Play.start(this, f.videos.first(), fromStart = true) }, lin(-1, 40, this))
        }
        buttons.addView(autoNextRow(), lin(-1, 40, this))

        cells.update(f.videos)
        if (first) {
            first = false
            buttons.post { buttons.getChildAt(0)?.requestFocus() }
            // Show the episode being watched near the top of the list.
            f.current?.let { cur -> (list.layoutManager as LinearLayoutManager).scrollToPositionWithOffset((f.episode(cur) - 2).coerceAtLeast(0), 0) }
        } else if (hadFocus) {
            buttons.getChildAt(focusedIndex.coerceAtMost(buttons.childCount - 1))?.requestFocus()
        }
    }

    private fun autoNextRow(): View {
        val prefs = app.prefs
        val r = row()
        r.setPadding(dp(16), 0, dp(16), 0)
        val l = text("Tự sang tập sau", 13f, W.MEDIUM)
        val v = text("", 11f, W.SEMIBOLD)
        v.setPadding(dp(10), dp(3), dp(10), dp(3))
        fun show() {
            v.text = if (prefs.autoNext) "Bật" else "Tắt"
            v.background = rounded(if (prefs.autoNext) C.OK else C.RAISED2, 99f, this)
            v.setTextColor(if (prefs.autoNext) C.DARK else C.INK2)
        }
        r.addView(l, lin(0, -2, this, 1f))
        r.addView(v)
        show()
        r.fillFocus(rounded(Color.TRANSPARENT, 10f, this, C.LINE2, 1f), rounded(C.INK, 10f, this), listOf(l), listOf(C.INK), 1.03f)
        r.setOnClickListener { prefs.autoNext = !prefs.autoNext; show() }
        return r
    }

    private fun cell(): View {
        val cell = row(14)
        cell.setPadding(dp(10), dp(8), dp(12), dp(8))
        val (p, i) = picture("", 8f)
        val bar = Bar(this)
        p.addView(bar, FrameLayout.LayoutParams(-1, dp(3), Gravity.BOTTOM))
        cell.addView(p, lin(96, 54, this))
        val t = text("", 13f, W.MEDIUM)
        val m = text("", 10f, W.REGULAR, C.MUTED)
        cell.addView(col(4).apply { addView(t); addView(m) }, lin(0, -2, this, 1f))
        val check = icon(R.drawable.ic_check, 12, C.OK)
        val state = text("", 11f, W.MEDIUM, C.MUTED)
        cell.addView(row(5).apply { addView(check); addView(state) })
        val h = Holder(p, i, bar, t, m, state, check)
        cell.tag = h
        cell.layoutParams = RecyclerView.LayoutParams(-1, -2).apply { bottomMargin = dp(4) }
        cell.cardFocus(cell, scale = 1.02f, radiusDp = 12f) { has -> cell.background = if (has) rounded(C.RAISED, 12f, this) else null }
        cell.setOnClickListener { h.video?.let { Play.start(this, it) } }
        cell.setOnLongClickListener { h.video?.let { Acts.setWatched(this, it, !it.watched) }; true }
        return cell
    }

    private fun bind(cell: View, v: Video) {
        val h = cell.tag as Holder
        h.video = v
        val f = folder()
        h.pic.background = rounded(C.tone(v.id), 8f, this)
        app.images.into(h.img, v.id, dp(96))
        h.bar.visibility = if (v.inProgress) View.VISIBLE else View.GONE
        h.bar.fraction = Acts.fraction(v)
        h.title.text = if (f == null) v.title else Say.episode(f.episode(v), v.title, f.name)
        val lang = Say.langBadge(v.subs)
        h.meta.text = listOf(if (v.dur > 0) Say.clock(v.dur) else "", v.format, if (lang.isNotEmpty()) "Phụ đề $lang" else if (v.sub) "Có phụ đề" else "").filter { it.isNotEmpty() }.joinToString(" · ")
        when {
            v.watched -> { h.check.visibility = View.VISIBLE; h.state.text = "Đã xem"; h.state.setTextColor(C.OK) }
            v.inProgress -> { h.check.visibility = View.GONE; h.state.text = Say.left(v.dur - v.resume!!.position); h.state.setTextColor(C.LIME) }
            else -> { h.check.visibility = View.GONE; h.state.text = ""; h.state.setTextColor(C.MUTED) }
        }
    }
}
