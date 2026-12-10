package xyz.duytheegg.visubly.tv

import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.RectF
import android.graphics.drawable.GradientDrawable
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView

// The Netflix-style player of board 4 on the master canvas (page "tv", TvPlayer): every layer drawn over the
// picture. Solid colours and dark gradients only (no blur), 960×540 dp like the board. PlayerActivity decides
// which layer shows; this file only builds and fills them.

/** Seek bar: track, buffered, watched (lime), knob. In seek mode also the target and a mark where the film was. */
class SeekBarView(ctx: Context) : View(ctx) {
    var position = 0f      // 0..1
    var buffered = 0f
    var target = -1f       // seek mode: where the person is going, else -1
    var focusedLook = false
        set(v) { field = v; invalidate() }
    private val p = Paint(Paint.ANTI_ALIAS_FLAG)
    private val r = RectF()

    fun set(pos: Float, buf: Float, tgt: Float = -1f) {
        position = pos.coerceIn(0f, 1f); buffered = buf.coerceIn(0f, 1f); target = if (tgt < 0) -1f else tgt.coerceIn(0f, 1f)
        invalidate()
    }

    override fun onDraw(c: Canvas) {
        val w = width.toFloat()
        val h = height.toFloat()
        val seeking = target >= 0
        val th = dp(if (seeking) 6 else 4).toFloat()
        val top = (h - th) / 2
        val rad = th / 2
        fun bar(from: Float, to: Float, color: Int) {
            if (to <= from) return
            p.color = color
            r.set(from * w, top, to * w, top + th)
            c.drawRoundRect(r, rad, rad, p)
        }
        bar(0f, 1f, 0x38F4F1EA)
        if (!seeking) bar(0f, maxOf(buffered, position), 0x52F4F1EA)
        if (seeking) {
            bar(minOf(position, target), maxOf(position, target), 0x66D7FF61)
            bar(0f, minOf(position, target), C.LIME)
            p.color = 0xB3F4F1EA.toInt()
            val mx = position * w
            c.drawRect(mx - dp(1), h / 2 - dp(7), mx + dp(1), h / 2 + dp(7), p)
            val kx = target * w
            p.color = 0x40F4F1EA
            c.drawCircle(kx, h / 2, dp(11).toFloat(), p)
            p.color = C.INK
            c.drawCircle(kx, h / 2, dp(8).toFloat(), p)
        } else {
            bar(0f, position, C.LIME)
            val kx = position * w
            if (focusedLook) {
                p.color = 0x40F4F1EA
                c.drawCircle(kx, h / 2, dp(10).toFloat(), p)
            }
            p.color = C.INK
            c.drawCircle(kx, h / 2, dp(if (focusedLook) 7 else 5).toFloat(), p)
        }
    }
}

/** Ring that empties as the next-episode countdown runs (Phát ngay · 8 giây). */
class CountdownRing(ctx: Context) : View(ctx) {
    var fraction = 1f
        set(v) { field = v.coerceIn(0f, 1f); invalidate() }
    var color = C.DARK
    private val p = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE }
    private val r = RectF()
    override fun onDraw(c: Canvas) {
        val s = dp(2.2f).toFloat()
        p.strokeWidth = s
        r.set(s, s, width - s, height - s)
        p.color = (color and 0x00FFFFFF) or 0x33000000
        c.drawOval(r, p)
        p.color = color
        c.drawArc(r, -90f, 360f * fraction, false, p)
    }
}

class PlayerHud(private val ctx: Context, root: FrameLayout) {
    private fun gradient(top: Boolean, vararg colors: Int) = GradientDrawable(
        if (top) GradientDrawable.Orientation.TOP_BOTTOM else GradientDrawable.Orientation.BOTTOM_TOP, colors)

    private fun layer(): FrameLayout = FrameLayout(ctx).apply { visibility = View.GONE; clipChildren = false }

    private fun absEnd(right: Number, y: Number, w: Number = -2, h: Number = -2): FrameLayout.LayoutParams =
        FrameLayout.LayoutParams(if (w.toInt() == -2) -2 else ctx.dp(w), if (h.toInt() == -2) -2 else ctx.dp(h)).apply {
            gravity = Gravity.TOP or Gravity.END
            rightMargin = ctx.dp(right)
            topMargin = ctx.dp(y)
        }

    // ---- Controls (top + bottom) ----
    val controls = layer()
    val folderLine = ctx.text("", 12f, W.REGULAR, C.INK2)
    val titleLine = ctx.text("", 17f, W.SEMIBOLD, C.INK)
    val badge = ctx.text("", 11f, W.REGULAR, C.INK).apply {
        background = rounded(0xD10E0C12.toInt(), 99f, ctx, C.LINE2, 1f)
        setPadding(ctx.dp(11), ctx.dp(5), ctx.dp(11), ctx.dp(5))
        setCompoundDrawablesRelative(ctx.getDrawable(R.drawable.ic_swap)?.mutate()?.apply {
            setTint(C.LIME); setBounds(0, 0, ctx.dp(13), ctx.dp(13))
        }, null, null, null)
        compoundDrawablePadding = ctx.dp(7)
    }
    val clock = ctx.text("", 14f, W.MEDIUM, C.INK)
    val bar = SeekBarView(ctx).apply { isFocusable = true }
    val remaining = ctx.text("", 12f, W.MEDIUM, C.INK).apply { fontFeatureSettings = "tnum"; gravity = Gravity.END }
    val playBtn = FrameLayout(ctx)
    private val playIcon = ImageView(ctx)
    val episodesBtn: LinearLayout
    val audioBtn: LinearLayout
    val audioValue: TextView
    val speedBtn: LinearLayout
    val speedValue: TextView
    val nextBtn: LinearLayout
    val barHints = ctx.hints("◀ ▶" to "Tua, có hình xem trước", "▼" to "Các nút", "OK" to "Tạm dừng", "Back" to "Ẩn thanh")

    // ---- Seek layer ----
    val seek = layer()
    val seekTitle = ctx.text("", 12f, W.REGULAR, C.INK2)
    val previewBox = FrameLayout(ctx).apply {
        background = rounded(Color.BLACK, 10f, ctx, C.INK, 2f)
        // the picture sits inside the white line, not over it
        ctx.dp(2).let { setPadding(it, it, it, it) }
        clipToOutline = true
        elevation = ctx.dp(8).toFloat()
    }
    val previewImg = ImageView(ctx).apply { scaleType = ImageView.ScaleType.FIT_CENTER }
    val previewWait = ctx.text("Đang lấy hình…", 11f, W.REGULAR, C.MUTED).apply { gravity = Gravity.CENTER }
    val seekTime = ctx.text("", 18f, W.SEMIBOLD, C.INK).apply { fontFeatureSettings = "tnum" }
    val seekDelta = ctx.text("", 11f, W.SEMIBOLD, C.LIME)
    private val seekTimes = ctx.row(8)
    val seekBar = SeekBarView(ctx)
    val seekRemaining = ctx.text("", 12f, W.MEDIUM, C.INK).apply { fontFeatureSettings = "tnum"; gravity = Gravity.END }
    val seekHints = ctx.row(14)
    private val seekNote = ctx.text("Thả phím 1,5 giây là tự phát từ chỗ đã chọn.", 10f, W.REGULAR, C.MUTED).apply { gravity = Gravity.CENTER }

    // ---- Episodes strip ----
    val episodes = layer()
    val episodesTitle = ctx.text("", 14f, W.SEMIBOLD, C.INK)
    val episodesList = ctx.recycler(true, ctx.dp(48))

    // ---- Âm thanh & Phụ đề ----
    val panel = layer()
    val panelBox = ctx.col().apply {
        setBackgroundColor(0xFF16131B.toInt())
        setPadding(ctx.dp(28), ctx.dp(26), ctx.dp(28), ctx.dp(20))
        isClickable = true
    }
    val panelSub = ctx.text("", 11f, W.REGULAR, C.MUTED)
    val audioCol = ctx.col(4)
    val subsCol = ctx.col(4)
    val extraCol = ctx.col(6)

    // ---- Paused for a while ----
    val paused = layer()
    val pausedFolder = ctx.text("", 28f, W.SEMIBOLD, C.INK, 2).apply { setLineSpacing(0f, 1.1f) }
    val pausedEpisode = ctx.text("", 16f, W.MEDIUM, C.INK, 2)
    val pausedMeta = ctx.text("", 11f, W.REGULAR, C.MUTED, 2)

    // ---- Next episode card ----
    val next = layer()
    val nextPic: Pair<FrameLayout, ImageView>
    val nextTitle = ctx.text("", 14f, W.SEMIBOLD, C.INK, 2)
    val nextMeta = ctx.text("", 10f, W.REGULAR, C.MUTED)
    val nextPlay: LinearLayout
    val nextPlayLabel = ctx.text("Phát ngay", 12f, W.MEDIUM, C.INK)
    val nextRing = CountdownRing(ctx)
    val nextStay: TextView
    val nextProgress = Bar(ctx, 0x33F4F1EA)

    // ---- Bạn vẫn đang xem? ----
    val still = layer()
    val stillTitle = ctx.text("", 22f, W.SEMIBOLD, C.INK, 3).apply { gravity = Gravity.CENTER; setLineSpacing(0f, 1.15f) }
    val stillGo: TextView
    val stillExit: TextView

    // ---- Opening, errors ----
    val status = ctx.text("Đang mở…", 14f, W.MEDIUM, C.INK2, 0).apply { gravity = Gravity.CENTER }

    init {
        // controls
        controls.addView(View(ctx).apply { background = gradient(true, 0xD90E0C12.toInt(), 0x000E0C12) }, FrameLayout.LayoutParams(-1, ctx.dp(130), Gravity.TOP))
        controls.addView(View(ctx).apply { background = gradient(false, 0xF00E0C12.toInt(), 0xB80E0C12.toInt(), 0x000E0C12) }, FrameLayout.LayoutParams(-1, ctx.dp(210), Gravity.BOTTOM))
        controls.addView(ctx.col(1).apply { addView(folderLine); addView(titleLine, lin(560, -2, ctx)) }, abs(48, 22, -2, -2, ctx))
        controls.addView(ctx.row(14).apply { addView(badge); addView(clock) }, absEnd(48, 28))
        controls.addView(bar, abs(48, 434, 794, 24, ctx))
        controls.addView(remaining, abs(848, 438, 64, 18, ctx))

        playIcon.setImageResource(R.drawable.ic_pause)
        playBtn.addView(playIcon, FrameLayout.LayoutParams(ctx.dp(16), ctx.dp(16), Gravity.CENTER))
        val playNormal = GradientDrawable().apply { shape = GradientDrawable.OVAL; setColor(0xEB241F2C.toInt()) }
        val playFocused = GradientDrawable().apply { shape = GradientDrawable.OVAL; setColor(C.INK) }
        playBtn.isFocusable = true
        playBtn.background = playNormal
        playIcon.imageTintList = android.content.res.ColorStateList.valueOf(C.INK)
        playBtn.setOnFocusChangeListener { v, has ->
            v.background = if (has) playFocused else playNormal
            playIcon.imageTintList = android.content.res.ColorStateList.valueOf(if (has) C.DARK else C.INK)
            v.animate().scaleX(if (has) 1.08f else 1f).scaleY(if (has) 1.08f else 1f).setDuration(150).start()
        }
        val ep = pill(R.drawable.ic_episodes, "Các tập", null)
        episodesBtn = ep.first
        val au = pill(R.drawable.ic_captions, "Âm thanh & Phụ đề", "")
        audioBtn = au.first; audioValue = au.second!!
        val sp = pill(0, "Tốc độ", "1×")
        speedBtn = sp.first; speedValue = sp.second!!
        val nx = pill(R.drawable.ic_next, "Tập tiếp", null)
        nextBtn = nx.first
        val buttons = ctx.row(10).apply {
            addView(playBtn, lin(44, 44, ctx))
            addView(episodesBtn, lin(-2, 36, ctx))
            addView(audioBtn, lin(-2, 36, ctx))
            addView(speedBtn, lin(-2, 36, ctx))
            addView(View(ctx), lin(0, 1, ctx, 1f))
            addView(nextBtn, lin(-2, 36, ctx))
        }
        controls.addView(buttons, abs(48, 462, 864, 48, ctx))
        controls.addView(barHints, FrameLayout.LayoutParams(-2, -2, Gravity.TOP or Gravity.CENTER_HORIZONTAL).apply { topMargin = ctx.dp(518) })

        // seek
        seek.addView(View(ctx).apply { setBackgroundColor(0x61000000) }, FrameLayout.LayoutParams(-1, -1))
        seek.addView(View(ctx).apply { background = gradient(false, 0xF20E0C12.toInt(), 0xBF0E0C12.toInt(), 0x000E0C12) }, FrameLayout.LayoutParams(-1, ctx.dp(330), Gravity.BOTTOM))
        seek.addView(ctx.row(8).apply { addView(ctx.icon(R.drawable.ic_pause, 14, C.INK2)); addView(seekTitle, lin(700, -2, ctx)) }, abs(48, 22, -2, -2, ctx))
        previewBox.addView(previewWait, FrameLayout.LayoutParams(-1, -1))
        previewBox.addView(previewImg, FrameLayout.LayoutParams(-1, -1))
        seek.addView(previewBox, abs(352, 248, 256, 144, ctx))
        seekTimes.addView(seekTime)
        seekTimes.addView(seekDelta)
        seekTimes.gravity = Gravity.CENTER
        seek.addView(seekTimes, abs(352, 398, 256, 26, ctx))
        seek.addView(seekBar, abs(48, 434, 794, 24, ctx))
        seek.addView(seekRemaining, abs(848, 438, 64, 18, ctx))
        seek.addView(seekHints, FrameLayout.LayoutParams(-2, -2, Gravity.TOP or Gravity.CENTER_HORIZONTAL).apply { topMargin = ctx.dp(474) })
        seek.addView(seekNote, FrameLayout.LayoutParams(-1, -2, Gravity.TOP).apply { topMargin = ctx.dp(500) })

        // episodes
        episodes.addView(View(ctx).apply { background = gradient(false, 0xF50E0C12.toInt(), 0xD90E0C12.toInt(), 0x000E0C12) }, FrameLayout.LayoutParams(-1, ctx.dp(290), Gravity.BOTTOM))
        episodes.addView(episodesTitle, abs(48, 322, 520, -2, ctx))
        episodes.addView(ctx.hints("◀ ▶" to "Chọn", "OK" to "Phát tập này", "▲ Back" to "Đóng"), absEnd(48, 324))
        episodes.addView(episodesList, abs(0, 352, -1, 170, ctx))
        episodesList.setPadding(ctx.dp(48), ctx.dp(8), ctx.dp(48), ctx.dp(8))

        // panel
        panel.addView(View(ctx).apply { setBackgroundColor(0x660E0C12) }, FrameLayout.LayoutParams(-1, -1))
        panel.addView(View(ctx).apply { setBackgroundColor(C.LINE) }, FrameLayout.LayoutParams(ctx.dp(1), -1, Gravity.END).apply { rightMargin = ctx.dp(560) })
        panel.addView(panelBox, FrameLayout.LayoutParams(ctx.dp(560), -1, Gravity.END))
        panelBox.addView(ctx.text("Âm thanh & Phụ đề", 17f, W.SEMIBOLD, C.INK))
        panelBox.addView(panelSub, lin(-1, -2, ctx).margins(ctx, t = 2))
        val cols = ctx.row(24, center = false).apply {
            addView(audioCol, lin(0, -2, ctx, 1f))
            addView(subsCol, lin(0, -2, ctx, 1f))
            setPadding(ctx.dp(2), ctx.dp(2), ctx.dp(2), ctx.dp(2))
        }
        // Many tracks (a film with 20 subtitle languages) scroll; the size, background and delay rows stay put.
        val scroll = android.widget.ScrollView(ctx).apply {
            isVerticalScrollBarEnabled = false
            isFillViewport = false
            clipToPadding = false
            addView(cols, FrameLayout.LayoutParams(-1, -2))
        }
        panelBox.addView(scroll, lin(-1, 0, ctx, 1f).margins(ctx, t = 14))
        panelBox.addView(View(ctx).apply { setBackgroundColor(C.LINE) }, lin(-1, 1, ctx).margins(ctx, t = 12, b = 10))
        panelBox.addView(extraCol, lin(-1, -2, ctx))

        // paused
        paused.addView(View(ctx).apply { setBackgroundColor(0xB80E0C12.toInt()) }, FrameLayout.LayoutParams(-1, -1))
        paused.addView(ctx.col().apply {
            addView(ctx.text("Bạn đang xem", 12f, W.REGULAR, C.MUTED))
            addView(pausedFolder, lin(-1, -2, ctx).margins(ctx, t = 6))
            addView(pausedEpisode, lin(-1, -2, ctx).margins(ctx, t = 4))
            addView(pausedMeta, lin(-1, -2, ctx).margins(ctx, t = 12))
        }, abs(48, 150, 560, -2, ctx))
        paused.addView(ctx.row(8).apply {
            addView(ctx.icon(R.drawable.ic_pause, 14, C.INK2))
            addView(ctx.text("Đã tạm dừng · bấm phím bất kỳ để hiện thanh", 12f, W.REGULAR, C.INK2))
        }, FrameLayout.LayoutParams(-2, -2, Gravity.BOTTOM or Gravity.END).apply { rightMargin = ctx.dp(48); bottomMargin = ctx.dp(40) })

        // next episode card
        nextPic = ctx.picture("next", 9f)
        val card = ctx.col(12).apply {
            background = rounded(C.SURFACE, 14f, ctx, C.LINE, 1f)
            setPadding(ctx.dp(14), ctx.dp(14), ctx.dp(14), ctx.dp(14))
            clipChildren = false
        }
        card.addView(ctx.row(14, center = false).apply {
            addView(nextPic.first, lin(128, 72, ctx))
            addView(ctx.col(3).apply {
                addView(ctx.text("TẬP TIẾP THEO", 10f, W.SEMIBOLD, C.LIME).apply { letterSpacing = 0.08f })
                addView(nextTitle)
                addView(nextMeta)
            }, lin(0, -2, ctx, 1f))
        })
        nextPlay = ctx.row(8).apply {
            setPadding(ctx.dp(14), 0, ctx.dp(16), 0)
            addView(nextRing, lin(18, 18, ctx))
            addView(nextPlayLabel)
            isFocusable = true
            val normal = rounded(C.RAISED, 10f, ctx)
            val focused = rounded(C.INK, 10f, ctx)
            background = normal
            setOnFocusChangeListener { v, has ->
                v.background = if (has) focused else normal
                nextPlayLabel.setTextColor(if (has) C.DARK else C.INK)
                nextRing.color = if (has) C.DARK else C.INK
                nextRing.invalidate()
                v.animate().scaleX(if (has) 1.05f else 1f).scaleY(if (has) 1.05f else 1f).setDuration(150).start()
            }
        }
        nextStay = ctx.button("Xem hết đoạn kết", 12f, 36) {}
        card.addView(ctx.row(8).apply { addView(nextPlay, lin(-2, 36, ctx)); addView(nextStay) })
        next.addView(card, FrameLayout.LayoutParams(ctx.dp(380), -2, Gravity.BOTTOM or Gravity.END).apply { rightMargin = ctx.dp(48); bottomMargin = ctx.dp(40) })
        next.addView(nextProgress, FrameLayout.LayoutParams(-1, ctx.dp(3), Gravity.BOTTOM))

        // still watching
        still.addView(View(ctx).apply { setBackgroundColor(0xB80E0C12.toInt()) }, FrameLayout.LayoutParams(-1, -1))
        stillGo = ctx.button("Tiếp tục xem", 13f, 38) {}
        stillExit = ctx.button("Thoát", 13f, 38) {}
        still.addView(ctx.col().apply {
            gravity = Gravity.CENTER_HORIZONTAL
            addView(stillTitle, lin(-1, -2, ctx))
            addView(ctx.text("Đã tự sang 3 tập liền mà không ai bấm phím. Video tạm dừng để PC và TV không chạy không.", 13f, W.REGULAR, C.INK2, 3).apply {
                gravity = Gravity.CENTER; setLineSpacing(0f, 1.2f)
            }, lin(-1, -2, ctx).margins(ctx, t = 10))
            addView(ctx.row(10).apply { addView(stillGo); addView(stillExit) }, lin(-2, -2, ctx).margins(ctx, t = 24))
            addView(ctx.text("Không trả lời trong 5 phút: thoát về thư mục, chỗ đang xem vẫn lưu trên PC.", 10f, W.REGULAR, C.MUTED).apply { gravity = Gravity.CENTER },
                lin(-1, -2, ctx).margins(ctx, t = 16))
        }, abs(230, 160, 500, -2, ctx))

        for (l in listOf(controls, seek, episodes, next, paused, still, panel)) root.addView(l, FrameLayout.LayoutParams(-1, -1))
        // under the buffering circle, not on it
        root.addView(status, FrameLayout.LayoutParams(ctx.dp(560), -2, Gravity.CENTER).apply { topMargin = ctx.dp(88) })
    }

    private var boxH = 144

    /** The picture box takes the film's shape (a 2.39:1 film gets no black bars), bottom edge kept above the time. */
    fun sizePreview(w: Int, h: Int) {
        if (w <= 0 || h <= 0) return
        val hh = (252f * h / w + 4).toInt().coerceIn(96, 160)
        if (hh == boxH) return
        boxH = hh
        (previewBox.layoutParams as FrameLayout.LayoutParams).apply { height = ctx.dp(hh); topMargin = ctx.dp(392 - hh) }
        previewBox.requestLayout()
    }

    /** Pill button of the control row: icon, label, optional grey value ("Gốc · VI"). */
    private fun pill(iconRes: Int, label: String, value: String?): Pair<LinearLayout, TextView?> {
        val l = ctx.row(7).apply { setPadding(ctx.dp(14), 0, ctx.dp(14), 0) }
        val ic = if (iconRes != 0) ctx.icon(iconRes, 15, C.INK) else null
        val t = ctx.text(label, 12f, W.MEDIUM, C.INK)
        val v = value?.let { ctx.text(it, 12f, W.REGULAR, C.MUTED) }
        ic?.let { l.addView(it) }
        l.addView(t)
        v?.let { l.addView(it) }
        l.isFocusable = true
        val normal = rounded(0xEB241F2C.toInt(), 99f, ctx)
        val focused = rounded(C.INK, 99f, ctx)
        l.background = normal
        l.setOnFocusChangeListener { view, has ->
            view.background = if (has) focused else normal
            t.setTextColor(if (has) C.DARK else C.INK)
            v?.setTextColor(if (has) 0xFF4A4452.toInt() else C.MUTED)
            ic?.imageTintList = android.content.res.ColorStateList.valueOf(if (has) C.DARK else C.INK)
            view.animate().scaleX(if (has) 1.05f else 1f).scaleY(if (has) 1.05f else 1f).setDuration(150).start()
        }
        return l to v
    }

    fun setPlaying(playing: Boolean) = playIcon.setImageResource(if (playing) R.drawable.ic_pause else R.drawable.ic_play)

    fun setSeekHints(target: Double, from: Double) {
        seekHints.removeAllViews()
        for ((k, l) in listOf("◀ ▶" to "Mỗi lần 10 giây", "Giữ ◀ ▶" to "Nhanh dần ×2 → ×8 → ×32", "OK" to "Phát ngay từ ${Say.clock(target)}", "Back" to "Về lại ${Say.clock(from)}"))
            seekHints.addView(ctx.keyHint(k, l))
    }

    /** Moves the picture and the time under it over the target on the bar, inside the safe area. */
    fun placePreview(fraction: Float, showPicture: Boolean) {
        val knob = 48 + 794 * fraction
        val left = (knob - 128).coerceIn(48f, 960f - 48 - 256)
        (previewBox.layoutParams as FrameLayout.LayoutParams).leftMargin = ctx.dp(left)
        (seekTimes.layoutParams as FrameLayout.LayoutParams).apply {
            leftMargin = ctx.dp(left)
            topMargin = ctx.dp(if (showPicture) 398 else 396)
        }
        previewBox.visibility = if (showPicture) View.VISIBLE else View.GONE
        previewBox.requestLayout()
        seekTimes.requestLayout()
    }

    // ---- Panel rows ----

    /** One choice in the panel: check mark when chosen, main line, grey second line. */
    fun option(main: String, second: String, chosen: Boolean, onPick: () -> Unit): View {
        val l = ctx.row(10).apply {
            setPadding(ctx.dp(10), ctx.dp(6), ctx.dp(10), ctx.dp(6))
            minimumHeight = ctx.dp(44)
        }
        val check = ctx.icon(R.drawable.ic_check, 16, C.LIME).apply { visibility = if (chosen) View.VISIBLE else View.INVISIBLE }
        l.addView(check)
        val texts = ctx.col(1)
        texts.addView(ctx.text(main, 13f, if (chosen) W.SEMIBOLD else W.REGULAR, C.INK, 2))
        if (second.isNotEmpty()) texts.addView(ctx.text(second, 10f, W.REGULAR, C.MUTED, 2))
        l.addView(texts, lin(0, -2, ctx, 1f))
        l.isFocusable = true
        val normal = rounded(Color.TRANSPARENT, 10f, ctx)
        val focused = rounded(C.RAISED2, 10f, ctx, C.INK, 2f)
        l.background = normal
        l.setOnFocusChangeListener { v, has -> v.background = if (has) focused else normal }
        l.setOnClickListener { onPick() }
        return l
    }

    fun columnTitle(label: String): TextView = ctx.text(label.uppercase(), 11f, W.SEMIBOLD, C.MUTED).apply {
        letterSpacing = 0.06f
        setPadding(ctx.dp(10), 0, 0, ctx.dp(4))
    }

    /**
     * A row changed with ◀ ▶ (Cỡ chữ, Nền chữ, Lệch thời gian). `values` with a selected index draws a segment
     * control; an empty list draws "◀ value ▶". Returns the row; its tag is the Stepper the activity calls.
     */
    fun stepper(label: String, values: List<String>, index: Int, valueText: String, onStep: (Int) -> String): View {
        val l = ctx.row(12).apply {
            setPadding(ctx.dp(10), ctx.dp(5), ctx.dp(10), ctx.dp(5))
            minimumHeight = ctx.dp(40)
        }
        l.addView(ctx.text(label, 11f, W.REGULAR, C.MUTED), lin(150, -2, ctx))
        val right: View
        val refresh: (Int, String) -> Unit
        if (values.isNotEmpty()) {
            val seg = ctx.row(3).apply { background = rounded(C.RAISED, 10f, ctx); setPadding(ctx.dp(3), ctx.dp(3), ctx.dp(3), ctx.dp(3)) }
            val cells = values.map { v ->
                ctx.text(v, 11f, W.REGULAR, C.INK2).apply { gravity = Gravity.CENTER; setPadding(ctx.dp(10), 0, ctx.dp(10), 0) }
            }
            cells.forEach { seg.addView(it, lin(-2, 26, ctx)) }
            refresh = { i, _ ->
                cells.forEachIndexed { k, c ->
                    c.background = if (k == i) rounded(C.LIME, 8f, ctx) else null
                    c.setTextColor(if (k == i) C.DARK else C.INK2)
                    c.typeface = if (k == i) Fonts.semibold else Fonts.regular
                }
            }
            right = seg
        } else {
            val value = ctx.text(valueText, 12f, W.MEDIUM, C.INK).apply { fontFeatureSettings = "tnum"; gravity = Gravity.CENTER; minWidth = ctx.dp(64) }
            right = ctx.row(6).apply {
                addView(ctx.keyHint("◀", "").apply { removeViewAt(1) })
                addView(value)
                addView(ctx.keyHint("▶", "").apply { removeViewAt(1) })
            }
            refresh = { _, text -> value.text = text }
        }
        l.addView(right)
        refresh(index, valueText)
        l.isFocusable = true
        val normal = rounded(Color.TRANSPARENT, 10f, ctx)
        val focused = rounded(C.RAISED2, 10f, ctx, C.INK, 2f)
        l.background = normal
        l.setOnFocusChangeListener { v, has -> v.background = if (has) focused else normal }
        var i = index
        l.tag = Stepper { dir ->
            if (values.isNotEmpty()) {
                i = (i + dir).coerceIn(0, values.size - 1)
                refresh(i, onStep(i))
            } else refresh(0, onStep(dir))
        }
        return l
    }

    fun interface Stepper { fun step(dir: Int) }

    // ---- Episode cards ----

    fun episodeCell(parent: ViewGroup): View {
        val cell = ctx.col(6).apply { layoutParams = ViewGroup.MarginLayoutParams(ctx.dp(168), -2).apply { rightMargin = ctx.dp(14) } }
        val (frame, img) = ctx.picture("ep", 10f)
        val dur = ctx.badge("").apply { fontFeatureSettings = "tnum" }
        frame.addView(dur, FrameLayout.LayoutParams(-2, -2, Gravity.BOTTOM or Gravity.END).apply { rightMargin = ctx.dp(6); bottomMargin = ctx.dp(8) })
        val prog = Bar(ctx)
        frame.addView(prog, FrameLayout.LayoutParams(-1, ctx.dp(3), Gravity.BOTTOM))
        cell.addView(frame, lin(168, 94, ctx))
        val title = ctx.text("", 11f, W.SEMIBOLD, C.INK)
        val note = ctx.text("", 10f, W.SEMIBOLD, C.MUTED)
        cell.addView(ctx.col(2).apply { addView(title); addView(note) }, lin(168, -2, ctx))
        cell.tag = EpisodeCell(frame, img, dur, prog, title, note)
        cell.cardFocus(frame, 1.06f, 10f)
        return cell
    }

    class EpisodeCell(val frame: FrameLayout, val img: ImageView, val dur: TextView, val prog: Bar, val title: TextView, val note: TextView)
}
