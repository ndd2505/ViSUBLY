package xyz.duytheegg.visubly.tv

import android.content.Context
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.Drawable
import android.graphics.drawable.GradientDrawable
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView

// The look of the TV boards (master canvas page "tv"): 960×540 dp, Be Vietnam Pro, ViSUBLY colours, lime only for
// data, white focus ring with a 1.06 lift like ViTVOS.
object C {
    const val GROUND = 0xFF0E0C12.toInt()
    const val SURFACE = 0xFF1A1620.toInt()
    const val RAISED = 0xFF241F2C.toInt()
    const val RAISED2 = 0xFF2C2636.toInt()
    const val LINE = 0xFF2F2939.toInt()
    const val LINE2 = 0xFF3A3346.toInt()
    const val INK = 0xFFF4F1EA.toInt()
    const val INK2 = 0xFFCFC8D6.toInt()
    const val INK3 = 0xFFE4DFE9.toInt()
    const val MUTED = 0xFFA9A1B3.toInt()
    const val DIM = 0xFF5D5568.toInt()
    const val LIME = 0xFFD7FF61.toInt()
    const val OK = 0xFF7FE0C0.toInt()
    const val WARN = 0xFFF5C842.toInt()
    const val DANGER = 0xFFFF7A6B.toInt()
    const val DARK = 0xFF14111A.toInt()
    const val SHADE = 0xD10E0C12.toInt() // rgba(14,12,18,.82): badges on pictures

    // Plain card colours while a picture loads or when there is none (cloud files never get one).
    private val TONES = intArrayOf(0xFF3B3150.toInt(), 0xFF4A3526.toInt(), 0xFF24403A.toInt(), 0xFF34402A.toInt(), 0xFF26354A.toInt(),
        0xFF4A2F45.toInt(), 0xFF2F3550.toInt(), 0xFF2A4046.toInt(), 0xFF403A2A.toInt())
    fun tone(key: String): Int = TONES[(key.hashCode() and 0x7fffffff) % TONES.size]
}

object Fonts {
    lateinit var regular: Typeface
    lateinit var medium: Typeface
    lateinit var semibold: Typeface
    lateinit var mono: Typeface
    lateinit var bricolage: Typeface   // the ViSUBLY wordmark (splash)
    lateinit var geistMono: Typeface   // GRAB · SUB · WATCH

    fun init(ctx: Context) {
        regular = Typeface.createFromAsset(ctx.assets, "fonts/BeVietnamPro-Regular.ttf")
        medium = Typeface.createFromAsset(ctx.assets, "fonts/BeVietnamPro-Medium.ttf")
        semibold = Typeface.createFromAsset(ctx.assets, "fonts/BeVietnamPro-SemiBold.ttf")
        mono = Typeface.MONOSPACE
        bricolage = Typeface.createFromAsset(ctx.assets, "fonts/Bricolage-ExtraBold.ttf")
        geistMono = Typeface.createFromAsset(ctx.assets, "fonts/GeistMono-SemiBold.ttf")
    }
}

enum class W { REGULAR, MEDIUM, SEMIBOLD, BOLD }

fun Context.dp(v: Number): Int = (v.toFloat() * resources.displayMetrics.density + 0.5f).toInt()
fun View.dp(v: Number): Int = context.dp(v)

fun rounded(color: Int, radiusDp: Float, ctx: Context, stroke: Int = 0, strokeDp: Float = 0f, dashed: Boolean = false): GradientDrawable =
    GradientDrawable().apply {
        setColor(color)
        cornerRadius = ctx.dp(radiusDp).toFloat()
        if (strokeDp > 0f) {
            if (dashed) setStroke(ctx.dp(strokeDp), stroke, ctx.dp(5).toFloat(), ctx.dp(4).toFloat())
            else setStroke(ctx.dp(strokeDp), stroke)
        }
    }

fun Context.text(value: CharSequence = "", size: Float = 13f, weight: W = W.REGULAR, color: Int = C.INK, lines: Int = 1): TextView =
    TextView(this).apply {
        text = value
        setTextSize(TypedValue.COMPLEX_UNIT_DIP, size)
        setTextColor(color)
        typeface = when (weight) {
            W.REGULAR -> Fonts.regular
            W.MEDIUM -> Fonts.medium
            W.SEMIBOLD -> Fonts.semibold
            W.BOLD -> Typeface.create(Fonts.semibold, Typeface.BOLD)
        }
        includeFontPadding = false
        if (lines > 0) {
            maxLines = lines
            ellipsize = TextUtils.TruncateAt.END
            if (lines == 1) isSingleLine = true
        }
    }

/** Absolute placement on the 960×540 dp board. */
fun abs(x: Number, y: Number, w: Number = -2, h: Number = -2, ctx: Context): FrameLayout.LayoutParams =
    FrameLayout.LayoutParams(size(w, ctx), size(h, ctx)).apply {
        leftMargin = ctx.dp(x)
        topMargin = ctx.dp(y)
        gravity = Gravity.TOP or Gravity.START
    }

private fun size(v: Number, ctx: Context): Int = when (v.toInt()) {
    -1 -> ViewGroup.LayoutParams.MATCH_PARENT
    -2 -> ViewGroup.LayoutParams.WRAP_CONTENT
    else -> ctx.dp(v)
}

fun lin(w: Number = -2, h: Number = -2, ctx: Context, weight: Float = 0f): LinearLayout.LayoutParams =
    LinearLayout.LayoutParams(size(w, ctx), size(h, ctx), weight)

fun LinearLayout.LayoutParams.margins(ctx: Context, l: Number = 0, t: Number = 0, r: Number = 0, b: Number = 0): LinearLayout.LayoutParams =
    apply { setMargins(ctx.dp(l), ctx.dp(t), ctx.dp(r), ctx.dp(b)) }

fun Context.row(gap: Number = 0, center: Boolean = true): LinearLayout = LinearLayout(this).apply {
    orientation = LinearLayout.HORIZONTAL
    clipChildren = false // focused items grow by 4-6 %: let them spill over (padding included)
    clipToPadding = false
    if (center) gravity = Gravity.CENTER_VERTICAL
    if (gap.toFloat() > 0f) {
        showDividers = LinearLayout.SHOW_DIVIDER_MIDDLE
        dividerDrawable = GradientDrawable().apply { setSize(dp(gap), 1); setColor(Color.TRANSPARENT) }
    }
}

fun Context.col(gap: Number = 0): LinearLayout = LinearLayout(this).apply {
    orientation = LinearLayout.VERTICAL
    clipChildren = false
    clipToPadding = false
    if (gap.toFloat() > 0f) {
        showDividers = LinearLayout.SHOW_DIVIDER_MIDDLE
        dividerDrawable = GradientDrawable().apply { setSize(1, dp(gap)); setColor(Color.TRANSPARENT) }
    }
}

/** Remote key hint: [OK] Phát tiếp. */
fun Context.keyHint(key: String, label: String): LinearLayout = row(6).apply {
    addView(text(key, 9f, W.SEMIBOLD, C.INK).apply {
        background = rounded(Color.TRANSPARENT, 5f, context, 0x73F4F1EA, 1f)
        gravity = Gravity.CENTER
        minWidth = dp(16)
        setPadding(dp(5), dp(2), dp(5), dp(2))
    })
    addView(text(label, 10f, W.REGULAR, C.MUTED))
}

fun Context.hints(vararg pairs: Pair<String, String>): LinearLayout = row(14).apply {
    for ((k, l) in pairs) addView(keyHint(k, l))
}

/** Small dashed tag for later phases: TV2, TV3. */
fun Context.phaseTag(label: String): TextView = text(label, 9f, W.SEMIBOLD, C.MUTED).apply {
    background = rounded(Color.TRANSPARENT, 99f, context, C.DIM, 1f, dashed = true)
    setPadding(dp(7), dp(2), dp(7), dp(2))
}

/** Lift + white ring on the focused card (ring drawn around `ringTarget`, usually the picture). */
fun View.cardFocus(ringTarget: View, scale: Float = 1.06f, radiusDp: Float = 11f, onFocus: ((Boolean) -> Unit)? = null) {
    isFocusable = true
    isFocusableInTouchMode = false
    val ring = rounded(Color.TRANSPARENT, radiusDp, context, C.INK, 2f)
    setOnFocusChangeListener { v, has ->
        v.animate().scaleX(if (has) scale else 1f).scaleY(if (has) scale else 1f).setDuration(150).start()
        v.translationZ = if (has) dp(6).toFloat() else 0f
        ringTarget.foreground = if (has) ring else null
        onFocus?.invoke(has)
    }
}

/** Pills and buttons: focused = light fill with dark text (TvNav .f, .btn.f). */
fun View.fillFocus(normal: Drawable?, focused: Drawable, texts: List<TextView>, normalColors: List<Int>, scale: Float = 1.05f, onFocus: ((Boolean) -> Unit)? = null) {
    isFocusable = true
    background = normal
    setOnFocusChangeListener { v, has ->
        v.background = if (has) focused else normal
        texts.forEachIndexed { i, t -> t.setTextColor(if (has) C.DARK else normalColors[i]) }
        v.animate().scaleX(if (has) scale else 1f).scaleY(if (has) scale else 1f).setDuration(150).start()
        onFocus?.invoke(has)
    }
}

/** A focusable button with a label, styled like .btn in the boards. */
fun Context.button(label: String, size: Float = 13f, heightDp: Int = 38, danger: Boolean = false, onClick: () -> Unit): TextView =
    text(label, size, W.MEDIUM, if (danger) C.DANGER else C.INK).apply {
        gravity = Gravity.CENTER_VERTICAL
        setPadding(dp(18), 0, dp(18), 0)
        minHeight = dp(heightDp)
        height = dp(heightDp)
        val normal = if (danger) rounded(Color.TRANSPARENT, 10f, context) else rounded(C.RAISED, 10f, context)
        fillFocus(normal, rounded(C.INK, 10f, context), listOf(this), listOf(if (danger) C.DANGER else C.INK))
        setOnClickListener { onClick() }
    }

/** Thin progress bar (lime on a dark track). */
class Bar(ctx: Context, track: Int = 0x990E0C12.toInt(), radiusDp: Float = 0f) : FrameLayout(ctx) {
    private val fill = View(ctx)
    var fraction = 0f
        set(v) { field = v.coerceIn(0f, 1f); requestLayout() }

    init {
        background = if (radiusDp > 0f) rounded(track, radiusDp, ctx) else GradientDrawable().apply { setColor(track) }
        fill.background = if (radiusDp > 0f) rounded(C.LIME, radiusDp, ctx) else GradientDrawable().apply { setColor(C.LIME) }
        addView(fill, LayoutParams(0, LayoutParams.MATCH_PARENT))
        clipToOutline = true
    }

    override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
        val w = ((right - left) * fraction).toInt()
        fill.layout(0, 0, w, bottom - top)
    }
}

// ---- Words -------------------------------------------------------------------------------------------------------

object Say {
    private const val SEP = " -_.·:–—"
    private val explicitLabel = Regex("""^(?:s\d{1,2}\s*e|tập|tap|ep(?:isode)?\.?|e)\s*\d{1,4}(?!\d)""", RegexOption.IGNORE_CASE)
    private val bareNumber = Regex("""^\d{1,4}(?!\d)""")

    /**
     * What an episode's name says beyond its folder and number: "Hành trình phương Nam - Tập 02" in the folder
     * "Hành trình phương Nam" says nothing more (""); "Bếp nhà mình 2 - Cá kho" gives "Cá kho". A bare leading
     * number is only taken as the episode number right after the folder name, so a film called "1917" keeps it.
     * The number is dropped only when it is n, the episode's place in the folder: with Tập 01 missing, the first
     * episode shows as "Tập 1 · Tập 02", never hiding which file it is.
     */
    fun episodeRest(title: String, folder: String, n: Int): String {
        val whole = title.trim()
        val f = folder.trim()
        val afterFolder = f.isNotEmpty() && whole.startsWith(f, ignoreCase = true)
        val t = if (afterFolder) whole.substring(f.length).trimStart { it in SEP } else whole
        val label = explicitLabel.find(t) ?: if (afterFolder) bareNumber.find(t) else null
        val number = label?.let { trailingNumber.find(it.value)?.value?.toIntOrNull() }
        return when {
            label != null && number == n -> t.substring(label.range.last + 1).trimStart { it in SEP }.trim()
            afterFolder -> t.trim()
            else -> whole
        }
    }
    private val trailingNumber = Regex("""\d+$""")

    /** "Tập 2", or "Tập 2 · Cá kho" when the episode has a name of its own. */
    fun episode(n: Int, title: String, folder: String): String = episodeRest(title, folder, n).let { if (it.isEmpty()) "Tập $n" else "Tập $n · $it" }

    fun clock(sec: Double): String {
        val s = sec.toLong().coerceAtLeast(0)
        val h = s / 3600
        val m = (s % 3600) / 60
        val r = s % 60
        return if (h > 0) "%d:%02d:%02d".format(h, m, r) else "%d:%02d".format(m, r)
    }

    /** "Còn 24 phút", "Còn 1 giờ 05 phút". */
    fun left(sec: Double): String {
        val m = Math.round(sec / 60.0).coerceAtLeast(1)
        return if (m >= 60) "Còn %d giờ %02d phút".format(m / 60, m % 60) else "Còn $m phút"
    }

    fun ago(ms: Long, now: Long = System.currentTimeMillis()): String {
        if (ms <= 0) return ""
        val days = ((startOfDay(now) - startOfDay(ms)) / 86_400_000L).toInt()
        return when {
            days <= 0 -> "hôm nay"
            days == 1 -> "hôm qua"
            days < 7 -> "$days ngày trước"
            days < 14 -> "tuần trước"
            else -> java.text.SimpleDateFormat("dd/MM", java.util.Locale.US).format(java.util.Date(ms))
        }
    }

    private fun startOfDay(ms: Long): Long {
        val c = java.util.Calendar.getInstance()
        c.timeInMillis = ms
        c.set(java.util.Calendar.HOUR_OF_DAY, 0); c.set(java.util.Calendar.MINUTE, 0); c.set(java.util.Calendar.SECOND, 0); c.set(java.util.Calendar.MILLISECOND, 0)
        return c.timeInMillis
    }

    /** "trên PC", "trên iPhone", "trên TV". */
    fun where(device: String): String {
        val d = device.trim()
        return when {
            d.isEmpty() -> ""
            d == "PC" -> "trên PC"
            d.contains("iphone", true) || d.contains("ipad", true) -> "trên iPhone"
            d.contains("tv", true) -> "trên TV"
            else -> "trên $d"
        }
    }

    fun size(bytes: Long): String = when {
        bytes >= 1L shl 30 -> "%.1f GB".format(bytes / 1073741824.0).replace('.', ',')
        bytes >= 1L shl 20 -> "%d MB".format(bytes / 1048576)
        else -> "%d KB".format((bytes / 1024).coerceAtLeast(1))
    }

    fun codec(c: String): String = when (c.lowercase()) {
        "h264" -> "H.264"; "hevc" -> "HEVC"; "av1" -> "AV1"; "vp9" -> "VP9"; "mpeg4" -> "MPEG-4"; "mpeg2video" -> "MPEG-2"
        "" -> ""; else -> c.uppercase()
    }

    fun res(h: Int): String = when {
        h >= 2000 -> "4K"; h >= 1400 -> "1440p"; h >= 1000 -> "1080p"; h >= 700 -> "720p"; h > 0 -> "${h}p"; else -> ""
    }

    fun langBadge(langs: List<String>): String = when {
        langs.isEmpty() -> ""
        langs.contains("vi") -> "VI"
        else -> langs.first().uppercase().take(2)
    }
}

// ---- Pieces shared by the library screens -------------------------------------------------------------------------

fun Context.icon(res: Int, sizeDp: Number, color: Int = C.INK): android.widget.ImageView = android.widget.ImageView(this).apply {
    setImageResource(res)
    imageTintList = android.content.res.ColorStateList.valueOf(color)
    scaleType = android.widget.ImageView.ScaleType.FIT_CENTER
    layoutParams = LinearLayout.LayoutParams(dp(sizeDp), dp(sizeDp))
}

/** A box whose height follows its width (16:9 pictures in grid cells). */
class Ratio(ctx: Context, private val w: Int = 16, private val h: Int = 9) : FrameLayout(ctx) {
    override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
        val width = View.MeasureSpec.getSize(widthMeasureSpec)
        super.onMeasure(widthMeasureSpec, View.MeasureSpec.makeMeasureSpec(width * h / w, View.MeasureSpec.EXACTLY))
    }
}

/** Rounded picture with a plain colour behind it (shown while loading and for files with no picture). */
fun Context.picture(key: String, radiusDp: Float = 11f): Pair<FrameLayout, android.widget.ImageView> {
    val frame = FrameLayout(this).apply {
        background = rounded(C.tone(key), radiusDp, context)
        clipToOutline = true
    }
    val img = android.widget.ImageView(this).apply { scaleType = android.widget.ImageView.ScaleType.CENTER_CROP }
    frame.addView(img, FrameLayout.LayoutParams(-1, -1))
    return frame to img
}

/** Small dark label on a picture: "VI", "3 mới". */
fun Context.badge(label: String, color: Int = C.INK): TextView = text(label, 9f, W.SEMIBOLD, color).apply {
    background = rounded(C.SHADE, 6f, context)
    setPadding(dp(6), dp(3), dp(6), dp(3))
}

/** Netflix-style rows: the focused card stays at the left edge of the row while the row slides. */
class LeftAlign(ctx: Context, private val leftPx: Int, orientation: Int = HORIZONTAL) : androidx.recyclerview.widget.LinearLayoutManager(ctx, orientation, false) {
    override fun requestChildRectangleOnScreen(parent: androidx.recyclerview.widget.RecyclerView, child: View, rect: android.graphics.Rect, immediate: Boolean, focusedChildVisible: Boolean): Boolean {
        val d = if (orientation == HORIZONTAL) getDecoratedLeft(child) - leftPx else getDecoratedTop(child) - leftPx
        if (d == 0) return false
        val dx = if (orientation == HORIZONTAL) d else 0
        val dy = if (orientation == HORIZONTAL) 0 else d
        if (immediate) parent.scrollBy(dx, dy) else parent.smoothScrollBy(dx, dy)
        return true
    }

    // ▶ on a row's last card (◀ on its first) stays put, instead of jumping to whatever lies that way (the ⚙ button).
    override fun onInterceptFocusSearch(focused: View, direction: Int): View? {
        if (orientation != HORIZONTAL) return null
        val pos = findContainingItemView(focused)?.let { getPosition(it) } ?: return null
        return when {
            direction == View.FOCUS_RIGHT && pos == itemCount - 1 -> focused
            direction == View.FOCUS_LEFT && pos == 0 -> focused
            else -> null
        }
    }
}

/** Plain adapter over a list: make() builds a cell, bind() fills it. */
class Cells<T>(var items: List<T>, private val key: (T) -> String, private val make: (android.view.ViewGroup) -> View, private val bind: (View, T, Int) -> Unit) :
    androidx.recyclerview.widget.RecyclerView.Adapter<Cells.Holder>() {
    class Holder(v: View) : androidx.recyclerview.widget.RecyclerView.ViewHolder(v)
    // Stable ids keep the focused card focused when the PC sends a new list.
    init { setHasStableIds(true) }
    override fun getItemId(position: Int): Long = key(items[position]).hashCode().toLong() and 0xffffffffL
    fun update(next: List<T>) { items = next; notifyDataSetChanged() }
    override fun getItemCount() = items.size
    override fun onCreateViewHolder(parent: android.view.ViewGroup, viewType: Int) = Holder(make(parent))
    override fun onBindViewHolder(holder: Holder, position: Int) = bind(holder.itemView, items[position], position)
}

fun Context.recycler(horizontal: Boolean, leftPx: Int): androidx.recyclerview.widget.RecyclerView =
    androidx.recyclerview.widget.RecyclerView(this).apply {
        layoutManager = LeftAlign(context, leftPx, if (horizontal) androidx.recyclerview.widget.RecyclerView.HORIZONTAL else androidx.recyclerview.widget.RecyclerView.VERTICAL)
        clipChildren = false
        clipToPadding = false
        itemAnimator = null
        isFocusable = false
        descendantFocusability = android.view.ViewGroup.FOCUS_AFTER_DESCENDANTS
    }

/** Button with an icon (Phát tiếp, Xem từ đầu): focused = light fill, dark text and icon. */
fun Context.iconButton(res: Int, label: String, heightDp: Int = 40, onClick: () -> Unit): LinearLayout = row(10).apply {
    setPadding(dp(16), 0, dp(18), 0)
    val ic = icon(res, 15, C.INK)
    val t = text(label, 13f, W.MEDIUM)
    addView(ic)
    addView(t, lin(0, -2, context, 1f))
    minimumHeight = dp(heightDp)
    isFocusable = true
    val normal = rounded(C.RAISED, 10f, context)
    val focused = rounded(C.INK, 10f, context)
    background = normal
    setOnFocusChangeListener { v, has ->
        v.background = if (has) focused else normal
        t.setTextColor(if (has) C.DARK else C.INK)
        ic.imageTintList = android.content.res.ColorStateList.valueOf(if (has) C.DARK else C.INK)
        v.animate().scaleX(if (has) 1.04f else 1f).scaleY(if (has) 1.04f else 1f).setDuration(150).start()
    }
    setOnClickListener { onClick() }
}

fun dot(color: Int): GradientDrawable = GradientDrawable().apply { shape = GradientDrawable.OVAL; setColor(color) }
