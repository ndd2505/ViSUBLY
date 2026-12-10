package xyz.duytheegg.visubly.tv

import android.animation.TimeInterpolator
import android.animation.ValueAnimator
import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RadialGradient
import android.graphics.Rect
import android.graphics.RectF
import android.graphics.Shader
import android.view.Choreographer
import android.view.Gravity
import android.view.View
import android.view.animation.PathInterpolator
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import java.util.Calendar
import kotlin.math.floor
import kotlin.math.sin
import kotlin.math.sqrt

// The opening of the app (boards TvSplash and TvSplashHome on the master canvas, page "tv"): a gold egg drops in,
// cracks, its top flies off and the Vi tile spins out (EggGl.kt, OpenGL); the word ViSUBLY flips up under it. Once
// the screen underneath is ready, the logo, the word and the PC's name fly to their places in the nav bar while a
// ring opens onto Trang chủ (or the list of PCs when the TV is not paired yet). Any key skips ahead.

/** Christmas look (red lid, snow, greeting) from 1 to 25 December. */
object Season {
    fun xmas(c: Calendar = Calendar.getInstance()): Boolean = c.get(Calendar.MONTH) == Calendar.DECEMBER && c.get(Calendar.DAY_OF_MONTH) <= 25
}

object Ease {
    val eggIn = PathInterpolator(.2f, .8f, .3f, 1f)
    val out = PathInterpolator(0f, 0f, .58f, 1f)        // CSS ease-out
    val inOut = PathInterpolator(.42f, 0f, .58f, 1f)    // CSS ease-in-out
    val css = PathInterpolator(.25f, .1f, .25f, 1f)     // CSS ease
    val lid = PathInterpolator(.3f, .7f, .3f, 1f)
    val hatch = PathInterpolator(.2f, .9f, .25f, 1.15f)
    val dot = PathInterpolator(.3f, 1.5f, .5f, 1f)
    val flyX = PathInterpolator(.55f, 0f, .25f, 1f)
    val flyY = PathInterpolator(.25f, .6f, .35f, 1f)
    val shrinkA = PathInterpolator(.3f, 0f, .4f, 1f)
    val shrinkB = PathInterpolator(.3f, 0f, .25f, 1f)
    val arcUp = PathInterpolator(.3f, .6f, .4f, 1f)
    val arcDown = PathInterpolator(.5f, 0f, .5f, 1f)
    val chipX = PathInterpolator(.45f, 0f, .2f, 1f)
    val chipY = PathInterpolator(.3f, .55f, .3f, 1f)
    val rise = PathInterpolator(.2f, .8f, .3f, 1f)
    val zoom = PathInterpolator(.2f, .7f, .3f, 1f)
    val fill = PathInterpolator(.3f, .7f, .3f, 1f)
    val linear = TimeInterpolator { it }
}

/**
 * CSS-like keyframes: the value at t. One ease for every segment, one per segment, or none (linear). Held before the
 * first key and after the last one.
 */
fun key(t: Float, times: FloatArray, values: FloatArray, vararg eases: TimeInterpolator): Float {
    if (t <= times[0]) return values[0]
    val last = times.size - 1
    if (t >= times[last]) return values[last]
    var i = 0
    while (t > times[i + 1]) i++
    val p = (t - times[i]) / (times[i + 1] - times[i])
    val e = when (eases.size) { 0 -> Ease.linear; 1 -> eases[0]; else -> eases[i] }
    return values[i] + (values[i + 1] - values[i]) * e.getInterpolation(p)
}

fun clamp01(v: Float) = if (v < 0f) 0f else if (v > 1f) 1f else v

/** The logo's flight to the nav bar, in board dp (from the top left, y down). Set once, read by the GL thread. */
class Flight(val ns: Long, val sx: Float, val sy: Float, val tx: Float, val ty: Float, val sT: Float, val arc: Boolean) {
    private val tS = floatArrayOf(.05f, .30f, .65f, .725f, .775f)
    private val vS = floatArrayOf(1f, .725f + .54f * sT, .93f * sT, 1.05f * sT, sT)
    private val sEase = arrayOf<TimeInterpolator>(Ease.shrinkA, Ease.shrinkB, Ease.out, Ease.css)
    private val tTilt = floatArrayOf(.05f, .30f, .65f)
    private val vZ = floatArrayOf(0f, 80f, 0f)
    private val vRy = floatArrayOf(0f, if (arc) -22f else -24f, 0f)
    private val vRx = floatArrayOf(0f, if (arc) 10f else 12f, 0f)
    private val vArc = floatArrayOf(sy, sy + (ty - sy) * 1.86f, ty)
    private val tA = floatArrayOf(.775f, .875f)

    /** out = [x, y, z, scale, rotateX (CSS degrees: top away), rotateY, alpha] at T seconds into the transition. */
    fun pose(T: Float, out: FloatArray) {
        val p = clamp01((T - .05f) / .6f)
        out[0] = sx + (tx - sx) * Ease.flyX.getInterpolation(p)
        out[1] = if (arc) key(T, tTilt, vArc, Ease.arcUp, Ease.arcDown) else sy + (ty - sy) * Ease.flyY.getInterpolation(p)
        out[2] = key(T, tTilt, vZ, Ease.shrinkA, Ease.shrinkB)
        out[3] = key(T, tS, vS, *sEase)
        out[4] = key(T, tTilt, vRx, Ease.shrinkA, Ease.shrinkB)
        out[5] = key(T, tTilt, vRy, Ease.shrinkA, Ease.shrinkB)
        out[6] = key(T, tA, V10)
    }
}

/** Shared by the main thread and the GL thread: when t = 0 was (nanoTime), and the flight once it starts. */
class SplashClock {
    @Volatile var startNs = 0L
    @Volatile var flight: Flight? = null
    fun t(ns: Long): Float = if (startNs == 0L) -1f else (ns - startNs) / 1e9f
}

/**
 * What the splash lands on, and what the screen underneath does: prepare (build the page; called while nothing moves,
 * as the status turns into the PC's name, so building it never stalls the egg), its entrance, then focus.
 */
class SplashTargets(val logo: View, val word: TextView, val chip: View?, val home: Boolean, val intro: () -> Unit, val focus: () -> Unit,
                    val prepare: () -> Unit = {})

// Keyframes of the board (its 4 s loop at real speed: 1 % = 0.04 s).
private val V01 = floatArrayOf(0f, 1f)
private val V10 = floatArrayOf(1f, 0f)
private val T_VEIL = floatArrayOf(0f, .12f)
private val T_GLOW = floatArrayOf(1.16f, 1.40f, 2.40f)
private val V_GLOW_A = floatArrayOf(0f, 1f, .5f)
private val V_GLOW_S = floatArrayOf(.3f, 1.25f, 1f)
private val T_RAYS_A = floatArrayOf(1.22f, 1.32f, 1.76f, 2.08f)
private val V_RAYS_A = floatArrayOf(0f, 1f, .9f, 0f)
private val T_RAYS_S = floatArrayOf(1.22f, 1.76f, 2.08f)
private val V_RAYS_S = floatArrayOf(.1f, 1f, 1.2f)
private val T_GLINT = floatArrayOf(.32f, .52f, .76f)
private val V_GLINT_X = floatArrayOf(-60f, 0f, 50f)
private val V_GLINT_S = floatArrayOf(.4f, 1f, .4f)
private val V_GLINT_A = floatArrayOf(0f, 1f, 0f)
private val T_WORD = floatArrayOf(2.0f, 2.4f)
private val V_WORD_Y = floatArrayOf(22f, 0f)
private val V_WORD_R = floatArrayOf(48f, 0f)
private val V_WORD_S = floatArrayOf(.81f, 1f)
private val T_DOT = floatArrayOf(2.28f, 2.46f, 2.58f)
private val T_DOT_A = floatArrayOf(2.28f, 2.46f)
private val V_DOT_Y = floatArrayOf(-44f, 0f, 0f)
private val V_DOT_SX = floatArrayOf(1f, 1.18f, 1f)
private val V_DOT_SY = floatArrayOf(1f, .84f, 1f)
private val T_TAG = floatArrayOf(2.32f, 2.56f)
private val V_TAG_Y = floatArrayOf(8f, 0f)
private val T_STATUS = floatArrayOf(2.52f, 2.76f)
private val T_FALLBACK = floatArrayOf(0f, .48f, .62f, .74f)
private val V_FALLBACK_S = floatArrayOf(.6f, 1.04f, .98f, 1f)
private val V_FALLBACK_A = floatArrayOf(0f, 1f, 1f, 1f)
// The transition (T = seconds since the flight started; the board's 5 s loop with T0 at 20 %).
private val T_TAG_OUT = floatArrayOf(0f, .2f)
private val V_TAG_OUT_Y = floatArrayOf(0f, 10f)
private val T_GLOW_OUT = floatArrayOf(0f, .5f)
private val V_GLOW_OUT = floatArrayOf(.5f, 0f)
private val T_WORD_S = floatArrayOf(.10f, .40f, .675f)
private val T_WORD_A = floatArrayOf(.75f, .875f)
private val V_WORD_RX = floatArrayOf(0f, 22f, 0f)
private val T_CHIP_A = floatArrayOf(.75f, .85f)
private val T_RING = floatArrayOf(.45f, .525f, .80f, 1.05f)
private val V_RING = floatArrayOf(0f, 1f, .7f, 0f)
private val T_STREAK = floatArrayOf(.65f, .725f, 1.025f)
private val V_STREAK = floatArrayOf(0f, 1f, 0f)
private val T_LOGO_IN = floatArrayOf(.775f, .875f)
private val T_SNOW_OUT = floatArrayOf(1.5f, 2.5f)

class Splash(private val screen: Screen, private val host: FrameLayout, chipName: String?) {
    companion object {
        const val END = 2.8f            // the board's last move (status fully in)
        private const val SETTLE = .17f // after prepare: building the page may stall a frame or two, let that pass first
        private const val HOLD = SETTLE + .45f // the PC's name shown under the logo before everything flies
        const val COMP_X = 480f         // centre of the logo (tile + lower shell) on the board
        const val COMP_Y = 212.5f
    }

    private val ctx: Context = screen
    private val d = ctx.resources.displayMetrics.density
    val clock = SplashClock()
    private val xmas = Season.xmas()
    // "TV tắt ảnh động" (animator duration scale 0): a still frame, then a short fade.
    private val still = !ValueAnimator.areAnimatorsEnabled()

    /** True while the splash holds the remote: every key skips ahead instead. */
    var active = true
        private set

    private val root = FrameLayout(ctx)
    private val backdrop = Backdrop(ctx, xmas)
    private var egg: EggView? = null
    private var image: ImageView? = null
    private val glint = Glint(ctx)
    private val word = Wordmark(ctx, if (xmas) Color.WHITE else 0xFFF2E8D2.toInt())
    private val tag = ctx.text("GRAB · SUB · WATCH", 12f, W.SEMIBOLD, if (xmas) 0xFFF3D58E.toInt() else C.LIME).apply {
        typeface = Fonts.geistMono
        letterSpacing = .14f
    }
    private val greet: TextView? = if (xmas) ctx.text("Giáng sinh an lành ${Calendar.getInstance().get(Calendar.YEAR)}", 16f, W.SEMIBOLD, 0xFFF3D58E.toInt()) else null
    private val status = ctx.text("", 12f, W.REGULAR, C.MUTED).apply { gravity = Gravity.CENTER_HORIZONTAL }
    private val chip: LinearLayout? = chipName?.let { name ->
        ctx.row(7).apply {
            addView(View(ctx).apply { background = dot(C.OK) }, lin(7, 7, ctx))
            addView(ctx.text(name, 12f, W.REGULAR, C.INK2))
        }
    }
    private val snow: Snow? = if (xmas && !still) Snow(ctx) else null
    private val veil = View(ctx).apply { setBackgroundColor(C.GROUND) }

    private val createdNs = System.nanoTime()
    private var glState = 0             // 0 waiting for the first GL frame, 1 drawing, 2 no GL (picture instead)
    private var targets: SplashTargets? = null
    private var go: (() -> Unit)? = null
    private var swapNs = 0L
    private var prepared = false
    private var flight: Flight? = null
    private val pose = FloatArray(7)
    private var wordDx = 0f
    private var wordDy = 0f
    private var wordS = floatArrayOf(1f, 1f, 1f)
    private var chipDx = 0f
    private var chipDy = 0f
    private var overlayGone = false
    private var focused = false
    private var stopped = false

    private val tick = object : Choreographer.FrameCallback {
        override fun doFrame(ns: Long) {
            if (stopped || screen.isDestroyed) return
            if (!still) frame(ns)
            if (!stopped) Choreographer.getInstance().postFrameCallback(this)
        }
    }

    init {
        root.isFocusable = true
        root.isClickable = true
        root.addView(backdrop, FrameLayout.LayoutParams(-1, -1))
        if (still) {
            showPicture()
        } else {
            egg = EggView(ctx, xmas, clock, onFirstFrame = { if (glState == 0) glState = 1 }, onFail = { glFailed() })
            root.addView(egg, FrameLayout.LayoutParams(-1, -1))
        }
        root.addView(glint, FrameLayout.LayoutParams(-1, -1))
        word.cameraDistance = 600f * d
        root.addView(word, FrameLayout.LayoutParams(-2, -2, Gravity.CENTER_HORIZONTAL or Gravity.TOP).apply { topMargin = (348f * d - word.padTop).toInt() })
        root.addView(tag, FrameLayout.LayoutParams(-2, -2, Gravity.CENTER_HORIZONTAL or Gravity.TOP).apply { topMargin = ctx.dp(408) })
        greet?.let { root.addView(it, FrameLayout.LayoutParams(-2, -2, Gravity.CENTER_HORIZONTAL or Gravity.TOP).apply { topMargin = ctx.dp(434) }) }
        root.addView(status, FrameLayout.LayoutParams(-1, -2, Gravity.TOP).apply { topMargin = ctx.dp(486) })
        chip?.let { root.addView(it, FrameLayout.LayoutParams(-2, ctx.dp(16), Gravity.CENTER_HORIZONTAL or Gravity.TOP).apply { topMargin = ctx.dp(485) }) }
        snow?.let { root.addView(it, FrameLayout.LayoutParams(-1, -1)) }
        root.addView(veil, FrameLayout.LayoutParams(-1, -1))
        if (still) {
            veil.alpha = 0f
            backdrop.glowA = .5f
            chip?.alpha = 0f
        } else {
            for (v in listOfNotNull(word, tag, greet, status, chip)) v.alpha = 0f
            chip?.scaleX = 1.1f
            chip?.scaleY = 1.1f
            word.dotA = 0f
        }
        host.addView(root, FrameLayout.LayoutParams(-1, -1))
        screen.splash = this
        root.requestFocus()
        Choreographer.getInstance().postFrameCallback(tick)
    }

    /** What the TV is doing (connecting, looking for the PC, loading the library). */
    fun say(text: String) {
        if (swapNs == 0L && flight == null) status.text = text
    }

    /** The screen underneath is ready: fly once the egg has hatched. */
    fun ready(t: SplashTargets) {
        targets = t
        if (chip != null) status.text = "Đã kết nối" // the library is in; the PC's name takes this line next
        if (still) {
            active = false
            prepared = true
            t.prepare()
            t.focus()
            root.animate().alpha(0f).setDuration(200).withEndAction { finishAll() }.start()
        }
    }

    /** No screen to land on (PC off, TV removed): go elsewhere once the egg has hatched. */
    fun then(next: () -> Unit) {
        if (still) { finishAll(); next() } else go = next
    }

    /** A key during the splash: first to the hatched egg (and on to the flight when ready), then straight to the end. */
    fun skip() {
        if (still) return
        val now = System.nanoTime()
        when {
            flight != null -> finishNow()
            else -> {
                if (glState == 0) glFailed()
                if (clock.startNs == 0L || clock.t(now) < END) clock.startNs = now - (END * 1e9f).toLong()
                if (targets != null) swapNs = now - ((HOLD - .2f) * 1e9f).toLong()
            }
        }
    }

    private var lastNs = 0L
    private var steady = 0

    private fun frame(ns: Long) {
        val time = (ns - createdNs) / 1e9f
        val prev = lastNs
        lastNs = ns
        backdrop.time = time
        snow?.let { it.time = time; it.invalidate() }
        if (clock.startNs == 0L) {
            // Wait for the first GL frame so the drop is not half over when the picture appears.
            if (glState == 0 && time > 1.5f) glFailed()
            // Start on a steady screen: the launch can stall the first frames, and the drop would be over unseen.
            if (glState != 0) {
                steady = if (prev != 0L && ns - prev < 34_000_000L) steady + 1 else 0
                if (steady >= 4 || time > 2.2f) clock.startNs = ns
            }
            backdrop.invalidate()
            return
        }
        val t = clock.t(ns)
        val f = flight
        if (f == null) {
            hatch(t)
            if (t >= END) {
                val next = go
                if (next != null) {
                    go = null
                    next()
                    return
                }
                val tg = targets
                if (tg != null) {
                    if (swapNs == 0L) swapNs = ns
                    if (!prepared) { prepared = true; tg.prepare() }
                    val since = (ns - swapNs) / 1e9f
                    if (chip != null) {
                        status.alpha = 1f - clamp01((since - SETTLE) / .1f)
                        chip.alpha = clamp01((since - SETTLE - .025f) / .125f)
                    }
                    if (since >= HOLD) startFlight(ns, tg)
                }
            }
        } else {
            fly((ns - f.ns) / 1e9f, f)
        }
        backdrop.invalidate()
    }

    /** The egg's part of the board that is drawn with views: light, rays, glint, word, tagline, status. */
    private fun hatch(t: Float) {
        veil.alpha = key(t, T_VEIL, V10)
        backdrop.glowA = key(t, T_GLOW, V_GLOW_A, Ease.out)
        backdrop.glowS = key(t, T_GLOW, V_GLOW_S, Ease.out)
        backdrop.raysA = key(t, T_RAYS_A, V_RAYS_A, Ease.out)
        backdrop.raysS = key(t, T_RAYS_S, V_RAYS_S, Ease.out)
        glint.a = key(t, T_GLINT, V_GLINT_A, Ease.out)
        glint.dx = key(t, T_GLINT, V_GLINT_X, Ease.out)
        glint.s = key(t, T_GLINT, V_GLINT_S, Ease.out)
        glint.invalidate()
        image?.let { img ->
            img.alpha = key(t, T_FALLBACK, V_FALLBACK_A, Ease.eggIn)
            val s = key(t, T_FALLBACK, V_FALLBACK_S, Ease.eggIn)
            img.scaleX = s
            img.scaleY = s
        }
        word.alpha = key(t, T_WORD, V01, Ease.rise)
        word.translationY = key(t, T_WORD, V_WORD_Y, Ease.rise) * d
        word.rotationX = key(t, T_WORD, V_WORD_R, Ease.rise)
        val ws = key(t, T_WORD, V_WORD_S, Ease.rise)
        word.scaleX = ws
        word.scaleY = ws
        word.dotDy = key(t, T_DOT, V_DOT_Y, Ease.dot) * d
        word.dotSx = key(t, T_DOT, V_DOT_SX, Ease.dot)
        word.dotSy = key(t, T_DOT, V_DOT_SY, Ease.dot)
        word.dotA = key(t, T_DOT_A, V01, Ease.dot)
        word.invalidate()
        val ta = key(t, T_TAG, V01, Ease.out)
        val ty = key(t, T_TAG, V_TAG_Y, Ease.out) * d
        for (v in listOfNotNull(tag, greet)) { v.alpha = ta; v.translationY = ty }
        if (swapNs == 0L) status.alpha = key(t, T_STATUS, V01)
    }

    private class Box(val x: Float, val y: Float, val w: Float, val h: Float) {
        val cx get() = x + w / 2
        val cy get() = y + h / 2
    }

    /** Where a view is, in board dp relative to the splash. */
    private fun box(v: View): Box {
        val a = IntArray(2)
        val r = IntArray(2)
        v.getLocationInWindow(a)
        root.getLocationInWindow(r)
        return Box((a[0] - r[0]) / d, (a[1] - r[1]) / d, v.width / d, v.height / d)
    }

    private fun startFlight(ns: Long, tg: SplashTargets) {
        val logo = box(tg.logo)
        val size = (logo.w + logo.h) / 2f
        // The egg composition lands on logo_mark: its centre sits at (32, 33.4) of the 64 box, 0.0048 per dp of size.
        val f = Flight(ns, COMP_X, COMP_Y, logo.x + size * 32f / 64f, logo.y + size * 33.4f / 64f, .0048f * size, arc = !tg.home)
        val wb = box(word)
        val wordCx = wb.x + wb.w / 2f
        val wordCy = wb.y + (word.padTop / d) + 24f
        val target = box(tg.word)
        wordDx = target.cx - wordCx
        wordDy = target.cy - wordCy
        val sW = tg.word.textSize / d / 48f
        wordS = floatArrayOf(1f, (1f + sW) / 2f - .045f, sW)
        if (chip != null && tg.chip != null) {
            val from = box(chip)
            val to = box(tg.chip)
            chipDx = to.cx - from.cx
            chipDy = to.cy - from.cy
        }
        backdrop.irisX = logo.cx
        backdrop.irisY = logo.cy
        backdrop.streak = tg.home
        backdrop.raysA = 0f
        glint.a = 0f
        tg.logo.alpha = 0f
        tg.word.alpha = 0f
        tg.chip?.alpha = 0f
        flight = f
        clock.flight = f
        tg.intro()
    }

    private fun fly(T: Float, f: Flight) {
        val tg = targets ?: return
        if (!overlayGone) {
            veil.alpha = 0f
            val ta = key(T, T_TAG_OUT, V10, Ease.out)
            val ty = key(T, T_TAG_OUT, V_TAG_OUT_Y, Ease.out) * d
            for (v in listOfNotNull(tag, greet)) { v.alpha = ta; v.translationY = ty }
            if (chip == null) status.alpha = key(T, T_TAG_OUT, V10)
            backdrop.glowA = key(T, T_GLOW_OUT, V_GLOW_OUT)
            image?.let { img ->
                f.pose(T, pose)
                img.translationX = (pose[0] - COMP_X) * d
                img.translationY = (pose[1] - COMP_Y) * d
                img.scaleX = pose[3]
                img.scaleY = pose[3]
                img.rotationX = pose[4]
                img.rotationY = pose[5]
                img.alpha = pose[6]
            }
            // The word: same path as the logo, a little later, tipping back as it shrinks.
            val pw = clamp01((T - .10f) / .575f)
            word.translationX = wordDx * Ease.flyX.getInterpolation(pw) * d
            word.translationY = wordDy * Ease.flyY.getInterpolation(pw) * d
            val s = key(T, T_WORD_S, wordS, Ease.shrinkA, Ease.shrinkB)
            word.scaleX = s
            word.scaleY = s
            word.rotationX = key(T, T_WORD_S, V_WORD_RX, Ease.shrinkA, Ease.shrinkB)
            word.alpha = key(T, T_WORD_A, V10)
            chip?.let { c ->
                val pc = clamp01((T - .15f) / .6f)
                c.translationX = chipDx * Ease.chipX.getInterpolation(pc) * d
                c.translationY = chipDy * Ease.chipY.getInterpolation(pc) * d
                val cs = 1.1f - .1f * Ease.out.getInterpolation(pc)
                c.scaleX = cs
                c.scaleY = cs
                c.alpha = key(T, T_CHIP_A, V10)
            }
            backdrop.irisR = 1100f * Ease.flyX.getInterpolation(clamp01((T - .45f) / .6f))
            backdrop.ringA = key(T, T_RING, V_RING)
            backdrop.streakA = key(T, T_STREAK, V_STREAK, Ease.out)
            backdrop.streakX = 780f * Ease.out.getInterpolation(clamp01((T - .65f) / .375f))
        }
        tg.logo.alpha = key(T, T_LOGO_IN, V01)
        tg.word.alpha = key(T, T_WORD_A, V01)
        tg.chip?.alpha = key(T, T_CHIP_A, V01)
        if (T >= 1.05f && !overlayGone) removeOverlay()
        if (T >= 1.30f && !focused) focusUnder(tg)
        snow?.alpha = key(T, T_SNOW_OUT, V10)
        if (T >= (if (snow != null) 2.5f else 1.30f)) finishAll()
    }

    private fun focusUnder(tg: SplashTargets) {
        focused = true
        active = false
        root.isFocusable = false
        tg.focus()
    }

    /** Skip during the flight: everything in place at once. */
    private fun finishNow() {
        val tg = targets ?: return
        removeOverlay()
        tg.logo.alpha = 1f
        tg.word.alpha = 1f
        tg.chip?.alpha = 1f
        if (!focused) focusUnder(tg)
        finishAll()
    }

    /** Everything but the snow goes (the GL view with it, which ends the GL thread). */
    private fun removeOverlay() {
        overlayGone = true
        for (v in listOfNotNull(backdrop, egg, image, glint, word, tag, greet, status, chip, veil)) root.removeView(v)
        egg = null
    }

    private fun finishAll() {
        if (stopped) return
        stopped = true
        active = false
        host.removeView(root)
        if (screen.splash === this) screen.splash = null
    }

    /** No GL on this TV (or it failed): the flat logo takes the egg's place and does the same flight. */
    private fun glFailed() {
        if (glState == 2 || overlayGone) return
        glState = 2
        egg?.let { root.removeView(it) }
        egg = null
        showPicture()
    }

    private fun showPicture() {
        // logo_mark at 208 dp has the egg composition's size (scale 0.0048 per dp); its centre (32, 33.4)/64 on COMP.
        val size = 208f
        val img = ImageView(ctx).apply {
            setImageResource(R.drawable.logo_mark)
            scaleType = ImageView.ScaleType.FIT_CENTER
            pivotX = size * 32f / 64f * d
            pivotY = size * 33.4f / 64f * d
            cameraDistance = 900f * d
            if (!still) alpha = 0f
        }
        image = img
        val index = root.indexOfChild(backdrop) + 1
        root.addView(img, index, abs(COMP_X - size * 32f / 64f, COMP_Y - size * 33.4f / 64f, size, size, ctx))
    }
}

/** Pseudo-random numbers of the board (same dust and snow as the design). */
private fun rnd(i: Int, k: Int): Float {
    val x = sin(i * 12.9898 + k * 78.233) * 43758.5453
    return (x - floor(x)).toFloat()
}

/** Background light, rays of the burst, rising dust, the ring that opens onto the screen underneath. */
private class Backdrop(ctx: Context, private val xmas: Boolean) : View(ctx) {
    private val d = ctx.resources.displayMetrics.density
    var time = 0f
    var glowA = 0f
    var glowS = 1f
    var raysA = 0f
    var raysS = 1f
    var irisX = 0f
    var irisY = 0f
    var irisR = 0f
    var ringA = 0f
    var streak = false
    var streakA = 0f
    var streakX = 0f

    private val bg = Paint()
    private val glow = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        shader = RadialGradient(0f, 0f, 230f * d, intArrayOf(0x80F3D58E.toInt(), 0x00F3D58E), floatArrayOf(0f, .66f), Shader.TileMode.CLAMP)
    }
    private val ray = Paint(Paint.ANTI_ALIAS_FLAG)
    private val mote = Paint(Paint.ANTI_ALIAS_FLAG)
    private val ringGlow = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE; strokeWidth = 9f * d; color = 0x47D7FF61 }
    private val ring = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE; strokeWidth = 2f * d; color = 0xE6F3D58E.toInt() }
    private val streakPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        shader = RadialGradient(0f, 0f, 80f * d, intArrayOf(0x57F3D58E, 0x00F3D58E), floatArrayOf(0f, .7f), Shader.TileMode.CLAMP)
    }
    private val hole = Path()
    private val rect = RectF()
    private val dust = List(18) { i ->
        floatArrayOf(Math.round(80 + rnd(i, 1) * 800).toFloat(), Math.round(300 + rnd(i, 3) * 240).toFloat(), 2f + Math.round(rnd(i, 2) * 3),
            .35f + rnd(i, 4) * .45f, 6f + rnd(i, 5) * 6f, rnd(i, 6) * 10f)
    }

    override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
        // radial-gradient(circle at 50% 38%, inner 0%, ground 62%) over the whole screen (farthest corner).
        val cx = w / 2f
        val cy = h * .38f
        val far = sqrt(cx * cx + (h - cy) * (h - cy))
        bg.shader = RadialGradient(cx, cy, far, if (xmas) intArrayOf(0xFF193826.toInt(), 0xFF0B120E.toInt()) else intArrayOf(0xFF2B2117.toInt(), C.GROUND),
            floatArrayOf(0f, if (xmas) .64f else .62f), Shader.TileMode.CLAMP)
    }

    override fun onDraw(c: Canvas) {
        val clip = irisR > 0f
        if (clip) {
            c.save()
            hole.reset()
            hole.addCircle(irisX * d, irisY * d, irisR * d, Path.Direction.CW)
            c.clipOutPath(hole)
        }
        c.drawRect(0f, 0f, width.toFloat(), height.toFloat(), bg)
        if (glowA > 0f) {
            c.save()
            c.translate(480f * d, 220f * d)
            c.scale(glowS, glowS)
            glow.alpha = (glowA * 255).toInt()
            c.drawCircle(0f, 0f, 230f * d, glow)
            c.restore()
        }
        if (raysA > 0f) {
            c.save()
            c.translate(480f * d, 150f * d)
            c.scale(raysS, raysS)
            for (i in 0 until 14) {
                c.save()
                c.rotate(Math.round(i * 360f / 14).toFloat())
                ray.color = if (i % 2 == 1) C.LIME else 0xFFF3D58E.toInt()
                ray.alpha = (raysA * 255).toInt()
                rect.set(-2f * d, -96f * d, 2f * d, (-96f + if (i % 2 == 1) 30f else 42f) * d)
                c.drawRoundRect(rect, 2f * d, 2f * d, ray)
                c.restore()
            }
            c.restore()
        }
        if (!xmas) {
            for (m in dust) {
                val p = ((time + m[5]) / m[4]).let { it - floor(it) }
                val a = if (p < .15f) p / .15f else if (p > .85f) (1f - p) / .15f else 1f
                mote.color = 0xF3D58E or ((m[3] * a * 255).toInt() shl 24)
                val r = m[2] / 2f
                c.drawCircle((m[0] + r) * d, (m[1] - 260f * p + r) * d, r * d, mote)
            }
        }
        if (clip) {
            c.restore()
            if (ringA > 0f) {
                ringGlow.alpha = (ringA * 0x47).toInt()
                ring.alpha = (ringA * 0xE6).toInt()
                c.drawCircle(irisX * d, irisY * d, irisR * d, ringGlow)
                c.drawCircle(irisX * d, irisY * d, irisR * d, ring)
            }
        }
        if (streak && streakA > 0f) {
            c.save()
            c.translate((100f + streakX) * d, 39f * d)
            c.scale(1f, 50f / 160f)
            streakPaint.alpha = (streakA * 255).toInt()
            c.drawCircle(0f, 0f, 80f * d, streakPaint)
            c.restore()
        }
    }
}

/** The little star that slides over the egg as it lands. */
private class Glint(ctx: Context) : View(ctx) {
    private val d = ctx.resources.displayMetrics.density
    var a = 0f
    var dx = 0f
    var s = 1f
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = 0xFFFFFBEA.toInt() }
    private val star = Path().apply {
        moveTo(12f, 1f); lineTo(13.6f, 10.4f); lineTo(23f, 12f); lineTo(13.6f, 13.6f); lineTo(12f, 23f)
        lineTo(10.4f, 13.6f); lineTo(1f, 12f); lineTo(10.4f, 10.4f); close()
    }

    override fun onDraw(c: Canvas) {
        if (a <= 0f) return
        c.save()
        c.translate((511f + dx) * d, 155f * d)
        val k = s * d * 22f / 24f
        c.scale(k, k)
        c.translate(-12f, -12f)
        paint.alpha = (a * 255).toInt()
        c.drawPath(star, paint)
        c.restore()
    }
}

/** Falling snow (Christmas): over everything, it fades once the screen underneath is there. */
private class Snow(ctx: Context) : View(ctx) {
    private val d = ctx.resources.displayMetrics.density
    var time = 0f
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG)
    private val flakes = List(26) { i ->
        floatArrayOf(Math.round(rnd(i, 8) * 940).toFloat(), 3f + Math.round(rnd(i, 7) * 4), .45f + rnd(i, 9) * .5f, 6f + rnd(i, 10) * 5f, rnd(i, 11) * 10f)
    }

    override fun onDraw(c: Canvas) {
        for (f in flakes) {
            val p = ((time + f[4]) / f[3]).let { it - floor(it) }
            paint.color = 0xFFFFFF or ((f[2] * 255).toInt() shl 24)
            val r = f[1] / 2f
            c.drawCircle((f[0] + 40f * p + r) * d, (-30f + 610f * p + r) * d, r * d, paint)
        }
    }
}

/** "VıSUBLY" in Bricolage with the gold egg as the dot of the i (it drops in last). */
class Wordmark(ctx: Context, color: Int) : View(ctx) {
    private val d = ctx.resources.displayMetrics.density
    val padTop = 60f * d                       // room for the dot to drop from
    var dotDy = 0f
    var dotSx = 1f
    var dotSy = 1f
    var dotA = 1f
    private val text = "VıSUBLY"
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        typeface = Fonts.bricolage
        textSize = 48f * d
        letterSpacing = -.02f
        this.color = color
    }
    private val textW = paint.measureText(text)
    private val iX = paint.measureText("V") + paint.measureText("ı") / 2f
    private val xHeight = Rect().also { paint.getTextBounds("x", 0, 1, it) }.let { -it.top.toFloat() }
    private val dotPath = Path().apply {
        // border-radius 50% / 60% 40% on 13 × 17: a taller top half than bottom half.
        val w = 13f * d
        val h = 17f * d
        arcTo(RectF(0f, 0f, w, 1.2f * h), 180f, 180f, true)
        arcTo(RectF(0f, h - .8f * h, w, h), 0f, 180f, false)
        close()
    }
    private val dotPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        shader = RadialGradient(.34f * 13f * d, .28f * 17f * d, 14.9f * d, intArrayOf(0xFFF3D58E.toInt(), 0xFFE2B04A.toInt(), 0xFF8F6B25.toInt()),
            floatArrayOf(0f, .42f, 1f), Shader.TileMode.CLAMP)
    }

    override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
        setMeasuredDimension((textW + 8f * d).toInt(), (padTop + 56f * d).toInt())
    }

    override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
        pivotX = w / 2f
        pivotY = padTop + 24f * d       // the middle of the letters, not of the room above them
    }

    private fun baseline(): Float {
        val fm = paint.fontMetrics
        return padTop + (48f * d - (fm.descent - fm.ascent)) / 2f - fm.ascent
    }

    override fun onDraw(c: Canvas) {
        val base = baseline()
        c.drawText(text, 4f * d, base, paint)
        if (dotA <= 0f) return
        c.save()
        c.translate(4f * d + iX - 6.5f * d, base - xHeight - 3f * d - 17f * d + dotDy)
        c.scale(dotSx, dotSy, 6.5f * d, 8.5f * d)
        dotPaint.alpha = (clamp01(dotA) * 255).toInt()
        c.drawPath(dotPath, dotPaint)
        c.restore()
    }
}

/** A screen's own entrance under the splash: from below (or the side) into place, after delayMs. */
fun View.rise(delayMs: Long, dy: Float = 18f, dx: Float = 0f) {
    alpha = 0f
    translationX = dx * resources.displayMetrics.density
    translationY = dy * resources.displayMetrics.density
    animate().alpha(1f).translationX(0f).translationY(0f).setStartDelay(delayMs).setDuration(400).setInterpolator(Ease.rise).start()
}
