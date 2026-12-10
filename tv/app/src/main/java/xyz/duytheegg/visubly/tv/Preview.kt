package xyz.duytheegg.visubly.tv

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.BitmapRegionDecoder
import android.graphics.Rect
import android.os.Build
import android.util.LruCache
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.Request

/**
 * Pictures over the seek bar (tvPlayerNote): the PC makes sheets of 10×10 small frames, one every `step` seconds
 * (src/main/tv-preview.js). The TV keeps the sheets as JPEG bytes (a 2-hour film is ~3 MB in all) and decodes only
 * the one frame it shows, so a 32-bit TV never holds a 3200 px sheet as a bitmap.
 */
class SeekPictures(private val api: Api, private val id: String, private val scope: CoroutineScope) {
    private var step = 0.0
    private var cols = 10
    private var rows = 10
    private var perSheet = 100
    private var count = 0
    private var ready = BooleanArray(0)
    private var done = false
    private var job: Job? = null

    private val bytes = HashMap<Int, ByteArray>()
    private val decoders = object : LruCache<Int, BitmapRegionDecoder>(3) {
        override fun entryRemoved(evicted: Boolean, key: Int, old: BitmapRegionDecoder, new: BitmapRegionDecoder?) { if (evicted) old.recycle() }
    }
    private val frames = LruCache<Int, Bitmap>(48)
    private val loading = HashSet<Int>()

    /** Asks the PC for the index (it starts making the sheets near `around` first) and asks again while it works. */
    fun start(around: Double) {
        job?.cancel()
        job = scope.launch {
            var tries = 0
            while (!done && tries < 40) {
                val ok = runCatching { readIndex(around) }.getOrDefault(false)
                if (ok && done) break
                tries++
                delay(if (tries < 5) 1500L else 4000L)
            }
        }
    }

    private suspend fun readIndex(around: Double): Boolean = withContext(Dispatchers.IO) {
        val o = api.get("/api/tv/preview/${Api.enc(id)}/index.json?around=${around.toLong()}")
        val state = o.optString("state")
        if (state == "none") { done = true; return@withContext false }
        val s = o.optDouble("step", 0.0)
        if (s <= 0) return@withContext false
        step = s
        cols = o.optInt("cols", 10)
        rows = o.optInt("rows", 10)
        perSheet = o.optInt("perSheet", 100)
        count = o.optInt("count", 0)
        val a = o.optJSONArray("sheets")
        ready = BooleanArray(a?.length() ?: 0) { a?.optBoolean(it) == true }
        done = state == "ready"
        true
    }

    val available: Boolean get() = step > 0 && count > 0

    /**
     * The frame for second t, or null when it is not there yet. `onReady` is called on the main thread when a frame
     * that was missing has been decoded (the caller then asks again).
     */
    fun frame(t: Double, onReady: () -> Unit): Bitmap? {
        val c = Seek.cell(t, step, perSheet, cols, count) ?: return null
        val k = c.sheet * perSheet + c.row * cols + c.col
        frames.get(k)?.let { return it }
        if (c.sheet >= ready.size || !ready[c.sheet]) return null
        if (!loading.add(k)) return null
        scope.launch {
            val bmp = withContext(Dispatchers.IO) { runCatching { decode(c) }.getOrNull() }
            loading.remove(k)
            if (bmp != null) { frames.put(k, bmp); onReady() }
        }
        return null
    }

    /** Nearest frame already decoded (shown while the exact one loads, so the picture never goes blank). */
    fun nearest(t: Double): Bitmap? {
        if (!available) return null
        val k = (t / step).toInt()
        for (d in 0..30) {
            frames.get(k - d)?.let { return it }
            frames.get(k + d)?.let { return it }
        }
        return null
    }

    private fun decode(c: Seek.Cell): Bitmap? {
        val dec = decoderFor(c.sheet) ?: return null
        val w = dec.width / cols
        val h = dec.height / rows
        if (w <= 0 || h <= 0) return null
        val opts = BitmapFactory.Options().apply { inPreferredConfig = Bitmap.Config.RGB_565 }
        return dec.decodeRegion(Rect(c.col * w, c.row * h, (c.col + 1) * w, (c.row + 1) * h), opts)
    }

    @Synchronized
    private fun decoderFor(sheet: Int): BitmapRegionDecoder? {
        decoders.get(sheet)?.let { return it }
        val data = bytes[sheet] ?: fetch(sheet)?.also { bytes[sheet] = it } ?: return null
        val dec = (if (Build.VERSION.SDK_INT >= 31) BitmapRegionDecoder.newInstance(data, 0, data.size)
            else @Suppress("DEPRECATION") BitmapRegionDecoder.newInstance(data, 0, data.size, false)) ?: return null
        decoders.put(sheet, dec)
        return dec
    }

    private fun fetch(sheet: Int): ByteArray? =
        api.http.newCall(Request.Builder().url("${api.base}/api/tv/preview/${Api.enc(id)}/sheet-$sheet.jpg").header("Authorization", "Bearer ${api.token}").build())
            .execute().use { r -> if (r.isSuccessful) r.body?.bytes() else null }

    fun release() {
        job?.cancel()
        decoders.evictAll()
        frames.evictAll()
        bytes.clear()
    }
}
