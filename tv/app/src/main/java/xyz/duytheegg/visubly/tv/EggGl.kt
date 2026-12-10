package xyz.duytheegg.visubly.tv

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RectF
import android.graphics.SurfaceTexture
import android.opengl.EGL14
import android.opengl.EGLConfig
import android.opengl.GLES20
import android.opengl.GLUtils
import android.opengl.Matrix
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.view.Choreographer
import android.view.TextureView
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.PI
import kotlin.math.acos
import kotlin.math.atan
import kotlin.math.cos
import kotlin.math.floor
import kotlin.math.sin
import kotlin.math.sqrt

// The splash's 3D logo with OpenGL ES 2 on a transparent TextureView, so the views under it (the background light)
// and over it (word, snow) stay ordinary views and the logo can fly over Trang chủ. World units are dp, the origin is
// the middle of the screen, y up; the camera 1200 dp away sees the z = 0 plane at exactly 1 dp per dp.
//
// The egg (board TvSplash): 168 × 218 dp, its widest point 21.8 dp below the middle (top half 130.8 tall, bottom
// half 87.2). It splits along a zigzag of 8 teeth around it; the top (the "lid") flies off and the Vi tile spins up
// out of the lower shell. The shell is tilted 12° towards the camera so the opening shows, like the board's rim.

/** The GL logo. onFirstFrame: drawing works (the splash clock may start). onFail: no GL here, use the picture. */
class EggView(ctx: Context, private val xmas: Boolean, private val clock: SplashClock,
              private val onFirstFrame: () -> Unit, private val onFail: () -> Unit) : TextureView(ctx), TextureView.SurfaceTextureListener {
    private var renderer: EggRenderer? = null

    init {
        isOpaque = false
        surfaceTextureListener = this
    }

    override fun onSurfaceTextureAvailable(st: SurfaceTexture, width: Int, height: Int) {
        renderer = EggRenderer(st, width, height, resources.displayMetrics.density, xmas, clock, onFirstFrame, onFail).also { it.start() }
    }

    override fun onSurfaceTextureSizeChanged(st: SurfaceTexture, width: Int, height: Int) {
        renderer?.resize(width, height)
    }

    override fun onSurfaceTextureDestroyed(st: SurfaceTexture): Boolean {
        renderer?.stop()
        renderer = null
        return false // the GL thread releases it after its last frame
    }

    override fun onSurfaceTextureUpdated(st: SurfaceTexture) {}
}

// ---- Shape of the egg -----------------------------------------------------------------------------------------------

private const val RX = 84.0
private const val TOP = 130.8
private const val BOT = 87.2
private const val YW = -21.8
private const val INNER = .92     // inside of the shell = outside scaled
private const val TILT = 12f      // shell tilted towards the camera
private const val COLS = 96       // around (12 per tooth: the teeth tips fall on columns)
private const val ROWS = 24

/** Height of the crack at angle th (0 = right, π/2 = front): 8 teeth, 10 dp up and down around y = 1. */
private fun crackY(th: Double): Double {
    val f = (th / (2 * PI) * 8).let { it - floor(it) }
    val tri = if (f < .5) 1 - 4 * f else -3 + 4 * f
    return 1 - 10 * tri
}

private fun crackPhi(th: Double): Double = acos(((crackY(th) - YW) / TOP).coerceIn(-1.0, 1.0))

/** Point on the egg at polar angle phi (0 top, π bottom) and th, scaled by k; normal of the outside. */
private fun eggPoint(phi: Double, th: Double, k: Double, out: DoubleArray) {
    val c = cos(phi)
    val s = sin(phi)
    val b = if (c >= 0) TOP else BOT
    val r = RX * s
    out[0] = r * cos(th) * k
    out[1] = (YW + b * c) * k
    out[2] = r * sin(th) * k
    val nr = s / RX
    val ny = c / b
    val len = sqrt(nr * nr + ny * ny)
    out[3] = nr * cos(th) / len
    out[4] = ny / len
    out[5] = nr * sin(th) / len
}

/** Interleaved pos3 nrm3 uv2 + triangle indices, in GPU buffers. */
private class Mesh(data: FloatArray, idx: ShortArray) {
    val vbo: Int
    val ibo: Int
    val count = idx.size

    init {
        val ids = IntArray(2)
        GLES20.glGenBuffers(2, ids, 0)
        vbo = ids[0]
        ibo = ids[1]
        val fb = ByteBuffer.allocateDirect(data.size * 4).order(ByteOrder.nativeOrder()).asFloatBuffer().put(data)
        fb.position(0)
        GLES20.glBindBuffer(GLES20.GL_ARRAY_BUFFER, vbo)
        GLES20.glBufferData(GLES20.GL_ARRAY_BUFFER, data.size * 4, fb, GLES20.GL_STATIC_DRAW)
        val sb = ByteBuffer.allocateDirect(idx.size * 2).order(ByteOrder.nativeOrder()).asShortBuffer().put(idx)
        sb.position(0)
        GLES20.glBindBuffer(GLES20.GL_ELEMENT_ARRAY_BUFFER, ibo)
        GLES20.glBufferData(GLES20.GL_ELEMENT_ARRAY_BUFFER, idx.size * 2, sb, GLES20.GL_STATIC_DRAW)
    }
}

private class MeshBuilder {
    private var v = FloatArray(4096)
    private var vn = 0
    private var i = ShortArray(4096)
    private var inn = 0
    val vertices get() = vn / 8

    fun vert(x: Double, y: Double, z: Double, nx: Double, ny: Double, nz: Double, u: Double = 0.0, w: Double = 0.0) {
        if (vn + 8 > v.size) v = v.copyOf(v.size * 2)
        v[vn++] = x.toFloat(); v[vn++] = y.toFloat(); v[vn++] = z.toFloat()
        v[vn++] = nx.toFloat(); v[vn++] = ny.toFloat(); v[vn++] = nz.toFloat()
        v[vn++] = u.toFloat(); v[vn++] = w.toFloat()
    }

    fun tri(a: Int, b: Int, c: Int) {
        if (inn + 3 > i.size) i = i.copyOf(i.size * 2)
        i[inn++] = a.toShort(); i[inn++] = b.toShort(); i[inn++] = c.toShort()
    }

    /** Quads of a (rows + 1) × (cols + 1) grid added in row order, counter-clockwise seen from the outside. */
    fun grid(start: Int, rows: Int, cols: Int) {
        for (j in 0 until rows) for (k in 0 until cols) {
            val a = start + j * (cols + 1) + k
            val c = a + cols + 1
            tri(a, c, a + 1)
            tri(a + 1, c, c + 1)
        }
    }

    fun build() = Mesh(v.copyOf(vn), i.copyOf(inn))
}

/** One side of the shell: the lower part (below the crack) or the lid (above it), outside or inside. */
private fun shell(lid: Boolean, k: Double): Mesh {
    val b = MeshBuilder()
    val p = DoubleArray(6)
    for (j in 0..ROWS) {
        val t = j.toDouble() / ROWS
        for (c in 0..COLS) {
            val th = 2 * PI * c / COLS
            val pc = crackPhi(th)
            // Rows close together near the crack, where the edge zigzags.
            val phi = if (lid) pc * (1 - Math.pow(t, 1.5)) else PI - (PI - pc) * (1 - Math.pow(1 - t, 1.5))
            eggPoint(phi, th, k, p)
            b.vert(p[0], p[1], p[2], p[3], p[4], p[5])
        }
    }
    b.grid(0, ROWS, COLS)
    return b.build()
}

/** The cut edge between outside and inside along the crack (facing up on the lower part, down on the lid). */
private fun rim(lid: Boolean): Mesh {
    val b = MeshBuilder()
    val o = DoubleArray(6)
    val e = DoubleArray(6)
    val n = DoubleArray(6)
    for (j in 0..1) for (c in 0..COLS) {
        val th = 2 * PI * c / COLS
        val pc = crackPhi(th)
        eggPoint(pc, th, if (j == 0) 1.0 else INNER, o)
        // Normal: along the shell, away from the part (up for the lower part, down for the lid).
        eggPoint(pc, th, 1.0, e)
        eggPoint(if (lid) pc + .02 else pc - .02, th, 1.0, n)
        val nx = n[0] - e[0]
        val ny = n[1] - e[1]
        val nz = n[2] - e[2]
        val len = sqrt(nx * nx + ny * ny + nz * nz)
        b.vert(o[0], o[1], o[2], nx / len, ny / len, nz / len)
    }
    b.grid(0, 1, COLS)
    return b.build()
}

// ---- The Vi tile: a rounded square 110.25 dp wide, 12 dp thick ----------------------------------------------------

private const val TILE_H = 55.125
private const val TILE_R = 25.6
private const val TILE_Z = 6.0

private fun outline(): List<DoubleArray> {
    val c = TILE_H - TILE_R
    val pts = ArrayList<DoubleArray>()
    for (k in 0..3) {
        val cx = if (k == 0 || k == 3) c else -c
        val cy = if (k < 2) c else -c
        for (s in 0..8) {
            val a = (k * 90 + s * 90.0 / 8) * PI / 180
            pts += doubleArrayOf(cx + TILE_R * cos(a), cy + TILE_R * sin(a), cos(a), sin(a))
        }
    }
    return pts
}

private fun tileFace(front: Boolean): Mesh {
    val b = MeshBuilder()
    val z = if (front) TILE_Z else -TILE_Z
    val nz = if (front) 1.0 else -1.0
    b.vert(0.0, 0.0, z, 0.0, 0.0, nz, .5, .5)
    val pts = outline()
    for (p in pts) {
        val u = if (front) (p[0] + TILE_H) / (2 * TILE_H) else (TILE_H - p[0]) / (2 * TILE_H)
        b.vert(p[0], p[1], z, 0.0, 0.0, nz, u, (TILE_H - p[1]) / (2 * TILE_H))
    }
    for (k in pts.indices) b.tri(0, k + 1, (k + 1) % pts.size + 1)
    return b.build()
}

private fun tileSides(): Mesh {
    val b = MeshBuilder()
    val pts = outline()
    for (p in pts) {
        b.vert(p[0], p[1], TILE_Z, p[2], p[3], 0.0)
        b.vert(p[0], p[1], -TILE_Z, p[2], p[3], 0.0)
    }
    for (k in pts.indices) {
        val a = k * 2
        val c = ((k + 1) % pts.size) * 2
        b.tri(a, a + 1, c)
        b.tri(c, a + 1, c + 1)
    }
    return b.build()
}

private fun sphere(r: Double): Mesh {
    val b = MeshBuilder()
    val rows = 10
    val cols = 16
    for (j in 0..rows) {
        val phi = PI * j / rows
        for (c in 0..cols) {
            val th = 2 * PI * c / cols
            val nx = sin(phi) * cos(th)
            val ny = cos(phi)
            val nz = sin(phi) * sin(th)
            b.vert(nx * r, ny * r, nz * r, nx, ny, nz)
        }
    }
    b.grid(0, rows, cols)
    return b.build()
}

/** The board's tile art (SVG viewBox 256, tile 16..240) drawn into a 512 px texture covering the tile. */
private fun tileArt(front: Boolean): Bitmap {
    val bmp = Bitmap.createBitmap(512, 512, Bitmap.Config.ARGB_8888)
    val c = Canvas(bmp)
    val p = Paint(Paint.ANTI_ALIAS_FLAG)
    c.drawColor(if (front) 0xFF1A1620.toInt() else 0xFF241F2C.toInt())
    val s = 512f / 224f
    c.scale(s, s)
    c.translate(-16f, -16f)
    fun poly(vararg xy: Float) = Path().apply { moveTo(xy[0], xy[1]); var k = 2; while (k < xy.size) { lineTo(xy[k], xy[k + 1]); k += 2 }; close() }
    if (front) {
        c.translate(0f, -4f)
        p.color = 0xFFFFFFFF.toInt()
        p.style = Paint.Style.FILL_AND_STROKE
        p.strokeJoin = Paint.Join.ROUND
        p.strokeWidth = 8f
        c.drawPath(poly(54f, 54f, 84f, 54f, 102f, 108f, 120f, 54f, 150f, 54f, 118f, 150f, 86f, 150f), p)
        p.style = Paint.Style.FILL
        c.drawRoundRect(RectF(170f, 94f, 200f, 154f), 9f, 9f, p)
        p.color = 0xFFF5C842.toInt()
        p.style = Paint.Style.FILL_AND_STROKE
        p.strokeWidth = 4f
        c.drawPath(poly(185f, 44f, 190.58f, 56.31f, 204.02f, 57.82f, 194.04f, 66.94f, 196.76f, 80.18f, 185f, 73.5f, 173.24f, 80.18f, 175.96f, 66.94f, 165.98f, 57.82f, 179.42f, 56.31f), p)
        p.style = Paint.Style.FILL
        p.color = 0xFFD7FF61.toInt()
        c.drawRoundRect(RectF(56f, 176f, 200f, 196f), 10f, 10f, p)
    } else {
        p.style = Paint.Style.STROKE
        p.strokeWidth = 6f
        p.color = 0xFF8F6B25.toInt()
        c.drawRoundRect(RectF(16f, 16f, 240f, 240f), 52f, 52f, p)
        p.style = Paint.Style.FILL
        p.color = 0xFFE2B04A.toInt()
        c.drawOval(RectF(94f, 84f, 162f, 172f), p)
        p.color = 0xFFF3D58E.toInt()
        c.drawOval(RectF(106f, 97f, 130f, 127f), p)
    }
    return bmp
}

// ---- Shell pieces that burst out of the crack -----------------------------------------------------------------------

/** A board shard: box (left, top, w, h) on the 168 × 218 egg, clip triangle in %, flight (CSS axes), colour. */
private class Shard(val l: Float, val t: Float, val w: Float, val h: Float, val pts: FloatArray,
                    val dx: Float, val dy: Float, val dz: Float, val ax: Float, val ay: Float, val az: Float, val deg: Float, val color: Int) {
    var mesh: Mesh? = null
    var cx = 0f
    var cy = 0f
    var cz = 0f
}

private val SHARDS = listOf(
    Shard(72f, 96f, 16f, 12f, floatArrayOf(0f, 0f, 1f, .3f, .6f, 1f), -170f, -70f, 140f, 1f, .6f, .2f, -320f, 0xE2B04A),
    Shard(86f, 98f, 18f, 14f, floatArrayOf(.2f, 0f, 1f, .5f, 0f, 1f), 160f, -90f, 90f, .4f, 1f, .3f, 300f, 0xF3D58E),
    Shard(76f, 92f, 12f, 12f, floatArrayOf(.5f, 0f, 1f, 1f, 0f, .7f), -90f, -190f, 40f, 1f, .2f, .6f, 240f, 0xC8952F),
    Shard(90f, 92f, 14f, 10f, floatArrayOf(0f, .2f, 1f, 0f, .7f, 1f), 110f, -200f, -60f, .2f, 1f, 1f, -280f, 0xE2B04A),
    Shard(66f, 102f, 15f, 13f, floatArrayOf(0f, 0f, 1f, .4f, .3f, 1f), -200f, 30f, 70f, 1f, 1f, 0f, 220f, 0x8F6B25),
    Shard(96f, 102f, 13f, 15f, floatArrayOf(.4f, 0f, 1f, 1f, 0f, .8f), 205f, 20f, -40f, .6f, .3f, 1f, -250f, 0xF3D58E),
    Shard(82f, 90f, 10f, 10f, floatArrayOf(0f, 0f, 1f, .5f, .2f, 1f), 24f, -230f, 110f, 1f, .5f, .5f, 330f, 0xFFF1B8))

private const val SHARD_SCALE = 1.3f // the board's 10-18 px pieces read better a little bigger on a TV

/** Front of the egg (untilted) at local (x, y): where the shards start. */
private fun frontZ(x: Double, y: Double): Double {
    val b = if (y >= YW) TOP else BOT
    val q = 1 - ((y - YW) / b).let { it * it }
    val r = RX * sqrt(q.coerceAtLeast(0.0))
    return sqrt((r * r - x * x).coerceAtLeast(0.0))
}

// ---- Shading ------------------------------------------------------------------------------------------------------

private const val VS = """
uniform mat4 uMvp;
uniform mat4 uModel;
attribute vec3 aPos;
attribute vec3 aNrm;
attribute vec2 aUv;
varying vec3 vN;
varying vec3 vW;
varying vec3 vL;
varying vec2 vUv;
void main() {
  vW = (uModel * vec4(aPos, 1.0)).xyz;
  vN = (uModel * vec4(aNrm, 0.0)).xyz;
  vL = aPos;
  vUv = aUv;
  gl_Position = uMvp * vec4(aPos, 1.0);
}
"""

// Kinds: 0 gold outside, 1 inside, 2 cut edge, 3 textured (tile faces), 4 flat colour (tile sides, shards),
// 5 red outside (Christmas lid), 6 white fur (pompom).
private const val FS = """
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
uniform float uKind;
uniform float uAlpha;
uniform vec3 uColor;
uniform vec3 uColor2;
uniform vec3 uEye;
uniform vec2 uCrack;
uniform vec2 uShine;
uniform sampler2D uTex;
varying vec3 vN;
varying vec3 vW;
varying vec3 vL;
varying vec2 vUv;
const vec3 L = vec3(-0.4397, 0.6351, 0.6351);
const vec3 G0 = vec3(0.561, 0.420, 0.145);
const vec3 G1 = vec3(0.886, 0.690, 0.290);
const vec3 G2 = vec3(0.953, 0.835, 0.557);
const vec3 R0 = vec3(0.478, 0.102, 0.078);
const vec3 R1 = vec3(0.784, 0.216, 0.176);
const vec3 R2 = vec3(0.941, 0.478, 0.431);
vec3 ramp(vec3 a, vec3 b, vec3 c, float d) { return d < 0.5 ? mix(a, b, d * 2.0) : mix(b, c, d * 2.0 - 1.0); }
void main() {
  int k = int(uKind + 0.5);
  vec3 N = normalize(vN);
  vec3 V = normalize(uEye - vW);
  if (k <= 1 || k == 5) { if (!gl_FrontFacing) N = -N; } else if (dot(N, V) < 0.0) N = -N;
  float dif = max(dot(N, L), 0.0);
  float spec = pow(max(dot(N, normalize(L + V)), 0.0), 40.0);
  float fres = pow(1.0 - max(dot(N, V), 0.0), 3.0);
  vec3 col;
  if (k == 0 || k == 5) {
    float d = clamp(0.1 + dif, 0.0, 1.0);
    col = k == 0 ? ramp(G0, G1, G2, d) : ramp(R0, R1, R2, d);
    col += spec * 0.55 * vec3(1.0, 0.97, 0.86) + fres * 0.3 * G2;
    float th = atan(vL.z, vL.x);
    if (th < 0.0) th += 6.2831853;
    float f = fract(th / 6.2831853 * 8.0);
    float tri = f < 0.5 ? 1.0 - 4.0 * f : -3.0 + 4.0 * f;
    float above = vL.y - (1.0 - 10.0 * tri);
    float dist = abs(above) * 0.854;
    if (k == 5) {
      float fur = (1.0 - smoothstep(10.0, 11.5, above)) * step(-0.5, above);
      col = mix(col, vec3(0.97) * (0.74 + 0.3 * dif) + fres * 0.1, fur);
    }
    float u = 1.0 - th / 3.14159265;
    if (uCrack.y > 0.0) {
      float on = uCrack.y * (1.0 - smoothstep(uCrack.x - 0.02, uCrack.x, u));
      col = mix(col, vec3(0.29, 0.196, 0.063), (1.0 - smoothstep(2.4, 3.4, dist)) * on);
      col = mix(col, vec3(1.0, 0.945, 0.722), (1.0 - smoothstep(0.6, 1.4, dist)) * on);
      col += vec3(0.843, 1.0, 0.38) * exp(-dist * dist / 18.0) * 0.35 * on;
    }
    if (uShine.y > 0.0) {
      float sd = (vL.x - uShine.x) * 0.951 - vL.y * 0.309;
      col = mix(col, vec3(1.0, 0.98, 0.902), max(0.0, 1.0 - abs(sd) / 27.0) * uShine.y);
    }
  } else if (k == 1) {
    col = mix(uColor2, uColor, 0.15 + 0.6 * dif) + spec * 0.08;
  } else if (k == 2) {
    col = uColor * (0.6 + 0.4 * dif) + spec * 0.3;
  } else if (k == 3) {
    col = texture2D(uTex, vUv).rgb * (0.8 + 0.25 * dif) + spec * 0.18 + fres * 0.08;
  } else if (k == 4) {
    col = uColor * (0.55 + 0.5 * dif) + spec * 0.45;
  } else {
    col = vec3(1.0) * (0.78 + 0.22 * dif);
  }
  gl_FragColor = vec4(col * uAlpha, uAlpha);
}
"""

private fun rgb(c: Int) = floatArrayOf(((c shr 16) and 255) / 255f, ((c shr 8) and 255) / 255f, (c and 255) / 255f)

// Keyframes of the board in seconds (see Splash.kt for the views' part).
private val IN_T = floatArrayOf(0f, .48f, .62f, .74f)
private val IN_Y = floatArrayOf(60f, -6f, 0f, 0f)
private val IN_Z = floatArrayOf(-1500f, 0f, 0f, 0f)
private val IN_R = floatArrayOf(38f, -7f, 3f, 0f)
private val IN_A = floatArrayOf(0f, 1f, 1f, 1f)
private val SQ_T = floatArrayOf(.44f, .52f, .64f, .74f)
private val SQ_X = floatArrayOf(1f, 1.08f, .97f, 1f)
private val SQ_Y = floatArrayOf(1f, .9f, 1.03f, 1f)
private val WB_T = floatArrayOf(.96f, 1.02f, 1.08f, 1.14f, 1.20f, 1.24f)
private val WB_R = floatArrayOf(0f, 7f, -7f, 5f, -3f, 0f)
private val SH_T = floatArrayOf(.12f, .84f, .96f)
private val SH_X = floatArrayOf(-153f, 97f, 127f)
private val SH_AT = floatArrayOf(.12f, .24f, .84f, .96f)
private val SH_A = floatArrayOf(0f, .56f, .56f, 0f)
private val CR_AT = floatArrayOf(.96f, 1.0f, 1.18f, 1.26f)
private val CR_A = floatArrayOf(0f, 1f, 1f, 0f)
private val CR_PT = floatArrayOf(.96f, 1.18f)
private val ZERO_ONE = floatArrayOf(0f, 1f)
private val LID_T = floatArrayOf(1.20f, 1.36f, 1.60f, 1.84f)
private val LID_X = floatArrayOf(0f, 6f, 46f, 86f)
private val LID_Y = floatArrayOf(0f, 34f, 150f, 240f)
private val LID_Z = floatArrayOf(0f, 10f, -60f, -280f)
private val LID_RX = floatArrayOf(0f, -64f, -165f, -250f)
private val LID_RZ = floatArrayOf(0f, -6f, -18f, -30f)
private val LID_A = floatArrayOf(1f, 1f, 1f, 0f)
private val TILE_T = floatArrayOf(1.32f, 1.44f, 1.76f, 2.00f, 2.12f, 2.22f)
private val TILE_Y = floatArrayOf(-72f, -40f, 26f, 6f, 0f, 0f)
private val TILE_ZS = floatArrayOf(0f, 30f, 80f, 20f, 0f, 0f)
private val TILE_RY = floatArrayOf(-540f, -430f, -190f, 16f, -5f, 0f)
private val TILE_S = floatArrayOf(.45f, .7f, 1.05f, 1.02f, 1f, 1f)
private val TILE_A = floatArrayOf(0f, 1f, 1f, 1f, 1f, 1f)
private val SHARD_T = floatArrayOf(1.24f, 2.24f)
private val SHARD_AT = floatArrayOf(1.24f, 1.28f, 1.84f, 2.24f)
private val SHARD_A = floatArrayOf(0f, 1f, 1f, 0f)

private class EggRenderer(
    private val st: SurfaceTexture, private var w: Int, private var h: Int, private val density: Float, private val xmas: Boolean,
    private val clock: SplashClock, private val onFirstFrame: () -> Unit, private val onFail: () -> Unit,
) {
    private val thread = HandlerThread("visubly-egg").apply { start() }
    private val handler = Handler(thread.looper)
    private val main = Handler(Looper.getMainLooper())
    @Volatile private var running = true
    private var display = EGL14.EGL_NO_DISPLAY
    private var context = EGL14.EGL_NO_CONTEXT
    private var surface = EGL14.EGL_NO_SURFACE
    private var firstSent = false

    private var program = 0
    private var uMvp = 0; private var uModel = 0; private var uKind = 0; private var uAlpha = 0; private var uColor = 0
    private var uColor2 = 0; private var uEye = 0; private var uCrack = 0; private var uShine = 0; private var uTex = 0
    private lateinit var lowerOut: Mesh
    private lateinit var lowerIn: Mesh
    private lateinit var lowerRim: Mesh
    private lateinit var lidOut: Mesh
    private lateinit var lidIn: Mesh
    private lateinit var lidRim: Mesh
    private lateinit var front: Mesh
    private lateinit var back: Mesh
    private lateinit var sides: Mesh
    private var pompom: Mesh? = null
    private var texFront = 0
    private var texBack = 0

    private val proj = FloatArray(16)
    private val view = FloatArray(16)
    private val vp = FloatArray(16)
    private val mvp = FloatArray(16)
    private val g = FloatArray(16)
    private val shellM = FloatArray(16)
    private val lidM = FloatArray(16)
    private val tileM = FloatArray(16)
    private val partM = FloatArray(16)
    private val pose = FloatArray(7)
    private var halfW = 480f
    private var halfH = 270f

    fun start() {
        handler.post {
            val ok = try { init() } catch (e: Throwable) { false }
            if (!ok) {
                running = false
                release()
                main.post(onFail)
                return@post
            }
            Choreographer.getInstance().postFrameCallback(frame)
        }
    }

    fun resize(width: Int, height: Int) = handler.post { w = width; h = height; camera() }

    fun stop() {
        running = false
        handler.post { release(); thread.quitSafely() }
    }

    private val frame = object : Choreographer.FrameCallback {
        override fun doFrame(ns: Long) {
            if (!running) return
            try {
                draw(ns)
            } catch (e: Throwable) {
                running = false
                main.post(onFail)
                return
            }
            Choreographer.getInstance().postFrameCallback(this)
        }
    }

    private fun config(samples: Int): EGLConfig? {
        val base = intArrayOf(EGL14.EGL_RED_SIZE, 8, EGL14.EGL_GREEN_SIZE, 8, EGL14.EGL_BLUE_SIZE, 8, EGL14.EGL_ALPHA_SIZE, 8,
            EGL14.EGL_DEPTH_SIZE, 16, EGL14.EGL_RENDERABLE_TYPE, EGL14.EGL_OPENGL_ES2_BIT, EGL14.EGL_SURFACE_TYPE, EGL14.EGL_WINDOW_BIT)
        val attrs = base + (if (samples > 0) intArrayOf(EGL14.EGL_SAMPLE_BUFFERS, 1, EGL14.EGL_SAMPLES, samples) else intArrayOf()) + intArrayOf(EGL14.EGL_NONE)
        val configs = arrayOfNulls<EGLConfig>(1)
        val num = IntArray(1)
        if (!EGL14.eglChooseConfig(display, attrs, 0, configs, 0, 1, num, 0) || num[0] == 0) return null
        return configs[0]
    }

    private fun init(): Boolean {
        display = EGL14.eglGetDisplay(EGL14.EGL_DEFAULT_DISPLAY)
        if (display == EGL14.EGL_NO_DISPLAY) return false
        val ver = IntArray(2)
        if (!EGL14.eglInitialize(display, ver, 0, ver, 1)) return false
        val cfg = config(4) ?: config(0) ?: return false
        context = EGL14.eglCreateContext(display, cfg, EGL14.EGL_NO_CONTEXT, intArrayOf(EGL14.EGL_CONTEXT_CLIENT_VERSION, 2, EGL14.EGL_NONE), 0)
        if (context == EGL14.EGL_NO_CONTEXT) return false
        surface = EGL14.eglCreateWindowSurface(display, cfg, st, intArrayOf(EGL14.EGL_NONE), 0)
        if (surface == EGL14.EGL_NO_SURFACE) return false
        if (!EGL14.eglMakeCurrent(display, surface, surface, context)) return false

        program = link() ?: return false
        GLES20.glUseProgram(program)
        uMvp = GLES20.glGetUniformLocation(program, "uMvp")
        uModel = GLES20.glGetUniformLocation(program, "uModel")
        uKind = GLES20.glGetUniformLocation(program, "uKind")
        uAlpha = GLES20.glGetUniformLocation(program, "uAlpha")
        uColor = GLES20.glGetUniformLocation(program, "uColor")
        uColor2 = GLES20.glGetUniformLocation(program, "uColor2")
        uEye = GLES20.glGetUniformLocation(program, "uEye")
        uCrack = GLES20.glGetUniformLocation(program, "uCrack")
        uShine = GLES20.glGetUniformLocation(program, "uShine")
        uTex = GLES20.glGetUniformLocation(program, "uTex")
        for (a in 0..2) GLES20.glEnableVertexAttribArray(a)

        lowerOut = shell(lid = false, k = 1.0)
        lowerIn = shell(lid = false, k = INNER)
        lowerRim = rim(lid = false)
        lidOut = shell(lid = true, k = 1.0)
        lidIn = shell(lid = true, k = INNER)
        lidRim = rim(lid = true)
        front = tileFace(true)
        back = tileFace(false)
        sides = tileSides()
        if (xmas) pompom = sphere(12.0)
        for (s in SHARDS) {
            val b = MeshBuilder()
            var sx = 0.0
            var sy = 0.0
            val pts = (0..2).map { k -> doubleArrayOf((s.l + s.pts[k * 2] * s.w - 84.0), (109.0 - (s.t + s.pts[k * 2 + 1] * s.h))) }
            for (p in pts) { sx += p[0] / 3; sy += p[1] / 3 }
            for (p in pts) b.vert((p[0] - sx) * SHARD_SCALE, (p[1] - sy) * SHARD_SCALE, 0.0, 0.0, 0.0, 1.0)
            b.tri(0, 1, 2)
            s.mesh = b.build()
            s.cx = sx.toFloat()
            s.cy = sy.toFloat()
            s.cz = (frontZ(sx, sy) + 2).toFloat()
        }
        texFront = texture(tileArt(true))
        texBack = texture(tileArt(false))

        GLES20.glUniform3f(uEye, 0f, 0f, 1200f)
        GLES20.glUniform1i(uTex, 0)
        GLES20.glEnable(GLES20.GL_DEPTH_TEST)
        GLES20.glDisable(GLES20.GL_CULL_FACE)
        GLES20.glEnable(GLES20.GL_BLEND)
        GLES20.glBlendFunc(GLES20.GL_ONE, GLES20.GL_ONE_MINUS_SRC_ALPHA) // premultiplied, as TextureView wants
        camera()
        return GLES20.glGetError() == GLES20.GL_NO_ERROR
    }

    private fun link(): Int? {
        fun compile(type: Int, src: String): Int? {
            val sh = GLES20.glCreateShader(type)
            GLES20.glShaderSource(sh, src)
            GLES20.glCompileShader(sh)
            val ok = IntArray(1)
            GLES20.glGetShaderiv(sh, GLES20.GL_COMPILE_STATUS, ok, 0)
            if (ok[0] == 0) {
                android.util.Log.w("VisublyEgg", "shader: " + GLES20.glGetShaderInfoLog(sh))
                return null
            }
            return sh
        }
        val vs = compile(GLES20.GL_VERTEX_SHADER, VS) ?: return null
        val fs = compile(GLES20.GL_FRAGMENT_SHADER, FS) ?: return null
        val p = GLES20.glCreateProgram()
        GLES20.glAttachShader(p, vs)
        GLES20.glAttachShader(p, fs)
        GLES20.glBindAttribLocation(p, 0, "aPos")
        GLES20.glBindAttribLocation(p, 1, "aNrm")
        GLES20.glBindAttribLocation(p, 2, "aUv")
        GLES20.glLinkProgram(p)
        val ok = IntArray(1)
        GLES20.glGetProgramiv(p, GLES20.GL_LINK_STATUS, ok, 0)
        if (ok[0] == 0) {
            android.util.Log.w("VisublyEgg", "link: " + GLES20.glGetProgramInfoLog(p))
            return null
        }
        return p
    }

    private fun texture(bmp: Bitmap): Int {
        val ids = IntArray(1)
        GLES20.glGenTextures(1, ids, 0)
        GLES20.glBindTexture(GLES20.GL_TEXTURE_2D, ids[0])
        GLUtils.texImage2D(GLES20.GL_TEXTURE_2D, 0, bmp, 0)
        GLES20.glGenerateMipmap(GLES20.GL_TEXTURE_2D)
        GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D, GLES20.GL_TEXTURE_MIN_FILTER, GLES20.GL_LINEAR_MIPMAP_LINEAR)
        GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D, GLES20.GL_TEXTURE_MAG_FILTER, GLES20.GL_LINEAR)
        GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D, GLES20.GL_TEXTURE_WRAP_S, GLES20.GL_CLAMP_TO_EDGE)
        GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D, GLES20.GL_TEXTURE_WRAP_T, GLES20.GL_CLAMP_TO_EDGE)
        bmp.recycle()
        return ids[0]
    }

    /** Camera 1200 dp in front of the middle of the screen: the z = 0 plane is 1:1 with the views. */
    private fun camera() {
        halfW = w / density / 2f
        halfH = h / density / 2f
        val fovy = (2 * atan(halfH / 1200.0) * 180 / PI).toFloat()
        Matrix.perspectiveM(proj, 0, fovy, w.toFloat() / h, 300f, 4000f)
        Matrix.setLookAtM(view, 0, 0f, 0f, 1200f, 0f, 0f, 0f, 0f, 1f, 0f)
        Matrix.multiplyMM(vp, 0, proj, 0, view, 0)
    }

    private fun release() {
        if (display != EGL14.EGL_NO_DISPLAY) {
            EGL14.eglMakeCurrent(display, EGL14.EGL_NO_SURFACE, EGL14.EGL_NO_SURFACE, EGL14.EGL_NO_CONTEXT)
            if (surface != EGL14.EGL_NO_SURFACE) EGL14.eglDestroySurface(display, surface)
            if (context != EGL14.EGL_NO_CONTEXT) EGL14.eglDestroyContext(display, context)
            EGL14.eglReleaseThread()
        }
        surface = EGL14.EGL_NO_SURFACE
        context = EGL14.EGL_NO_CONTEXT
        display = EGL14.EGL_NO_DISPLAY
        st.release()
    }

    private fun draw(ns: Long) {
        GLES20.glViewport(0, 0, w, h)
        GLES20.glClearColor(0f, 0f, 0f, 0f)
        GLES20.glDepthMask(true)
        GLES20.glClear(GLES20.GL_COLOR_BUFFER_BIT or GLES20.GL_DEPTH_BUFFER_BIT)
        val t = clock.t(ns)
        val f = clock.flight
        val T = if (f == null) -1f else (ns - f.ns) / 1e9f
        if (t >= 0f && T < .9f) scene(t, f, T)
        EGL14.eglSwapBuffers(display, surface)
        if (!firstSent) {
            firstSent = true
            main.post(onFirstFrame)
        }
    }

    private fun scene(t: Float, f: Flight?, T: Float) {
        var groupA = key(t, IN_T, IN_A, Ease.eggIn)
        Matrix.setIdentityM(g, 0)
        if (f != null && T >= 0f) {
            f.pose(T, pose)
            Matrix.translateM(g, 0, pose[0] - halfW, halfH - pose[1], pose[2])
            Matrix.rotateM(g, 0, pose[5], 0f, 1f, 0f)
            Matrix.rotateM(g, 0, -pose[4], 1f, 0f, 0f)
            Matrix.scaleM(g, 0, pose[3], pose[3], pose[3])
            Matrix.translateM(g, 0, -(Splash.COMP_X - halfW), -(halfH - Splash.COMP_Y), 0f)
            groupA *= pose[6]
        }
        // Egg box centre (480, 213) on the board; then drop-in, squash (about the bottom), wobble (about y −87).
        Matrix.translateM(g, 0, 480f - halfW, halfH - 213f, 0f)
        Matrix.translateM(g, 0, 0f, key(t, IN_T, IN_Y, Ease.eggIn), key(t, IN_T, IN_Z, Ease.eggIn))
        Matrix.rotateM(g, 0, key(t, IN_T, IN_R, Ease.eggIn), 0f, 0f, 1f)
        Matrix.translateM(g, 0, 0f, -109f, 0f)
        Matrix.scaleM(g, 0, key(t, SQ_T, SQ_X, Ease.out), key(t, SQ_T, SQ_Y, Ease.out), 1f)
        Matrix.translateM(g, 0, 0f, 109f, 0f)
        Matrix.translateM(g, 0, 0f, -87f, 0f)
        Matrix.rotateM(g, 0, key(t, WB_T, WB_R, Ease.inOut), 0f, 0f, 1f)
        Matrix.translateM(g, 0, 0f, 87f, 0f)
        if (groupA <= .002f) return

        System.arraycopy(g, 0, shellM, 0, 16)
        Matrix.rotateM(shellM, 0, TILT, 1f, 0f, 0f)
        GLES20.glUniform2f(uCrack, key(t, CR_PT, ZERO_ONE), key(t, CR_AT, CR_A))
        GLES20.glUniform2f(uShine, key(t, SH_T, SH_X, Ease.inOut), key(t, SH_AT, SH_A, Ease.inOut))

        val gold = rgb(0xC8952F)
        layer(groupA) { a ->
            draw(lowerOut, shellM, 0, a)
            draw(lowerIn, shellM, 1, a, rgb(0x9A7428), rgb(0x2A1E10))
            draw(lowerRim, shellM, 2, a, gold)
        }

        if (t >= TILE_T[0]) {
            System.arraycopy(g, 0, tileM, 0, 16)
            Matrix.translateM(tileM, 0, 0f, 55f + key(t, TILE_T, TILE_Y, Ease.hatch), key(t, TILE_T, TILE_ZS, Ease.hatch))
            Matrix.rotateM(tileM, 0, key(t, TILE_T, TILE_RY, Ease.hatch), 0f, 1f, 0f)
            val s = key(t, TILE_T, TILE_S, Ease.hatch)
            Matrix.scaleM(tileM, 0, s, s, s)
            layer(groupA * clamp01(key(t, TILE_T, TILE_A, Ease.hatch))) { a ->
                GLES20.glActiveTexture(GLES20.GL_TEXTURE0)
                GLES20.glBindTexture(GLES20.GL_TEXTURE_2D, texFront)
                draw(front, tileM, 3, a)
                GLES20.glBindTexture(GLES20.GL_TEXTURE_2D, texBack)
                draw(back, tileM, 3, a)
                draw(sides, tileM, 4, a, rgb(0x1A1620))
            }
        }

        if (t < LID_T[3]) {
            System.arraycopy(shellM, 0, lidM, 0, 16)
            Matrix.translateM(lidM, 0, 0f, -4.4f, 0f)
            Matrix.translateM(lidM, 0, key(t, LID_T, LID_X, Ease.lid), key(t, LID_T, LID_Y, Ease.lid), key(t, LID_T, LID_Z, Ease.lid))
            Matrix.rotateM(lidM, 0, key(t, LID_T, LID_RX, Ease.lid), 1f, 0f, 0f)
            Matrix.rotateM(lidM, 0, key(t, LID_T, LID_RZ, Ease.lid), 0f, 0f, 1f)
            Matrix.translateM(lidM, 0, 0f, 4.4f, 0f)
            layer(groupA * key(t, LID_T, LID_A, Ease.lid)) { a ->
                draw(lidOut, lidM, if (xmas) 5 else 0, a)
                if (xmas) draw(lidIn, lidM, 1, a, rgb(0x8A2A20), rgb(0x4A0F0B)) else draw(lidIn, lidM, 1, a, rgb(0x9A7428), rgb(0x4A3410))
                draw(lidRim, lidM, 2, a, if (xmas) rgb(0xF2F2F2) else gold)
                pompom?.let { p ->
                    System.arraycopy(lidM, 0, partM, 0, 16)
                    Matrix.translateM(partM, 0, 22.8f, 88f, 39.5f)
                    draw(p, partM, 6, a)
                }
            }
        }

        if (t > SHARD_T[0] && t < SHARD_T[1]) {
            val p = key(t, SHARD_T, ZERO_ONE, Ease.out)
            val a = groupA * key(t, SHARD_AT, SHARD_A, Ease.out)
            for (s in SHARDS) {
                System.arraycopy(g, 0, partM, 0, 16)
                Matrix.translateM(partM, 0, s.cx + s.dx * p, s.cy - s.dy * p, s.cz + s.dz * p)
                Matrix.rotateM(partM, 0, -s.deg * p, s.ax, -s.ay, s.az)
                draw(s.mesh!!, partM, 4, a, rgb(s.color))
            }
        }
    }

    /**
     * Draws a group at alpha a. See-through groups go twice: depth only, then colour where they are nearest, so a
     * fading lid shows its front and not its inside through itself.
     */
    private inline fun layer(a: Float, body: (Float) -> Unit) {
        if (a <= .002f) return
        if (a >= .998f) {
            GLES20.glDepthFunc(GLES20.GL_LESS)
            body(1f)
            return
        }
        GLES20.glColorMask(false, false, false, false)
        GLES20.glDepthFunc(GLES20.GL_LESS)
        body(a)
        GLES20.glColorMask(true, true, true, true)
        GLES20.glDepthFunc(GLES20.GL_LEQUAL)
        body(a)
        GLES20.glDepthFunc(GLES20.GL_LESS)
    }

    private fun draw(m: Mesh, model: FloatArray, kind: Int, a: Float, c1: FloatArray? = null, c2: FloatArray? = null) {
        Matrix.multiplyMM(mvp, 0, vp, 0, model, 0)
        GLES20.glUniformMatrix4fv(uMvp, 1, false, mvp, 0)
        GLES20.glUniformMatrix4fv(uModel, 1, false, model, 0)
        GLES20.glUniform1f(uKind, kind.toFloat())
        GLES20.glUniform1f(uAlpha, a)
        if (c1 != null) GLES20.glUniform3f(uColor, c1[0], c1[1], c1[2])
        if (c2 != null) GLES20.glUniform3f(uColor2, c2[0], c2[1], c2[2])
        GLES20.glBindBuffer(GLES20.GL_ARRAY_BUFFER, m.vbo)
        GLES20.glVertexAttribPointer(0, 3, GLES20.GL_FLOAT, false, 32, 0)
        GLES20.glVertexAttribPointer(1, 3, GLES20.GL_FLOAT, false, 32, 12)
        GLES20.glVertexAttribPointer(2, 2, GLES20.GL_FLOAT, false, 32, 24)
        GLES20.glBindBuffer(GLES20.GL_ELEMENT_ARRAY_BUFFER, m.ibo)
        GLES20.glDrawElements(GLES20.GL_TRIANGLES, m.count, GLES20.GL_UNSIGNED_SHORT, 0)
    }
}
