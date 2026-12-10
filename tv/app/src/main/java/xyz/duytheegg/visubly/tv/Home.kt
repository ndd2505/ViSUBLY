package xyz.duytheegg.visubly.tv

import android.content.Intent
import android.content.res.ColorStateList
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.os.Bundle
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.ViewTreeObserver
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextClock
import android.widget.TextView
import android.widget.Toast
import androidx.recyclerview.widget.GridLayoutManager
import androidx.recyclerview.widget.RecyclerView
import kotlinx.coroutines.launch

/** Home with the TvNav bar: Trang chủ, Thư mục and Cài đặt (gear). No Kho tab: the TV never sees the vault in TV1. */
class HomeActivity : Screen() {
    // While the opening animation connects, the PC's events wait (startLive once the library is in).
    private var connecting = false
    override val live: Boolean get() = !connecting
    private lateinit var pageHost: FrameLayout
    private var tab = ""
    private val tabViews = LinkedHashMap<String, View>()
    private lateinit var pcDot: View
    private lateinit var pcLabel: TextView
    private lateinit var navLogo: View
    private lateinit var navWord: TextView
    private lateinit var pcRow: View
    private lateinit var clock: View
    private var page: Page? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val root = FrameLayout(this)
        pageHost = FrameLayout(this)
        root.addView(pageHost, FrameLayout.LayoutParams(-1, -1))
        root.addView(nav(), abs(0, 0, -1, 60, this))
        setContentView(root)
        if (intent.getBooleanExtra("splash", false) && savedInstanceState == null) splash(root) else show(intent.getStringExtra("tab") ?: "home")
    }

    /** Launch: the egg hatches while the TV connects; then everything flies into this screen (board 0b). */
    private fun splash(root: FrameLayout) {
        connecting = true
        val name = app.store.pcName.ifEmpty { "máy tính" }
        val s = Splash(this, root, chipName = app.store.pcName.ifEmpty { "Máy tính" })
        s.say("Đang kết nối $name…")
        scope.launch {
            val r = Connect.run(this@HomeActivity) { s.say(it) }
            if (r != Connect.Result.Ok) {
                s.then { Connect.goAfter(this@HomeActivity, r, fade = true) }
                return@launch
            }
            connecting = false
            s.ready(SplashTargets(navLogo, navWord, pcRow, home = true, intro = { intro() }, focus = { page?.focusFirst() ?: focusTab() },
                prepare = { show("home", focus = false) }))
            startLive()
        }
    }

    /** Trang chủ's entrance under the opening ring: tabs from the left, clock and ⚙ from the right, then the page. */
    private fun intro() {
        tabViews["home"]?.rise(600, dy = 0f, dx = -26f)
        tabViews["folders"]?.rise(650, dy = 0f, dx = -26f)
        clock.rise(700, dy = 0f, dx = 14f)
        tabViews["settings"]?.rise(750, dy = 0f, dx = 14f)
        (page as? HomePage)?.intro()
    }

    fun show(key: String, focus: Boolean = true) {
        if (key == tab) { page?.focusFirst(); return }
        tab = key
        pageHost.removeAllViews()
        val p = when (key) {
            "folders" -> FoldersPage(this)
            "settings" -> SettingsPage(this)
            else -> HomePage(this)
        }
        page = p
        pageHost.addView(p.view, FrameLayout.LayoutParams(-1, -1))
        tabViews.forEach { (k, v) -> styleTab(v, k) }
        if (focus) p.view.post { if (page === p) p.focusFirst() }
    }

    fun focusTab() { tabViews[tab]?.requestFocus() }

    override fun onLibrary() { page?.refresh() }

    override fun onLink(up: Boolean) {
        pcDot.background = dot(if (up) C.OK else C.WARN)
        pcLabel.text = if (up) app.store.pcName else "${app.store.pcName} · mất kết nối"
    }

    @Deprecated("Back on the remote")
    override fun onBackPressed() {
        if (closeMenu()) return
        if (page?.back() == true) return
        if (tab != "home") { show("home"); return }
        @Suppress("DEPRECATION")
        super.onBackPressed()
    }

    private fun nav(): FrameLayout {
        val nav = FrameLayout(this)
        navLogo = logo(this, 24)
        navWord = text("ViSUBLY", 15f, W.BOLD)
        nav.addView(row(9).apply {
            addView(navLogo, lin(24, 24, context))
            addView(navWord)
        }, abs(48, 18, -2, 24, this))

        val tabsRow = row(6)
        for ((key, label) in listOf("home" to "Trang chủ", "folders" to "Thư mục")) {
            val t = text(label, 13f, W.MEDIUM, C.MUTED).apply {
                gravity = Gravity.CENTER
                setPadding(dp(15), 0, dp(15), 0)
                isFocusable = true
                setOnFocusChangeListener { v, has -> styleTab(v, key); lift(v, has, 1.05f) }
                setOnClickListener { show(key) }
            }
            tabViews[key] = t
            tabsRow.addView(t, lin(-2, 32, this))
        }
        nav.addView(tabsRow, abs(168, 14, -2, 32, this))

        val right = row(16)
        pcDot = View(this).apply { background = dot(C.OK) }
        pcLabel = text(app.store.pcName, 12f, W.REGULAR, C.INK2)
        pcRow = row(7).apply { addView(pcDot, lin(7, 7, context)); addView(pcLabel) }
        right.addView(pcRow)
        clock = TextClock(this).apply {
            format24Hour = "HH:mm"
            format12Hour = "HH:mm"
            textSize = 13f
            setTextColor(C.INK)
            typeface = Fonts.medium
        }
        right.addView(clock)
        val gear = FrameLayout(this).apply {
            isFocusable = true
            addView(icon(R.drawable.ic_gear, 16, C.INK), FrameLayout.LayoutParams(dp(16), dp(16), Gravity.CENTER))
            setOnFocusChangeListener { v, has -> styleTab(v, "settings"); lift(v, has, 1.08f) }
            setOnClickListener { show("settings") }
        }
        tabViews["settings"] = gear
        right.addView(gear, lin(34, 34, this))
        nav.addView(right, FrameLayout.LayoutParams(-2, dp(34), Gravity.END or Gravity.TOP).apply { topMargin = dp(13); rightMargin = dp(48) })
        return nav
    }

    private fun styleTab(v: View, key: String) {
        val sel = key == tab
        val f = v.isFocused
        v.background = when {
            f -> rounded(C.INK, 99f, this)
            sel -> rounded(C.RAISED, 99f, this)
            key == "settings" -> rounded(0x1FF4F1EA, 99f, this)
            else -> null
        }
        if (v is TextView) v.setTextColor(if (f) C.DARK else if (sel) C.INK else C.MUTED)
        else ((v as ViewGroup).getChildAt(0) as ImageView).imageTintList = ColorStateList.valueOf(if (f) C.DARK else C.INK)
    }
}

fun lift(v: View, has: Boolean, scale: Float) {
    v.animate().scaleX(if (has) scale else 1f).scaleY(if (has) scale else 1f).setDuration(150).start()
}

/** Holds the rows: lays them out at their full height (they slide up inside it) and shows only its own box. */
class Viewport(ctx: android.content.Context) : FrameLayout(ctx) {
    override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
        val w = MeasureSpec.getSize(widthMeasureSpec)
        setMeasuredDimension(w, MeasureSpec.getSize(heightMeasureSpec))
        for (i in 0 until childCount) getChildAt(i).measure(MeasureSpec.makeMeasureSpec(w, MeasureSpec.EXACTLY), MeasureSpec.makeMeasureSpec(0, MeasureSpec.UNSPECIFIED))
    }
}

abstract class Page(val home: HomeActivity) {
    abstract val view: View
    abstract fun focusFirst()
    open fun refresh() {}
    /** Back on the remote: true when the page used it (scrolled back to the top, …). */
    open fun back(): Boolean = false
}

// ---- Things the library screens do --------------------------------------------------------------------------------

object Acts {
    fun openFolder(screen: Screen, f: Folder) {
        screen.startActivity(Intent(screen, SeriesActivity::class.java).putExtra("folder", f.key))
    }

    fun removeFromContinue(screen: Screen, v: Video) {
        screen.scope.launch {
            runCatching { screen.app.api.removeResume(v.id) }
            screen.reload(0)
        }
    }

    fun setWatched(screen: Screen, v: Video, watched: Boolean) {
        screen.scope.launch {
            val ok = runCatching {
                if (watched) screen.app.api.saveResume(v.id, v.dur, v.dur, true) else screen.app.api.removeResume(v.id)
            }.isSuccess
            if (ok) Toast.makeText(screen, if (watched) "Đã đánh dấu đã xem" else "Đã bỏ đánh dấu đã xem", Toast.LENGTH_SHORT).show()
            screen.reload(0)
        }
    }

    /** Giữ OK on a video card. */
    fun videoMenu(screen: Screen, v: Video) {
        val lib = screen.app.library
        val f = lib.folderOf(v)
        val opts = ArrayList<Pair<String, () -> Unit>>()
        val danger = HashSet<Int>()
        val sub: String
        if (v.inProgress) {
            val r = v.resume!!
            sub = listOf(Say.left(v.dur - r.position), listOf(Say.where(r.device), Say.ago(r.updatedAt)).filter { it.isNotEmpty() }.joinToString(" ")).filter { it.isNotEmpty() }.joinToString(" · ")
            opts += "Phát tiếp" to { Play.start(screen, v) }
            opts += "Xem từ đầu" to { Play.start(screen, v, fromStart = true) }
            danger += opts.size
            opts += "Xoá khỏi Xem tiếp" to { removeFromContinue(screen, v) }
        } else {
            sub = listOf(if (v.dur > 0) Say.clock(v.dur) else "", v.format).filter { it.isNotEmpty() }.joinToString(" · ")
            opts += "Phát" to { Play.start(screen, v, fromStart = true) }
            opts += (if (v.watched) "Đánh dấu chưa xem" else "Đánh dấu đã xem") to { setWatched(screen, v, !v.watched) }
        }
        if (f != null && !f.loose && screen !is SeriesActivity) opts += "Mở thư mục ${f.name}" to { openFolder(screen, f) }
        screen.showMenu(lib.cardTitle(v), sub, opts, danger)
    }

    /** Giữ OK on a folder card. */
    fun folderMenu(screen: Screen, f: Folder) {
        val next = f.next() ?: return
        val first = f.videos.first()
        val opts = ArrayList<Pair<String, () -> Unit>>()
        opts += (if (f.current != null) "Phát tiếp · Tập ${f.episode(next)}" else "Phát · Tập ${f.episode(next)}") to { Play.start(screen, next) }
        opts += "Xem từ đầu · Tập 1" to { Play.start(screen, first, fromStart = true) }
        opts += "Xem các tập" to { openFolder(screen, f) }
        screen.showMenu(f.name, f.meta(), opts)
    }

    fun fraction(v: Video): Float = if (v.dur > 0 && v.resume != null) (v.resume.position / v.dur).toFloat() else 0f
}

// ---- Trang chủ ---------------------------------------------------------------------------------------------------

class HomePage(home: HomeActivity) : Page(home) {
    private val ctx = home
    override val view = FrameLayout(ctx)

    private sealed class Item {
        abstract val key: String
        data class V(val v: Video, val row: String) : Item() { override val key get() = "v:" + v.id }
        data class F(val f: Folder) : Item() { override val key get() = "f:" + f.key }
    }

    private class Row(val title: String, val view: View, val list: RecyclerView, val cells: Cells<Item>)

    private class Holder(val pic: FrameLayout, val img: ImageView, val bar: Bar, val badge: TextView, val title: TextView, val meta: TextView,
                         val grid: View? = null, val quad: List<ImageView> = emptyList()) {
        var item: Item? = null
    }

    private val heroImg = ImageView(ctx).apply { scaleType = ImageView.ScaleType.CENTER_CROP }
    private val heroBox = FrameLayout(ctx)
    private lateinit var heroText: LinearLayout
    private val label = ctx.text("", 10f, W.SEMIBOLD, C.MUTED).apply { letterSpacing = 0.1f }
    private val title = ctx.text("", 26f, W.SEMIBOLD)
    private val sub = ctx.text("", 13f, W.REGULAR, C.INK2)
    private val meta = ctx.text("", 12f, W.REGULAR, C.MUTED)
    private val subBadge = ctx.text("", 10f, W.SEMIBOLD, C.INK2).apply {
        background = rounded(Color.TRANSPARENT, 5f, ctx, 0x73F4F1EA, 1f)
        setPadding(dp(6), dp(2), dp(6), dp(2))
    }
    private val bar = Bar(ctx, 0x33F4F1EA, 2f)
    private val hintBox = FrameLayout(ctx)
    private val viewport = Viewport(ctx)
    private val column = ctx.col(4)
    private val rows = ArrayList<Row>()
    private var rowIndex = 0

    private val watch = ViewTreeObserver.OnGlobalFocusChangeListener { _, now -> slideTo(now) }

    init {
        // In its own box: the entrance zooms the picture from 1.08 without spilling past the fades.
        heroBox.addView(heroImg, FrameLayout.LayoutParams(-1, -1))
        view.addView(heroBox, abs(400, 0, 560, 315, ctx))
        // Fades so the picture melts into the page: from the left, from the bottom, and under the nav bar.
        view.addView(View(ctx).apply { background = GradientDrawable(GradientDrawable.Orientation.LEFT_RIGHT, intArrayOf(C.GROUND, 0x000E0C12)) }, abs(400, 0, 300, 315, ctx))
        view.addView(View(ctx).apply { background = GradientDrawable(GradientDrawable.Orientation.TOP_BOTTOM, intArrayOf(0x000E0C12, C.GROUND)) }, abs(400, 165, 560, 150, ctx))
        view.addView(View(ctx).apply { background = GradientDrawable(GradientDrawable.Orientation.TOP_BOTTOM, intArrayOf(0xCC0E0C12.toInt(), 0x000E0C12)) }, abs(400, 0, 560, 80, ctx))
        heroText = ctx.col().apply {
            addView(label)
            addView(title, lin(-1, -2, ctx).margins(ctx, t = 8))
            addView(sub, lin(-1, -2, ctx).margins(ctx, t = 7))
            addView(ctx.row(10).apply { addView(meta); addView(subBadge) }, lin(-1, -2, ctx).margins(ctx, t = 10))
            addView(bar, lin(220, 4, ctx).margins(ctx, t = 12))
            addView(hintBox, lin(-2, -2, ctx).margins(ctx, t = 12))
        }
        view.addView(heroText, abs(48, 76, 480, -2, ctx))
        column.clipChildren = false
        viewport.addView(column, FrameLayout.LayoutParams(-1, -2))
        view.addView(viewport, abs(0, 232, -1, 308, ctx))
        view.addOnAttachStateChangeListener(object : View.OnAttachStateChangeListener {
            override fun onViewAttachedToWindow(v: View) = v.viewTreeObserver.addOnGlobalFocusChangeListener(watch)
            override fun onViewDetachedFromWindow(v: View) = v.viewTreeObserver.removeOnGlobalFocusChangeListener(watch)
        })
        build()
    }

    private fun sections(): List<Pair<String, List<Item>>> {
        val lib = home.app.library
        val out = ArrayList<Pair<String, List<Item>>>()
        lib.continueWatching.takeIf { it.isNotEmpty() }?.let { list -> out += "Xem tiếp" to list.map { Item.V(it, "continue") } }
        lib.folders.takeIf { it.isNotEmpty() }?.let { list ->
            out += "Thư mục" to list.sortedWith(compareByDescending<Folder> { it.lastWatched }.thenByDescending { it.updatedAt }).map { Item.F(it) }
        }
        lib.recent.takeIf { it.isNotEmpty() }?.let { list -> out += "Mới thêm" to list.map { Item.V(it, "recent") } }
        lib.loose?.let { f -> out += "Video lẻ" to f.videos.map { Item.V(it, "loose") } }
        return out
    }

    private fun build() {
        val data = sections()
        if (data.map { it.first } == rows.map { it.title }) {
            // Same rows: new data in place, the focused card keeps its focus (stable ids).
            data.forEachIndexed { i, (_, items) -> rows[i].cells.update(items) }
            (column.findFocus()?.let { holderOf(it) }?.item)?.let { focused -> findItem(focused.key)?.let { hero(it) } }
            if (data.isEmpty()) empty()
            return
        }
        val hadFocus = view.findFocus() != null
        column.removeAllViews()
        rows.clear()
        for ((t, items) in data) rows += makeRow(t, items)
        column.translationY = 0f
        rowIndex = 0
        if (data.isEmpty()) empty() else hero(data[0].second[0])
        if (hadFocus) view.post { focusFirst() }
    }

    private fun findItem(key: String): Item? = rows.asSequence().flatMap { it.cells.items.asSequence() }.firstOrNull { it.key == key }

    override fun refresh() = build()

    /**
     * Entrance under the splash's opening ring (board 0b, times from the start of the flight): the big picture
     * settles from 1.08, the words rise one after another, the bar fills, then the first two rows card by card.
     */
    fun intro() {
        heroImg.pivotX = ctx.dp(560) * .7f
        heroImg.pivotY = ctx.dp(315) * .3f
        heroImg.scaleX = 1.08f
        heroImg.scaleY = 1.08f
        heroImg.animate().scaleX(1f).scaleY(1f).setStartDelay(450).setDuration(800).setInterpolator(Ease.zoom).start()
        for (i in 0 until heroText.childCount) heroText.getChildAt(i).rise(600L + i * 50L)
        if (bar.visibility == View.VISIBLE) {
            val target = bar.fraction
            bar.fraction = 0f
            android.animation.ValueAnimator.ofFloat(0f, target).apply {
                startDelay = 900
                duration = 450
                interpolator = Ease.fill
                addUpdateListener { bar.fraction = it.animatedValue as Float }
            }.start()
        }
        rows.take(2).forEachIndexed { r, row ->
            val start = if (r == 0) 800L else 950L
            (row.view as? ViewGroup)?.getChildAt(0)?.rise(start)
            for (i in 0 until row.list.childCount) row.list.getChildAt(i).rise(start + 50L + i * 50L)
        }
    }

    override fun focusFirst() {
        val r = rows.firstOrNull() ?: return home.focusTab()
        r.list.scrollToPosition(0)
        r.list.post { r.list.getChildAt(0)?.requestFocus() ?: home.focusTab() }
    }

    /** Back: first to the start of the first row, then out of the app. */
    override fun back(): Boolean {
        val first = rows.firstOrNull() ?: return false
        if (column.findFocus() == null) return false
        if (rowIndex == 0 && first.list.layoutManager?.findViewByPosition(0)?.isFocused == true) return false
        focusFirst()
        return true
    }

    private fun slideTo(now: View?) {
        var v: View? = now ?: return
        while (v != null && v.parent !== column) v = v.parent as? View
        if (v == null) return
        rowIndex = column.indexOfChild(v)
        column.animate().translationY(-v.top.toFloat()).setDuration(220).start()
    }

    private fun empty() {
        val lib = home.app.library
        label.text = "THƯ VIỆN TRÊN ${home.app.store.pcName.uppercase()}"
        title.text = if (lib.rootName.isEmpty()) "Chưa mở thư mục nào" else "Thư mục chưa có video"
        sub.text = if (lib.rootName.isEmpty()) "Mở một thư mục video trong ViSUBLY trên máy tính, TV tự cập nhật." else "${lib.rootName} chưa có video nào. Thêm video vào thư mục trên máy tính, TV tự cập nhật."
        sub.maxLines = 3
        meta.text = ""
        subBadge.visibility = View.GONE
        bar.visibility = View.GONE
        hintBox.removeAllViews()
        heroImg.setImageDrawable(null)
    }

    private fun makeRow(t: String, items: List<Item>): Row {
        val r = ctx.col()
        r.clipChildren = false
        r.addView(ctx.text(t, 13f, W.SEMIBOLD, C.INK2), lin(-2, -2, ctx).margins(ctx, l = 48))
        val list = ctx.recycler(true, ctx.dp(48))
        list.setPadding(ctx.dp(48), ctx.dp(10), ctx.dp(48), ctx.dp(12))
        val folders = items.firstOrNull() is Item.F
        val cells = Cells(items, { it.key }, { if (folders) folderCell() else videoCell() }, { v, item, _ -> bind(v, item) })
        list.adapter = cells
        r.addView(list, lin(-1, -2, ctx))
        column.addView(r, lin(-1, -2, ctx))
        return Row(t, r, list, cells)
    }

    private fun holderOf(v: View): Holder? {
        var x: View? = v
        while (x != null) { (x.tag as? Holder)?.let { return it }; x = x.parent as? View }
        return null
    }

    private fun videoCell(): View {
        val cell = ctx.col()
        val (pic, img) = ctx.picture("")
        val bar = Bar(ctx)
        pic.addView(bar, FrameLayout.LayoutParams(-1, ctx.dp(3), Gravity.BOTTOM))
        val badge = ctx.badge("")
        pic.addView(badge, FrameLayout.LayoutParams(-2, -2, Gravity.TOP or Gravity.START).apply { leftMargin = ctx.dp(7); topMargin = ctx.dp(7) })
        cell.addView(pic, lin(200, 112, ctx))
        val t = ctx.text("", 12f, W.MEDIUM)
        val m = ctx.text("", 10f, W.REGULAR, C.MUTED)
        cell.addView(t, lin(200, -2, ctx).margins(ctx, t = 9))
        cell.addView(m, lin(200, -2, ctx).margins(ctx, t = 4))
        val h = Holder(pic, img, bar, badge, t, m)
        cell.tag = h
        cell.layoutParams = RecyclerView.LayoutParams(ctx.dp(200), -2).apply { rightMargin = ctx.dp(16) }
        cell.cardFocus(pic) { has -> if (has) h.item?.let { hero(it) } }
        cell.setOnClickListener { activate(h.item) }
        cell.setOnLongClickListener { hold(h.item); true }
        return cell
    }

    private fun folderCell(): View {
        val cell = ctx.col()
        // A second card peeking above the picture: this is a folder, not one video.
        val stack = FrameLayout(ctx)
        stack.addView(View(ctx).apply { background = rounded(C.RAISED2, 9f, ctx) }, abs(10, 0, 130, 20, ctx))
        val (pic, img) = ctx.picture("")
        val quad = List(4) { ImageView(ctx).apply { scaleType = ImageView.ScaleType.CENTER_CROP } }
        val grid = ctx.col(2).apply {
            for (rowN in 0 until 2) addView(ctx.row(2, center = false).apply {
                for (c in 0 until 2) addView(quad[rowN * 2 + c], lin(0, -1, ctx, 1f))
            }, lin(-1, 0, ctx, 1f))
        }
        pic.addView(grid, FrameLayout.LayoutParams(-1, -1))
        val bar = Bar(ctx)
        pic.addView(bar, FrameLayout.LayoutParams(-1, ctx.dp(3), Gravity.BOTTOM))
        val badge = ctx.badge("", C.LIME)
        pic.addView(badge, FrameLayout.LayoutParams(-2, -2, Gravity.TOP or Gravity.END).apply { rightMargin = ctx.dp(7); topMargin = ctx.dp(7) })
        stack.addView(pic, abs(0, 5, 150, 107, ctx))
        cell.addView(stack, lin(150, 112, ctx))
        val t = ctx.text("", 12f, W.MEDIUM)
        val m = ctx.text("", 10f, W.REGULAR, C.MUTED)
        cell.addView(t, lin(150, -2, ctx).margins(ctx, t = 9))
        cell.addView(m, lin(150, -2, ctx).margins(ctx, t = 4))
        val h = Holder(pic, img, bar, badge, t, m, grid, quad)
        cell.tag = h
        cell.layoutParams = RecyclerView.LayoutParams(ctx.dp(150), -2).apply { rightMargin = ctx.dp(16) }
        cell.cardFocus(pic, radiusDp = 11f) { has -> if (has) h.item?.let { hero(it) } }
        cell.setOnClickListener { activate(h.item) }
        cell.setOnLongClickListener { hold(h.item); true }
        return cell
    }

    private fun bind(cell: View, item: Item) {
        val h = cell.tag as Holder
        h.item = item
        val images = home.app.images
        when (item) {
            is Item.V -> {
                val v = item.v
                h.pic.background = rounded(C.tone(v.id), 11f, ctx)
                images.into(h.img, v.id, ctx.dp(200))
                h.bar.visibility = if (v.inProgress) View.VISIBLE else View.GONE
                h.bar.fraction = Acts.fraction(v)
                val lang = Say.langBadge(v.subs)
                h.badge.text = lang
                h.badge.visibility = if (lang.isEmpty()) View.GONE else View.VISIBLE
                h.title.text = if (item.row == "loose") v.title else home.app.library.cardTitle(v)
                h.meta.text = when {
                    v.inProgress -> Say.left(v.dur - v.resume!!.position)
                    v.watched -> "Đã xem"
                    item.row == "recent" -> listOf(Say.ago(v.modifiedAt).replaceFirstChar { it.uppercase() }, if (v.dur > 0) Say.clock(v.dur) else "").filter { it.isNotEmpty() }.joinToString(" · ")
                    v.dur > 0 -> Say.clock(v.dur)
                    else -> Say.size(v.size)
                }
            }
            is Item.F -> {
                val f = item.f
                h.pic.background = rounded(C.tone(f.key), 11f, ctx)
                val four = f.videos.size >= 4
                h.grid?.visibility = if (four) View.VISIBLE else View.GONE
                h.img.visibility = if (four) View.GONE else View.VISIBLE
                if (four) {
                    val picks = f.videos.take(4)
                    h.quad.forEachIndexed { i, iv -> iv.setBackgroundColor(C.tone(picks[i].id)); images.into(iv, picks[i].id, ctx.dp(75)) }
                } else {
                    (f.next() ?: f.videos.first()).let { images.into(h.img, it.id, ctx.dp(150)) }
                }
                h.bar.visibility = if (f.watchedCount > 0) View.VISIBLE else View.GONE
                h.bar.fraction = f.watchedCount.toFloat() / f.videos.size
                h.badge.text = if (f.newCount > 0) "${f.newCount} mới" else ""
                h.badge.visibility = if (f.newCount > 0) View.VISIBLE else View.GONE
                h.title.text = f.name
                h.meta.text = f.meta()
            }
        }
    }

    private fun hero(item: Item) {
        val lib = home.app.library
        val images = home.app.images
        sub.maxLines = 1
        hintBox.removeAllViews()
        when (item) {
            is Item.V -> {
                val v = item.v
                val f = lib.folderOf(v)
                val r = v.resume
                label.text = when {
                    v.inProgress -> "XEM TIẾP · " + listOf("xem " + Say.where(r!!.device), Say.ago(r.updatedAt)).filter { it.isNotBlank() && it != "xem " }.joinToString(" ")
                    item.row == "recent" -> "MỚI THÊM · " + Say.ago(v.modifiedAt)
                    v.watched -> "ĐÃ XEM"
                    f == null || f.loose -> "VIDEO LẺ"
                    else -> "THƯ MỤC " + f.name.uppercase()
                }
                if (f != null && !f.loose) {
                    title.text = f.name
                    sub.text = Say.episode(f.episode(v), v.title, f.name)
                    sub.visibility = View.VISIBLE
                } else {
                    title.text = v.title
                    sub.visibility = View.GONE
                }
                meta.text = listOf(
                    if (v.inProgress) Say.left(v.dur - r!!.position) else "",
                    if (v.dur > 0) Say.clock(v.dur) else "",
                    v.format
                ).filter { it.isNotEmpty() }.joinToString(" · ")
                val lang = Say.langBadge(v.subs)
                subBadge.text = if (lang.isNotEmpty()) "Phụ đề $lang" else "Phụ đề"
                subBadge.visibility = if (lang.isNotEmpty() || v.sub) View.VISIBLE else View.GONE
                bar.visibility = if (v.inProgress) View.VISIBLE else View.GONE
                bar.fraction = Acts.fraction(v)
                hintBox.addView(if (v.inProgress) ctx.hints("OK" to "Phát tiếp", "Giữ OK" to "Từ đầu · xoá khỏi Xem tiếp") else ctx.hints("OK" to "Phát", "Giữ OK" to "Thêm lựa chọn"))
                images.into(heroImg, v.id, ctx.dp(560), large = true)
            }
            is Item.F -> {
                val f = item.f
                val next = f.next()
                label.text = "THƯ MỤC · ${f.videos.size} VIDEO"
                title.text = f.name
                sub.visibility = if (next != null) View.VISIBLE else View.GONE
                if (next != null) sub.text = Say.episode(f.episode(next), next.title, f.name).let { if (f.current != null) "Đang xem " + it.replaceFirstChar { c -> c.lowercase() } else it }
                meta.text = listOf(f.meta(), Say.size(f.bytes)).joinToString(" · ")
                subBadge.visibility = View.GONE
                bar.visibility = if (f.watchedCount > 0) View.VISIBLE else View.GONE
                bar.fraction = f.watchedCount.toFloat() / f.videos.size.coerceAtLeast(1)
                hintBox.addView(ctx.hints("OK" to "Xem các tập", "Giữ OK" to if (f.current != null) "Phát tiếp" else "Phát"))
                next?.let { images.into(heroImg, it.id, ctx.dp(560), large = true) } ?: heroImg.setImageDrawable(null)
            }
        }
    }

    private fun activate(item: Item?) {
        when (item) {
            is Item.V -> Play.start(home, item.v)
            is Item.F -> Acts.openFolder(home, item.f)
            null -> {}
        }
    }

    private fun hold(item: Item?) {
        when (item) {
            is Item.V -> Acts.videoMenu(home, item.v)
            is Item.F -> Acts.folderMenu(home, item.f)
            null -> {}
        }
    }
}

// ---- Thư mục -----------------------------------------------------------------------------------------------------

class FoldersPage(home: HomeActivity) : Page(home) {
    private val ctx = home
    override val view = FrameLayout(ctx)
    private var sort = "new"
    private val chips = LinkedHashMap<String, TextView>()
    private val count = ctx.text("", 11f, W.REGULAR, C.MUTED)
    private val emptyText = ctx.text("", 13f, W.REGULAR, C.INK2, 0)
    private val grid = RecyclerView(ctx).apply {
        layoutManager = GridLayoutManager(ctx, 5)
        clipChildren = false
        clipToPadding = false
        itemAnimator = null
        setPadding(dp(40), dp(8), dp(40), dp(40))
    }
    private val cells = Cells<Folder>(emptyList(), { "f:" + it.key }, { cell() }, { v, f, _ -> bind(v, f) })

    private class Holder(val pic: FrameLayout, val img: ImageView, val grid: View, val quad: List<ImageView>, val bar: Bar, val badge: TextView, val name: TextView, val meta: TextView) {
        var folder: Folder? = null
    }

    init {
        val chipRow = ctx.row(8)
        for ((k, label) in listOf("new" to "Mới cập nhật", "watching" to "Đang xem dở", "name" to "Tên A–Z")) {
            val c = ctx.text(label, 12f, W.MEDIUM, C.MUTED).apply {
                gravity = Gravity.CENTER
                setPadding(dp(14), 0, dp(14), 0)
                isFocusable = true
                setOnFocusChangeListener { v, has -> styleChip(this, k); lift(v, has, 1.05f) }
                setOnClickListener {
                    sort = k
                    chips.forEach { (kk, cc) -> styleChip(cc, kk) }
                    cells.update(sorted())
                    grid.scrollToPosition(0)
                }
            }
            chips[k] = c
            styleChip(c, k)
            chipRow.addView(c, lin(-2, 30, ctx))
        }
        // 6 dp of room around the chips: a focused chip grows 5 % and the page would cut its round ends off
        chipRow.setPadding(ctx.dp(6), ctx.dp(6), ctx.dp(6), ctx.dp(6))
        view.addView(chipRow, abs(42, 68, -2, 42, ctx))
        view.addView(count, FrameLayout.LayoutParams(-2, -2, Gravity.END or Gravity.TOP).apply { topMargin = ctx.dp(82); rightMargin = ctx.dp(48) })
        grid.adapter = cells
        view.addView(grid, abs(0, 114, -1, 426, ctx))
        view.addView(emptyText, abs(48, 140, 600, -2, ctx))
        refresh()
    }

    private fun styleChip(c: TextView, k: String) {
        val f = c.isFocused
        val sel = k == sort
        c.background = when {
            f -> rounded(C.INK, 99f, ctx)
            sel -> rounded(C.RAISED2, 99f, ctx)
            else -> rounded(Color.TRANSPARENT, 99f, ctx, C.LINE2, 1f)
        }
        c.setTextColor(if (f) C.DARK else if (sel) C.INK else C.MUTED)
    }

    private fun sorted(): List<Folder> {
        val lib = home.app.library
        val list = when (sort) {
            "watching" -> lib.folders.sortedWith(compareByDescending<Folder> { if (it.current != null) 1 else 0 }.thenByDescending { it.lastWatched }.thenByDescending { it.updatedAt })
            "name" -> lib.folders.sortedWith { a, b -> Library.natural(a.name, b.name) }
            else -> lib.folders
        }
        return list + listOfNotNull(lib.loose)
    }

    override fun refresh() {
        val lib = home.app.library
        val list = sorted()
        cells.update(list)
        count.text = "${lib.folders.size} thư mục · ${"%,d".format(lib.videos.size).replace(',', '.')} video"
        emptyText.text = when {
            list.isNotEmpty() -> ""
            lib.rootName.isEmpty() -> "Trên máy tính chưa mở thư mục video nào. Mở một thư mục trong ViSUBLY, TV tự cập nhật."
            else -> "${lib.rootName} chưa có video nào."
        }
    }

    override fun focusFirst() {
        if (cells.itemCount == 0) { chips[sort]?.requestFocus(); return }
        grid.scrollToPosition(0)
        grid.post { grid.getChildAt(0)?.requestFocus() ?: chips[sort]?.requestFocus() }
    }

    override fun back(): Boolean {
        val lm = grid.layoutManager as GridLayoutManager
        val focusedInGrid = grid.findFocus() != null
        if (focusedInGrid && lm.findFirstCompletelyVisibleItemPosition() > 0) { focusFirst(); return true }
        return false
    }

    private fun cell(): View {
        val cell = ctx.col()
        cell.setPadding(ctx.dp(8), ctx.dp(6), ctx.dp(8), ctx.dp(12))
        val pic = Ratio(ctx).apply { clipToOutline = true }
        val img = ImageView(ctx).apply { scaleType = ImageView.ScaleType.CENTER_CROP }
        pic.addView(img, FrameLayout.LayoutParams(-1, -1))
        val quad = List(4) { ImageView(ctx).apply { scaleType = ImageView.ScaleType.CENTER_CROP } }
        val g = ctx.col(2).apply {
            for (r in 0 until 2) addView(ctx.row(2, center = false).apply {
                for (c in 0 until 2) addView(quad[r * 2 + c], lin(0, -1, ctx, 1f))
            }, lin(-1, 0, ctx, 1f))
        }
        pic.addView(g, FrameLayout.LayoutParams(-1, -1))
        val bar = Bar(ctx)
        pic.addView(bar, FrameLayout.LayoutParams(-1, ctx.dp(3), Gravity.BOTTOM))
        val badge = ctx.badge("", C.LIME)
        pic.addView(badge, FrameLayout.LayoutParams(-2, -2, Gravity.TOP or Gravity.END).apply { rightMargin = ctx.dp(6); topMargin = ctx.dp(6) })
        cell.addView(pic, lin(-1, -2, ctx))
        val name = ctx.text("", 12f, W.MEDIUM)
        val meta = ctx.text("", 10f, W.REGULAR, C.MUTED)
        cell.addView(name, lin(-1, -2, ctx).margins(ctx, t = 9))
        cell.addView(meta, lin(-1, -2, ctx).margins(ctx, t = 4))
        val h = Holder(pic, img, g, quad, bar, badge, name, meta)
        cell.tag = h
        cell.layoutParams = RecyclerView.LayoutParams(-1, -2)
        cell.cardFocus(pic)
        cell.setOnClickListener { h.folder?.let { Acts.openFolder(home, it) } }
        cell.setOnLongClickListener { h.folder?.let { Acts.folderMenu(home, it) }; true }
        return cell
    }

    private fun bind(cell: View, f: Folder) {
        val h = cell.tag as Holder
        h.folder = f
        val images = home.app.images
        h.pic.background = rounded(C.tone(f.key), 10f, ctx)
        val four = f.videos.size >= 4
        h.grid.visibility = if (four) View.VISIBLE else View.GONE
        h.img.visibility = if (four) View.GONE else View.VISIBLE
        if (four) {
            val picks = f.videos.take(4)
            h.quad.forEachIndexed { i, iv -> iv.setBackgroundColor(C.tone(picks[i].id)); images.into(iv, picks[i].id, ctx.dp(80)) }
        } else (f.next() ?: f.videos.firstOrNull())?.let { images.into(h.img, it.id, ctx.dp(160)) }
        h.bar.visibility = if (f.watchedCount > 0) View.VISIBLE else View.GONE
        h.bar.fraction = f.watchedCount.toFloat() / f.videos.size.coerceAtLeast(1)
        h.badge.text = if (f.newCount > 0) "${f.newCount} mới" else ""
        h.badge.visibility = if (f.newCount > 0) View.VISIBLE else View.GONE
        h.name.text = f.name
        h.meta.text = f.meta()
    }
}

// ---- Cài đặt -----------------------------------------------------------------------------------------------------

class SettingsPage(home: HomeActivity) : Page(home) {
    private val ctx = home
    override val view = FrameLayout(ctx)
    private val menu = ctx.col(4)
    /** ◀ out of the right side always lands on the open section, not on whichever item is nearest (that would open it). */
    private val pane = object : FrameLayout(ctx) {
        override fun focusSearch(focused: View?, direction: Int): View? {
            val next = super.focusSearch(focused, direction)
            if (direction != View.FOCUS_LEFT) return next
            var p: Any? = next?.parent
            while (p != null) { if (p === this) return next; p = (p as? View)?.parent }
            return items[section] ?: next
        }
    }
    private var section = ""
    private val items = LinkedHashMap<String, TextView>()
    private val prefs = home.app.prefs
    private val store = home.app.store

    init {
        // focused rows grow a little: no parent may cut their rounded corners off
        view.clipChildren = false
        pane.clipChildren = false
        view.addView(ctx.text("Cài đặt", 22f, W.SEMIBOLD), abs(48, 76, -2, -2, ctx))
        for ((k, label) in listOf("pc" to "Máy tính", "subs" to "Phụ đề", "play" to "Phát video", "encode" to "Khi PC phải chuyển mã", "about" to "Giới thiệu")) {
            val t = ctx.text(label, 13f, W.MEDIUM, C.MUTED).apply {
                gravity = Gravity.CENTER_VERTICAL
                setPadding(dp(14), 0, dp(14), 0)
                isFocusable = true
                setOnFocusChangeListener { v, has ->
                    if (has) open(k)
                    styleItem(this, k)
                    lift(v, has, 1.03f)
                }
                // Android's nearest-item search sends ▶ to the "Trang chủ" tab (it sits closer than the pane's
                // first item) and ▲ from the top to "Trang chủ" too: steer both by hand.
                setOnKeyListener { _, code, e ->
                    if (e.action != android.view.KeyEvent.ACTION_DOWN) return@setOnKeyListener false
                    when (code) {
                        android.view.KeyEvent.KEYCODE_DPAD_RIGHT -> { pane.requestFocus(View.FOCUS_RIGHT); true }
                        android.view.KeyEvent.KEYCODE_DPAD_UP -> if (k == "pc") { home.focusTab(); true } else false
                        else -> false
                    }
                }
            }
            items[k] = t
            menu.addView(t, lin(-1, 38, ctx))
        }
        view.addView(menu, abs(40, 118, 220, -2, ctx))
        view.addView(View(ctx).apply { setBackgroundColor(C.LINE) }, abs(278, 118, 1, 380, ctx))
        view.addView(pane, abs(300, 118, 612, 410, ctx))
        open("pc")
    }

    override fun focusFirst() { items[section.ifEmpty { "pc" }]?.requestFocus() }

    override fun back(): Boolean {
        if (pane.findFocus() != null) { items[section]?.requestFocus(); return true }
        return false
    }

    private fun styleItem(t: TextView, k: String) {
        val f = t.isFocused
        val sel = k == section
        t.background = when { f -> rounded(C.INK, 10f, ctx); sel -> rounded(C.RAISED, 10f, ctx); else -> null }
        t.setTextColor(if (f) C.DARK else if (sel) C.INK else C.MUTED)
    }

    private fun open(k: String) {
        if (k == section) return
        section = k
        items.forEach { (kk, t) -> styleItem(t, kk) }
        pane.removeAllViews()
        val c = ctx.col(10)
        when (k) {
            "pc" -> pcSection(c)
            "subs" -> subsSection(c)
            "play" -> playSection(c)
            "encode" -> encodeSection(c)
            else -> aboutSection(c)
        }
        pane.addView(c, FrameLayout.LayoutParams(-1, -2))
    }

    private fun pcSection(c: LinearLayout) {
        val api = home.app.api
        c.addView(ctx.row(14).apply {
            background = rounded(C.SURFACE, 12f, ctx)
            setPadding(dp(16), 0, dp(16), 0)
            addView(FrameLayout(ctx).apply {
                background = rounded(C.RAISED, 10f, ctx)
                addView(ctx.icon(R.drawable.ic_monitor, 20, C.INK2), FrameLayout.LayoutParams(dp(20), dp(20), Gravity.CENTER))
            }, lin(40, 40, ctx))
            addView(ctx.col(3).apply {
                addView(ctx.text(store.pcName, 15f, W.SEMIBOLD))
                addView(ctx.text(listOf(store.ip, if (store.version.isNotEmpty()) "ViSUBLY ${store.version}" else "", if (api.secure) "kết nối HTTPS" else "kết nối trong mạng nhà").filter { it.isNotEmpty() }.joinToString(" · "), 11f, W.REGULAR, C.MUTED))
            }, lin(0, -2, ctx, 1f))
        }, lin(-1, 66, ctx))
        val date = if (store.pairedAt > 0) java.text.SimpleDateFormat("dd/MM/yyyy", java.util.Locale.US).format(java.util.Date(store.pairedAt)) else ""
        c.addView(ctx.text("Ghép nối $date · không tự gỡ. Vị trí đang xem lưu trên máy tính, dùng chung với PC và điện thoại.", 11f, W.REGULAR, C.MUTED, 0).apply { setLineSpacing(dp(4).toFloat(), 1f) })
        c.addView(ctx.row(10).apply {
            addView(ctx.button("Ghép PC khác") { home.startActivity(Intent(home, FindActivity::class.java)) })
            addView(ctx.button("Huỷ ghép nối", danger = true) {
                home.showMenu("Huỷ ghép nối với ${store.pcName}?", "TV quên máy tính này. Trên PC, gỡ TV ở Cài đặt › Remote nếu muốn.",
                    listOf("Huỷ ghép nối" to {
                        store.clear()
                        home.startActivity(Intent(home, FindActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK))
                        home.finish()
                    }, "Không" to {}), danger = setOf(0))
            })
        }, lin(-2, -2, ctx).margins(ctx, t = 6))
    }

    private fun subsSection(c: LinearLayout) {
        val sample = ctx.text("Phụ đề trông như thế này", 18f, W.MEDIUM, Color.WHITE)
        fun styleSample() {
            sample.textSize = when (prefs.subSize) { "Nhỏ" -> 14f; "Lớn" -> 22f; "Rất lớn" -> 26f; else -> 18f }
            sample.background = when (prefs.subBack) { "Đặc" -> rounded(Color.BLACK, 4f, ctx); "Không" -> null; else -> rounded(0x99000000.toInt(), 4f, ctx) }
            sample.setShadowLayer(if (prefs.subBack == "Không") ctx.dp(3).toFloat() else 0f, 0f, ctx.dp(1).toFloat(), Color.BLACK)
            sample.setPadding(ctx.dp(8), ctx.dp(3), ctx.dp(8), ctx.dp(3))
        }
        c.addView(option("Cỡ chữ", listOf("Nhỏ", "Vừa", "Lớn", "Rất lớn"), { prefs.subSize }, { prefs.subSize = it; styleSample() }))
        c.addView(option("Nền chữ", listOf("Không", "Mờ", "Đặc"), { prefs.subBack }, { prefs.subBack = it; styleSample() }))
        c.addView(option("Tự bật phụ đề", listOf("Tiếng Việt", "English", "Tắt"), { prefs.subLang }, { prefs.subLang = it }))
        val preview = FrameLayout(ctx).apply { background = rounded(C.tone("preview"), 10f, ctx) }
        preview.addView(sample, FrameLayout.LayoutParams(-2, -2, Gravity.CENTER_HORIZONTAL or Gravity.BOTTOM).apply { bottomMargin = ctx.dp(14) })
        c.addView(preview, lin(-1, 110, ctx).margins(ctx, t = 4))
        styleSample()
    }

    private fun playSection(c: LinearLayout) {
        c.addView(switch("Tự sang tập sau", { prefs.autoNext }, { prefs.autoNext = it }))
        c.addView(option("Đếm ngược trước tập sau", listOf("5 giây", "10 giây", "15 giây"), { prefs.countdown }, { prefs.countdown = it }))
        c.addView(option("◀ ▶ tua mỗi lần", listOf("10 giây", "30 giây"), { prefs.seekStep }, { prefs.seekStep = it }))
        c.addView(later("Bỏ qua đoạn mở đầu", "TV2"))
        c.addView(later("Âm thanh vòm qua eARC", "TV3"))
    }

    private fun encodeSection(c: LinearLayout) {
        c.addView(option("Chất lượng", listOf("Tự động", "1080p", "720p"), { prefs.quality }, { prefs.quality = it }))
        c.addView(ctx.text("Video TV đọc được thì phát thẳng từ máy tính, giữ nguyên chất lượng. Chỉ khi TV không tự giải mã được (ví dụ âm thanh DTS, Dolby Vision cũ) máy tính mới chuyển mã bằng card đồ hoạ.", 11f, W.REGULAR, C.MUTED, 0).apply { setLineSpacing(dp(4).toFloat(), 1f) }, lin(-1, -2, ctx).margins(ctx, t = 4))
        c.addView(kv("Tự động", "giữ độ phân giải gốc, tới 4K"))
        c.addView(kv("1080p", "nhẹ mạng hơn, tối đa khoảng 8 Mb/s"))
        c.addView(kv("720p", "khi Wi-Fi yếu, tối đa khoảng 4 Mb/s"))
    }

    private fun aboutSection(c: LinearLayout) {
        c.addView(kv("ViSUBLY TV", Device.version(ctx)))
        c.addView(kv("TV", home.model()))
        c.addView(kv("Android", "${android.os.Build.VERSION.RELEASE} · ${Device.bits}"))
        c.addView(kv("Giải mã hình", Device.videoList().ifEmpty { "không thấy bộ giải mã phần cứng" }))
        c.addView(kv("Máy tính", listOf(store.pcName, store.version).filter { it.isNotEmpty() }.joinToString(" · ")))
        c.addView(ctx.row(8).apply {
            addView(ctx.text("Tự cập nhật app TV", 12f, W.REGULAR, C.MUTED))
            addView(ctx.phaseTag("TV3"))
        }, lin(-1, -2, ctx).margins(ctx, t = 6))
    }

    // ---- Rows ----

    private fun option(label: String, values: List<String>, get: () -> String, set: (String) -> Unit): View {
        val r = ctx.row()
        r.setPadding(ctx.dp(16), 0, ctx.dp(16), 0)
        val l = ctx.text(label, 13f, W.MEDIUM)
        val v = ctx.text("", 13f, W.MEDIUM, C.INK2)
        fun show() { v.text = "‹   ${get()}   ›" }
        r.addView(l, lin(0, -2, ctx, 1f))
        r.addView(v)
        show()
        r.fillFocus(rounded(C.SURFACE, 10f, ctx), rounded(C.INK, 10f, ctx), listOf(l, v), listOf(C.INK, C.INK2), 1.02f)
        fun step(d: Int) {
            val i = values.indexOf(get()).coerceAtLeast(0)
            set(values[(i + d + values.size) % values.size])
            show()
        }
        r.setOnClickListener { step(1) }
        r.setOnKeyListener { _, code, e ->
            if (e.action != android.view.KeyEvent.ACTION_DOWN) false
            else when (code) {
                android.view.KeyEvent.KEYCODE_DPAD_LEFT -> { step(-1); true }
                android.view.KeyEvent.KEYCODE_DPAD_RIGHT -> { step(1); true }
                else -> false
            }
        }
        r.layoutParams = lin(-1, 46, ctx)
        return r
    }

    private fun switch(label: String, get: () -> Boolean, set: (Boolean) -> Unit): View {
        val r = ctx.row()
        r.setPadding(ctx.dp(16), 0, ctx.dp(16), 0)
        val l = ctx.text(label, 13f, W.MEDIUM)
        val v = ctx.text("", 12f, W.SEMIBOLD)
        fun show() {
            v.text = if (get()) "Bật" else "Tắt"
            v.background = rounded(if (get()) C.OK else C.RAISED2, 99f, ctx)
            v.setTextColor(if (get()) C.DARK else C.INK2)
        }
        v.setPadding(ctx.dp(12), ctx.dp(4), ctx.dp(12), ctx.dp(4))
        r.addView(l, lin(0, -2, ctx, 1f))
        r.addView(v)
        show()
        r.fillFocus(rounded(C.SURFACE, 10f, ctx), rounded(C.INK, 10f, ctx), listOf(l), listOf(C.INK), 1.02f)
        r.setOnClickListener { set(!get()); show() }
        r.layoutParams = lin(-1, 46, ctx)
        return r
    }

    private fun later(label: String, phase: String): View = ctx.row(10).apply {
        setPadding(dp(16), 0, dp(16), 0)
        background = rounded(C.SURFACE, 10f, ctx)
        alpha = 0.55f
        addView(ctx.text(label, 13f, W.MEDIUM), lin(0, -2, ctx, 1f))
        addView(ctx.phaseTag(phase))
        layoutParams = lin(-1, 46, ctx)
    }

    private fun kv(k: String, v: String): View = ctx.row(12).apply {
        addView(ctx.text(k, 12f, W.REGULAR, C.MUTED), lin(150, -2, ctx))
        addView(ctx.text(v, 12f, W.MEDIUM, C.INK, 2), lin(0, -2, ctx, 1f))
    }
}
