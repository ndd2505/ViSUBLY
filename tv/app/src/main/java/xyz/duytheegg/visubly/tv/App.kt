package xyz.duytheegg.visubly.tv

import android.app.Activity
import android.app.Application
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.os.Bundle
import android.util.LruCache
import android.view.KeyEvent
import android.widget.ImageView
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.Request
import java.text.Collator
import java.util.Locale

class App : Application() {
    lateinit var store: PairStore
    lateinit var prefs: TvPrefs
    lateinit var api: Api
    lateinit var images: Images

    /** The open folder on the PC, kept between screens; refreshed on library_changed / resume_changed. */
    var library: Library = Library("", emptyList())
        set(v) { field = v; libraryAt = System.currentTimeMillis() }
    var libraryAt = 0L

    override fun onCreate() {
        super.onCreate()
        instance = this
        Fonts.init(this)
        store = PairStore(this)
        prefs = TvPrefs(this)
        api = Api(store)
        images = Images(api)
    }

    companion object {
        lateinit var instance: App
            private set
    }
}

/** Base for every screen: a coroutine scope tied to the screen and the shared services. */
abstract class Screen : Activity() {
    val app: App get() = application as App
    val scope: CoroutineScope = MainScope()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.decorView.setBackgroundColor(C.GROUND)
    }

    override fun onDestroy() {
        scope.cancel()
        super.onDestroy()
    }

    // ---- Live library: screens that show it reload when the PC says something changed ----

    /** True on screens that show the library (Home, Series): they follow the PC's WebSocket events. */
    open val live: Boolean = false
    private var events: Events? = null
    private var reloadJob: kotlinx.coroutines.Job? = null

    /** Called on the main thread after app.library was replaced. */
    open fun onLibrary() {}

    /** Called when the PC stopped answering (dot in the nav turns yellow), and when it answers again. */
    open fun onLink(up: Boolean) {}

    /** The opening animation while it holds the remote (Splash.kt). */
    var splash: Splash? = null
    private var resumedNow = false

    override fun onResume() {
        super.onResume()
        resumedNow = true
        if (live) startLive()
    }

    /** Follows the PC's events (and reloads a stale library). Screens that connect first call it once connected. */
    fun startLive() {
        if (!resumedNow || events != null) return
        events = Events(app.api) { type ->
            when (type) {
                "library_changed", "resume_changed", "reconnected" -> reload(400)
                "library_probed" -> reload(1500)
            }
        }.also { it.onUnpaired = { unpaired() }; it.onLink = { up -> onLink(up) }; it.start() }
        // Back from the player or another screen: positions may have moved.
        if (System.currentTimeMillis() - app.libraryAt > 3000) reload(0)
    }

    override fun onPause() {
        resumedNow = false
        events?.stop()
        events = null
        super.onPause()
    }

    fun reload(delayMs: Long = 400) {
        reloadJob?.cancel()
        reloadJob = scope.launch {
            kotlinx.coroutines.delay(delayMs)
            try {
                val (root, videos) = app.api.library()
                app.library = Library(root, videos)
                app.libraryAt = System.currentTimeMillis()
                onLink(true)
                onLibrary()
            } catch (e: HttpError) {
                if (e.code == 401) unpaired() else onLink(false)
            } catch (e: kotlinx.coroutines.CancellationException) {
                throw e
            } catch (e: Exception) {
                onLink(false)
            }
        }
    }

    /** The PC removed this TV: forget it and go back to finding a PC. */
    fun unpaired() {
        app.store.clear()
        startActivity(android.content.Intent(this, FindActivity::class.java).putExtra("removed", true)
            .addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK or android.content.Intent.FLAG_ACTIVITY_CLEAR_TASK))
        finish()
    }

    // ---- Small choice box (Giữ OK) ----

    private var menu: android.view.View? = null
    private var menuReturn: android.view.View? = null

    fun showMenu(title: String, sub: String, options: List<Pair<String, () -> Unit>>, danger: Set<Int> = emptySet()) {
        closeMenu()
        val host = findViewById<android.widget.FrameLayout>(android.R.id.content)
        menuReturn = currentFocus
        val shade = android.widget.FrameLayout(this).apply {
            setBackgroundColor(0xB30E0C12.toInt())
            isClickable = true
        }
        val panel = col(8).apply {
            background = rounded(C.SURFACE, 16f, context, C.LINE2, 1f)
            setPadding(dp(22), dp(20), dp(22), dp(20))
            addView(text(title, 16f, W.SEMIBOLD, C.INK, 2))
            if (sub.isNotEmpty()) addView(text(sub, 11f, W.REGULAR, C.MUTED, 2), lin(-1, -2, context).margins(context, b = 6))
            options.forEachIndexed { i, (label, action) ->
                addView(button(label, 13f, 38, danger = i in danger) { closeMenu(); action() }, lin(-1, 38, context))
            }
        }
        shade.addView(panel, android.widget.FrameLayout.LayoutParams(dp(340), -2, android.view.Gravity.CENTER))
        host.addView(shade, android.widget.FrameLayout.LayoutParams(-1, -1))
        menu = shade
        // Keep focus inside the box.
        shade.descendantFocusability = android.view.ViewGroup.FOCUS_AFTER_DESCENDANTS
        (panel.getChildAt(if (sub.isNotEmpty()) 2 else 1))?.requestFocus()
    }

    fun closeMenu(): Boolean {
        val m = menu ?: return false
        (m.parent as? android.view.ViewGroup)?.removeView(m)
        menu = null
        menuReturn?.takeIf { it.isAttachedToWindow }?.requestFocus()
        menuReturn = null
        return true
    }

    @Deprecated("Back on the remote")
    override fun onBackPressed() {
        if (closeMenu()) return
        @Suppress("DEPRECATION")
        super.onBackPressed()
    }

    /** Focus may not leave the choice box while it is open. */
    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        // The opening animation: any key skips ahead (Back too), nothing reaches the screen underneath.
        splash?.takeIf { it.active }?.let { s ->
            if (event.action == KeyEvent.ACTION_UP) s.skip()
            return true
        }
        if (event.keyCode == KeyEvent.KEYCODE_ESCAPE && event.action == KeyEvent.ACTION_UP) { @Suppress("DEPRECATION") onBackPressed(); return true }
        val m = menu
        if (m != null && event.action == KeyEvent.ACTION_DOWN && event.keyCode in DPAD) {
            val dir = when (event.keyCode) {
                KeyEvent.KEYCODE_DPAD_UP -> android.view.View.FOCUS_UP
                KeyEvent.KEYCODE_DPAD_DOWN -> android.view.View.FOCUS_DOWN
                KeyEvent.KEYCODE_DPAD_LEFT -> android.view.View.FOCUS_LEFT
                else -> android.view.View.FOCUS_RIGHT
            }
            val next = android.view.FocusFinder.getInstance().findNextFocus(m as android.view.ViewGroup, currentFocus, dir)
            next?.requestFocus()
            return true
        }
        return super.dispatchKeyEvent(event)
    }

    fun deviceName(): String =
        runCatching { android.provider.Settings.Global.getString(contentResolver, "device_name") }.getOrNull()?.takeIf { it.isNotBlank() } ?: "TV ${android.os.Build.MODEL}"

    fun model(): String = listOf(android.os.Build.MANUFACTURER.replaceFirstChar { it.uppercase() }, android.os.Build.MODEL).joinToString(" ").trim()

    companion object {
        val DPAD = setOf(KeyEvent.KEYCODE_DPAD_UP, KeyEvent.KEYCODE_DPAD_DOWN, KeyEvent.KEYCODE_DPAD_LEFT, KeyEvent.KEYCODE_DPAD_RIGHT)
    }
}

// ---- Pictures ---------------------------------------------------------------------------------------------------

/** Thumbnails from the PC (/api/thumb), decoded small and kept in memory. No picture (cloud file, error) = plain card. */
class Images(private val api: Api) {
    private val cache = object : LruCache<String, Bitmap>((Runtime.getRuntime().maxMemory() / 10).toInt()) {
        override fun sizeOf(key: String, value: Bitmap) = value.byteCount
    }
    /** Videos the PC has no picture for (404: cloud placeholder, unreadable). Other failures are tried again later. */
    private val missing = HashSet<String>()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private val loads = kotlinx.coroutines.sync.Semaphore(3)

    /** large: the 960 px picture (big picture on Home); otherwise the 320 px one used on cards. */
    fun into(view: ImageView, id: String, widthPx: Int, large: Boolean = false) {
        val key = if (large) "$id:l" else id
        view.tag = key
        cache.get(key)?.let { view.setImageBitmap(it); return }
        // While the big one loads, the small one (often cached already) stands in.
        if (large) cache.get(id)?.let { view.setImageBitmap(it) } ?: view.setImageDrawable(null) else view.setImageDrawable(null)
        if (key in missing || api.base.isEmpty()) return
        scope.launch {
            val (bmp, gone) = withContext(Dispatchers.IO) {
                loads.acquire()
                try { fetch(id, widthPx, large) } finally { loads.release() }
            }
            if (gone) missing.add(key)
            if (bmp != null) cache.put(key, bmp)
            if (view.tag == key && bmp != null) view.setImageBitmap(bmp)
        }
    }

    private fun fetch(id: String, widthPx: Int, large: Boolean): Pair<Bitmap?, Boolean> = runCatching {
        val url = api.thumbUrl(id) + if (large) "?size=large" else ""
        api.http.newCall(Request.Builder().url(url).build()).execute().use { r ->
            if (!r.isSuccessful) return Pair(null, r.code == 404)
            val bytes = r.body?.bytes() ?: return Pair(null, false)
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
            // Cards share one decoded copy per video, so it is kept at full size (320 px; 960 px for the big picture).
            var sample = 1
            while (bounds.outWidth / (sample * 2) >= maxOf(widthPx, if (large) 960 else 320)) sample *= 2
            Pair(BitmapFactory.decodeByteArray(bytes, 0, bytes.size, BitmapFactory.Options().apply { inSampleSize = sample; inPreferredConfig = Bitmap.Config.RGB_565 }), false)
        }
    }.getOrDefault(Pair(null, false))

    fun forgetMissing() = missing.clear()
}

// ---- The library as the TV shows it ------------------------------------------------------------------------------

data class Folder(val key: String, val name: String, val videos: List<Video>) {
    val loose: Boolean get() = key.isEmpty()
    val watchedCount: Int get() = videos.count { it.watched }
    val newCount: Int get() = videos.count { !it.watched && !it.inProgress && it.modifiedAt > System.currentTimeMillis() - 7 * 86_400_000L }
    val current: Video? get() = videos.filter { it.inProgress }.maxByOrNull { it.resume!!.updatedAt }
    val updatedAt: Long get() = videos.maxOfOrNull { it.modifiedAt } ?: 0L
    val lastWatched: Long get() = videos.mapNotNull { it.resume?.updatedAt }.maxOrNull() ?: 0L
    val bytes: Long get() = videos.sumOf { it.size }

    /** Where to go on "Phát tiếp": the one being watched, else the first not watched, else the first. */
    fun next(): Video? = current ?: videos.firstOrNull { !it.watched } ?: videos.firstOrNull()
    fun episode(v: Video): Int = videos.indexOfFirst { it.id == v.id } + 1

    fun meta(): String {
        val n = "${videos.size} video"
        val cur = current
        return when {
            loose -> "$n không nằm trong thư mục"
            cur != null -> "$n · đang xem tập ${episode(cur)}"
            watchedCount == videos.size && videos.isNotEmpty() -> "$n · đã xem hết"
            watchedCount > 0 -> "$n · $watchedCount đã xem"
            else -> n
        }
    }
}

class Library(val rootName: String, val videos: List<Video>) {
    val folders: List<Folder>
    val loose: Folder?

    init {
        val groups = videos.groupBy { it.folder }
        val sorted = groups.map { (key, list) -> Folder(key, folderName(key), list.sortedWith(episodeOrder)) }
        folders = sorted.filter { !it.loose }.sortedByDescending { it.updatedAt }
        loose = sorted.firstOrNull { it.loose }?.takeIf { it.videos.isNotEmpty() }?.copy(name = "Video lẻ")
    }

    val continueWatching: List<Video> get() = videos.filter { it.inProgress }.sortedByDescending { it.resume!!.updatedAt }.take(12)
    val recent: List<Video> get() = videos.filter { !it.watched && !it.inProgress && it.modifiedAt > System.currentTimeMillis() - 14 * 86_400_000L }
        .sortedByDescending { it.modifiedAt }.take(20)
    val allFolders: List<Folder> get() = folders + listOfNotNull(loose)

    fun folderOf(v: Video): Folder? = allFolders.firstOrNull { f -> f.videos.any { it.id == v.id } }
    fun find(id: String): Video? = videos.firstOrNull { it.id == id }

    /** Title on cards: "Folder · Tập 5" for episodes, the file title for loose videos. */
    fun cardTitle(v: Video): String {
        val f = folderOf(v) ?: return v.title
        return if (f.loose) v.title else "${f.name} · Tập ${f.episode(v)}"
    }

    companion object {
        fun folderName(key: String): String = key.split('\\', '/').lastOrNull { it.isNotBlank() } ?: key

        private val collator = Collator.getInstance(Locale.forLanguageTag("vi")).apply { strength = Collator.SECONDARY }

        /** "Tập 2" before "Tập 10": numbers compared as numbers, the rest in Vietnamese order. */
        val episodeOrder = Comparator<Video> { a, b -> natural(a.name, b.name) }

        fun natural(a: String, b: String): Int {
            val ra = Regex("\\d+|\\D+").findAll(a.lowercase()).map { it.value }.toList()
            val rb = Regex("\\d+|\\D+").findAll(b.lowercase()).map { it.value }.toList()
            for (i in 0 until minOf(ra.size, rb.size)) {
                val x = ra[i]; val y = rb[i]
                val c = if (x[0].isDigit() && y[0].isDigit()) {
                    val nx = x.trimStart('0'); val ny = y.trimStart('0')
                    if (nx.length != ny.length) nx.length - ny.length else nx.compareTo(ny)
                } else collator.compare(x, y)
                if (c != 0) return c
            }
            return ra.size - rb.size
        }
    }
}
