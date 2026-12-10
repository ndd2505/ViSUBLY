package xyz.duytheegg.visubly.tv

import android.content.Context
import android.content.Intent
import android.content.res.ColorStateList
import android.graphics.Color
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.Bundle
import android.view.Gravity
import android.view.KeyEvent
import android.view.View
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import java.net.Inet4Address
import kotlin.coroutines.resume

// ---- Connecting to the paired PC ----------------------------------------------------------------------------------

object Connect {
    sealed class Result {
        object Ok : Result()
        object Removed : Result()          // the PC removed this TV (401)
        object Unreachable : Result()
    }

    /** hello → library. When the PC moved to another address, finds it again by its HTTPS name or its name. */
    suspend fun run(screen: Screen, say: (String) -> Unit = {}): Result {
        val app = screen.app
        val looking = "Đang tìm ${app.store.pcName.ifEmpty { "máy tính" }} trong mạng nhà…"
        try {
            app.api.connect()
        } catch (e: HttpError) {
            if (e.code == 401) return Result.Removed
            say(looking)
            if (!rediscover(screen)) return Result.Unreachable
            try { app.api.connect() } catch (e2: HttpError) { return if (e2.code == 401) Result.Removed else Result.Unreachable } catch (e2: Exception) { return Result.Unreachable }
        } catch (e: Exception) {
            say(looking)
            if (!rediscover(screen)) return Result.Unreachable
            try { app.api.connect() } catch (e2: HttpError) { return if (e2.code == 401) Result.Removed else Result.Unreachable } catch (e2: Exception) { return Result.Unreachable }
        }
        say("Đang tải thư viện…")
        return try {
            val (root, videos) = app.api.library()
            app.library = Library(root, videos)
            Result.Ok
        } catch (e: HttpError) {
            if (e.code == 401) Result.Removed else Result.Unreachable
        } catch (e: Exception) {
            Result.Unreachable
        }
    }

    private suspend fun rediscover(screen: Screen): Boolean {
        val store = screen.app.store
        val wantId = store.httpsHost.substringBefore('.', "")
        val found = withTimeoutOrNull(6000) {
            suspendCancellableCoroutine<FoundPc?> { cont ->
                var d: Discovery? = null
                d = Discovery(screen) { list ->
                    val hit = list.firstOrNull { (wantId.isNotEmpty() && it.httpsId == wantId) || (it.name.equals(store.pcName, true) && it.ready) }
                    if (hit != null && cont.isActive) { d?.stop(); cont.resume(hit) }
                }
                d.start()
                cont.invokeOnCancellation { d.stop() }
            }
        } ?: return false
        if (found.ip == store.ip && found.port == store.port) return false
        store.updateAddress(found.ip, found.port)
        return true
    }

    /** fade: leaving the opening animation (a soft cross-fade instead of the usual slide). */
    fun goAfter(screen: Screen, result: Result, fade: Boolean = false) {
        val next = when (result) {
            Result.Ok -> Intent(screen, HomeActivity::class.java)
            Result.Removed -> { screen.app.store.clear(); Intent(screen, FindActivity::class.java).putExtra("removed", true) }
            Result.Unreachable -> Intent(screen, OfflineActivity::class.java)
        }
        screen.startActivity(next.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK))
        @Suppress("DEPRECATION")
        if (fade) screen.overridePendingTransition(android.R.anim.fade_in, android.R.anim.fade_out)
        screen.finish()
    }
}

/**
 * Launcher entry: the opening animation plays over the screen it leads to (Splash.kt). Paired: Trang chủ, which
 * connects while the egg hatches (or goes on to Offline); not paired: the list of PCs.
 */
class MainActivity : Screen() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        startActivity(Intent(this, if (app.store.paired) HomeActivity::class.java else FindActivity::class.java).putExtra("splash", true))
        @Suppress("DEPRECATION")
        overridePendingTransition(0, 0)
        finish()
    }
}

/** The Vi tile in the gold egg (logo_mark), where the splash's 3D egg lands. */
fun logo(ctx: Context, sizeDp: Int): ImageView = ImageView(ctx).apply {
    setImageResource(R.drawable.logo_mark)
    scaleType = ImageView.ScaleType.FIT_CENTER
    layoutParams = FrameLayout.LayoutParams(ctx.dp(sizeDp), ctx.dp(sizeDp))
}

fun spinner(ctx: Context, sizeDp: Int = 13): ProgressBar = ProgressBar(ctx).apply {
    isIndeterminate = true
    indeterminateTintList = ColorStateList.valueOf(C.LIME)
    layoutParams = LinearLayout.LayoutParams(ctx.dp(sizeDp), ctx.dp(sizeDp))
}

private fun Context.thisTv(): String {
    val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
    val net = cm.activeNetwork ?: return "TV này: chưa có mạng"
    val caps = cm.getNetworkCapabilities(net)
    val kind = when {
        caps?.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) == true -> "Mạng dây"
        caps?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) == true -> "Wi-Fi"
        else -> "Mạng"
    }
    val ip = cm.getLinkProperties(net)?.linkAddresses?.map { it.address }?.firstOrNull { it is Inet4Address }?.hostAddress ?: ""
    return "TV này: $kind" + if (ip.isNotEmpty()) " · $ip" else ""
}

// ---- TvFind: PCs on the home network, or an IP typed with the remote ----------------------------------------------

class FindActivity : Screen() {
    private lateinit var right: FrameLayout
    private lateinit var listBox: LinearLayout
    private var discovery: Discovery? = null
    private var pcs: List<FoundPc> = emptyList()
    private var ipMode = false
    private var ip = "192.168.1."
    private lateinit var ipText: TextView
    private lateinit var ipNote: TextView

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val root = FrameLayout(this)
        val logoView = logo(this, 64)
        // "ViSUBLY" on its own: the splash's word lands on it.
        val word = text("ViSUBLY", 28f, W.SEMIBOLD).apply { letterSpacing = -0.01f }
        val tv = text("TV", 28f, W.SEMIBOLD).apply { letterSpacing = -0.01f }
        val left = col().apply {
            addView(logoView)
            addView(row(8).apply { addView(word); addView(tv) }, lin(-2, -2, context).margins(context, t = 18))
            addView(text("Xem thư viện video trên máy tính ngay trên TV. Chọn máy tính có ViSUBLY trong cùng mạng nhà; ViSUBLY trên máy cần đang mở.", 13f, W.REGULAR, C.INK2, 0).apply { setLineSpacing(dp(4).toFloat(), 1f) }, lin(-1, -2, context).margins(context, t = 10))
            addView(text(thisTv(), 11f, W.REGULAR, C.MUTED), lin(-2, -2, context).margins(context, t = 14))
            if (intent.getBooleanExtra("removed", false)) {
                addView(text("Máy tính đã gỡ TV này. Chọn lại máy tính để ghép nối.", 12f, W.MEDIUM, C.WARN, 0), lin(-1, -2, context).margins(context, t = 14))
            }
        }
        root.addView(left, abs(48, 96, 360, -2, this))
        right = FrameLayout(this)
        root.addView(right, abs(468, 96, 444, 400, this))
        val keys = hints("OK" to "Chọn", "0–9" to "Nhập số bằng điều khiển", "Back" to "Thoát")
        root.addView(keys, abs(48, 500, -2, -2, this))
        setContentView(root)
        val splashing = intent.getBooleanExtra("splash", false) && savedInstanceState == null
        if (splashing) {
            val s = Splash(this, root, chipName = null)
            s.say("Chưa ghép nối · đang tìm máy tính trong mạng nhà…")
            s.ready(SplashTargets(logoView, word, null, home = false, intro = {
                // Board 0b (TvFind variant): the rest of the page rises in as the ring opens from the logo.
                tv.rise(650, dy = 0f, dx = -10f)
                for (i in 2 until left.childCount) left.getChildAt(i).rise(650L + (i - 2) * 50L)
                (right.getChildAt(0) as? LinearLayout)?.let { box -> for (i in 0 until box.childCount) box.getChildAt(i).rise(600L + i * 60L) }
                for (i in 0 until listBox.childCount) listBox.getChildAt(i).rise(700L + i * 50L)
                keys.rise(900)
            }, focus = { focusList() }))
        }
        showList()
    }

    private fun focusList() {
        listBox.getChildAt(0)?.takeIf { it.isFocusable }?.requestFocus() ?: right.findFocus() ?: right.requestFocus()
    }

    override fun onResume() {
        super.onResume()
        discovery = Discovery(this) { list -> pcs = list.sortedByDescending { it.ready }; if (!ipMode) renderPcs() }.also { it.start() }
    }

    override fun onPause() {
        discovery?.stop()
        discovery = null
        super.onPause()
    }

    private fun showList() {
        ipMode = false
        right.removeAllViews()
        val box = col(10)
        box.addView(row().apply {
            addView(text("Máy tính trong mạng nhà", 13f, W.SEMIBOLD, C.INK2), lin(0, -2, context, 1f))
            addView(spinner(context))
            addView(text("Đang tìm…", 11f, W.REGULAR, C.MUTED), lin(-2, -2, context).margins(context, l = 7))
        }, lin(-1, 22, this))
        listBox = col(10)
        box.addView(listBox, lin(-1, -2, this))
        box.addView(pcRow("Nhập địa chỉ IP", "Khi máy tính không hiện trong danh sách", keypadIcon = true, dashed = true) { showIp() }, lin(-1, 62, this))
        box.addView(text("Không thấy máy? Mở ViSUBLY trên máy tính và để TV, máy tính chung một mạng nhà. Danh sách tự cập nhật.", 11f, W.REGULAR, C.MUTED, 0).apply { setLineSpacing(dp(5).toFloat(), 1f) }, lin(-1, -2, this).margins(this, t = 6))
        right.addView(box, FrameLayout.LayoutParams(-1, -2))
        renderPcs()
    }

    private fun renderPcs() {
        val hadFocus = listBox.hasFocus()
        listBox.removeAllViews()
        for (pc in pcs) {
            val meta = if (pc.ready) "${pc.ip} · ViSUBLY ${pc.version}" else "ViSUBLY ${pc.version.ifEmpty { "cũ" }} · cần bản 1.8 trở lên để xem trên TV"
            listBox.addView(pcRow(pc.name, meta, enabled = pc.ready, warn = !pc.ready) { pair(pc.name, pc.ip, pc.port, pc.httpsHost, pc.httpsPort, pc.version) }, lin(-1, 62, this))
        }
        if (hadFocus || currentFocus == null) listBox.getChildAt(0)?.takeIf { it.isFocusable }?.requestFocus() ?: right.findFocus() ?: right.requestFocus()
    }

    private fun pcRow(title: String, meta: String, enabled: Boolean = true, warn: Boolean = false, keypadIcon: Boolean = false, dashed: Boolean = false, onClick: () -> Unit): View {
        val r = row(14)
        r.setPadding(dp(16), 0, dp(16), 0)
        val iconBox = FrameLayout(this).apply { background = rounded(0x2E7F7096, 10f, context) }
        iconBox.addView(icon(if (keypadIcon) R.drawable.ic_keypad else R.drawable.ic_monitor, 18, C.INK2), FrameLayout.LayoutParams(dp(18), dp(18), Gravity.CENTER))
        r.addView(iconBox, lin(36, 36, this))
        val t = text(title, 14f, W.SEMIBOLD)
        val m = text(meta, 11f, W.REGULAR, if (warn) C.WARN else C.MUTED)
        r.addView(col(2).apply { addView(t); addView(m) }, lin(0, -2, this, 1f))
        val chev = text(if (enabled && !dashed) "›" else "", 20f, W.MEDIUM)
        r.addView(chev)
        val normal = if (dashed) rounded(Color.TRANSPARENT, 12f, this, C.LINE2, 1.5f, dashed = true) else rounded(C.SURFACE, 12f, this)
        if (enabled) {
            r.fillFocus(normal, rounded(C.INK, 12f, this), listOf(t, m, chev), listOf(C.INK, if (warn) C.WARN else C.MUTED, C.INK), 1.03f)
            r.setOnClickListener { onClick() }
        } else {
            r.background = normal
            r.alpha = 0.55f
            r.isFocusable = false
        }
        return r
    }

    private fun showIp() {
        ipMode = true
        right.removeAllViews()
        val box = col(12)
        box.addView(text("Địa chỉ IP của máy tính", 13f, W.SEMIBOLD, C.INK2))
        val field = row().apply {
            background = rounded(C.SURFACE, 12f, context, C.INK, 1.5f)
            setPadding(dp(16), 0, dp(16), 0)
        }
        ipText = text("", 22f, W.MEDIUM).apply { typeface = Fonts.mono; letterSpacing = 0.05f }
        field.addView(ipText, lin(0, -2, this, 1f))
        field.addView(text("Xem trên PC: Cài đặt › Remote", 10f, W.REGULAR, C.MUTED))
        box.addView(field, lin(-1, 50, this))
        val grid = col(8)
        val labels = listOf(listOf("1", "2", "3", "."), listOf("4", "5", "6", "Xoá"), listOf("7", "8", "9", "0"))
        for (line in labels) {
            val r = row(8)
            for (l in line) {
                val key = text(l, if (l.length > 1) 12f else 18f, W.MEDIUM).apply {
                    if (l.length == 1) typeface = Fonts.mono
                    gravity = Gravity.CENTER
                    fillFocus(rounded(C.RAISED, 11f, context), rounded(C.INK, 11f, context), listOf(this), listOf(C.INK), 1.06f)
                    setOnClickListener { type(l) }
                }
                r.addView(key, lin(0, 44, this, 1f))
            }
            grid.addView(r, lin(-1, -2, this))
        }
        box.addView(grid, lin(-1, -2, this))
        ipNote = text("", 11f, W.REGULAR, C.WARN, 0)
        box.addView(row(8).apply {
            addView(button("Kết nối", heightDp = 40) { connectIp() }, lin(0, 40, context, 1f))
            addView(button("Quay lại danh sách", heightDp = 40) { showList() }, lin(0, 40, context, 1f))
        }, lin(-1, -2, this))
        box.addView(ipNote)
        right.addView(box, FrameLayout.LayoutParams(-1, -2))
        renderIp()
        grid.getChildAt(0)?.let { (it as LinearLayout).getChildAt(0).requestFocus() }
    }

    private fun renderIp() { ipText.text = ip + "|" }

    private fun type(k: String) {
        ip = when (k) {
            "Xoá" -> ip.dropLast(1)
            else -> if (ip.length < 15) ip + k else ip
        }
        ipNote.text = ""
        renderIp()
    }

    override fun onKeyDown(keyCode: Int, event: KeyEvent): Boolean {
        if (ipMode) {
            when (keyCode) {
                in KeyEvent.KEYCODE_0..KeyEvent.KEYCODE_9 -> { type(((keyCode - KeyEvent.KEYCODE_0)).toString()); return true }
                KeyEvent.KEYCODE_PERIOD, KeyEvent.KEYCODE_NUMPAD_DOT -> { type("."); return true }
                KeyEvent.KEYCODE_DEL -> { type("Xoá"); return true }
            }
        }
        return super.onKeyDown(keyCode, event)
    }

    @Deprecated("Back on the remote")
    override fun onBackPressed() {
        if (ipMode) showList() else super.onBackPressed()
    }

    /** A typed address: ask /api/tv/hello without a token. 401 = ViSUBLY 1.8+, 404 = older ViSUBLY, nothing = no ViSUBLY. */
    private fun connectIp() {
        val target = ip.trim()
        if (!Regex("^\\d{1,3}(\\.\\d{1,3}){3}$").matches(target)) { ipNote.text = "Địa chỉ chưa đủ, ví dụ 192.168.1.10"; return }
        ipNote.setTextColor(C.MUTED)
        ipNote.text = "Đang thử $target…"
        scope.launch {
            val probe = runCatching {
                kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
                    app.api.http.newCall(okhttp3.Request.Builder().url("http://$target:3588/api/tv/hello").build()).execute().use { it.code }
                }
            }.getOrDefault(-1)
            ipNote.setTextColor(C.WARN)
            when (probe) {
                401 -> pair(target, target, 3588, "", 3589, "")
                404 -> ipNote.text = "Máy này có ViSUBLY bản cũ. Cần bản 1.8 trở lên để xem trên TV."
                else -> ipNote.text = "Không thấy ViSUBLY ở $target. Kiểm tra ViSUBLY trên máy tính đang mở và Remote đang bật."
            }
        }
    }

    private fun pair(name: String, ip: String, port: Int, httpsHost: String, httpsPort: Int, version: String) {
        startActivity(Intent(this, PairActivity::class.java)
            .putExtra("name", name).putExtra("ip", ip).putExtra("port", port)
            .putExtra("httpsHost", httpsHost).putExtra("httpsPort", httpsPort).putExtra("version", version))
    }
}

// ---- TvPairCode: the TV shows the code, the PC shows the same code in "Cho phép TV kết nối?" ----------------------

class PairActivity : Screen() {
    private lateinit var box: FrameLayout
    private var poll: Job? = null
    private val pcName by lazy { intent.getStringExtra("name") ?: "" }
    private val ip by lazy { intent.getStringExtra("ip") ?: "" }
    private val port by lazy { intent.getIntExtra("port", 3588) }
    private var httpsHost = ""
    private var httpsPort = 3589
    private var base = ""

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        httpsHost = intent.getStringExtra("httpsHost") ?: ""
        httpsPort = intent.getIntExtra("httpsPort", 3589)
        box = FrameLayout(this)
        setContentView(box)
        start()
    }

    private fun page(build: LinearLayout.() -> Unit) {
        box.removeAllViews()
        val c = col().apply { gravity = Gravity.CENTER_HORIZONTAL; build() }
        box.addView(c, abs(160, 78, 640, -2, this))
    }

    private fun start() {
        poll?.cancel()
        page {
            addView(spinner(context, 28), lin(28, 28, context).margins(context, t = 150))
            addView(text("Đang hỏi $pcName…", 13f, W.REGULAR, C.INK2), lin(-2, -2, context).margins(context, t = 14))
        }
        poll = scope.launch {
            val api = app.api
            var pairing: Api.Pairing? = null
            var oldPc = false
            for (b in listOf(api.httpsBase(httpsHost, httpsPort), api.httpBase(ip, port)).filter { it.isNotEmpty() }) {
                try {
                    pairing = api.requestPairing(b, deviceName(), model())
                    base = b
                    break
                } catch (e: HttpError) {
                    if (e.code == 404) oldPc = true
                } catch (e: java.io.IOException) {
                    if (e.message == "old-pc") oldPc = true
                } catch (e: Exception) { /* next address */ }
            }
            val p = pairing ?: return@launch failed(if (oldPc) "Máy này có ViSUBLY bản cũ. Cần bản 1.8 trở lên để xem trên TV." else "Không kết nối được $pcName. Kiểm tra ViSUBLY trên máy tính đang mở và Remote đang bật.")
            waiting(p)
        }
    }

    private suspend fun waiting(p: Api.Pairing) {
        val ends = System.currentTimeMillis() + p.expiresIn * 1000L
        lateinit var status: TextView
        page {
            addView(row(8).apply {
                background = rounded(C.SURFACE, 99f, context)
                setPadding(dp(12), 0, dp(12), 0)
                addView(icon(R.drawable.ic_laptop, 14, C.INK2))
                addView(text("$pcName · $ip", 12f, W.REGULAR, C.INK2))
            }, lin(-2, 28, context))
            addView(text("Bấm Cho phép trên máy tính", 24f, W.SEMIBOLD), lin(-2, -2, context).margins(context, t = 18))
            addView(text("Máy tính đang hiện hộp “Cho phép TV kết nối?”. Kiểm tra mã trong hộp giống mã dưới đây rồi bấm Cho phép.", 13f, W.REGULAR, C.INK2, 0).apply { gravity = Gravity.CENTER; setLineSpacing(dp(4).toFloat(), 1f) }, lin(560, -2, context).margins(context, t = 10))
            addView(row(12).apply {
                contentDescription = "Mã ghép nối " + p.code.toCharArray().joinToString(" ")
                for (d in p.code) addView(text(d.toString(), 40f, W.MEDIUM).apply {
                    typeface = Fonts.mono
                    gravity = Gravity.CENTER
                    background = rounded(C.SURFACE, 14f, context, C.LINE2, 1.5f)
                }, lin(60, 72, context))
            }, lin(-2, -2, context).margins(context, t = 26))
            status = text("", 12f, W.REGULAR, C.MUTED)
            addView(row(8).apply { addView(spinner(context, 14)); addView(status) }, lin(-2, -2, context).margins(context, t = 18))
            val actions = row(10)
            val other = button("Chọn máy khác") { finish() }
            actions.addView(other)
            actions.addView(button("Tạo mã mới") { start() })
            addView(actions, lin(-2, -2, context).margins(context, t = 26))
            other.post { other.requestFocus() }
        }
        while (true) {
            val left = ((ends - System.currentTimeMillis()) / 1000).coerceAtLeast(0)
            status.text = "Đang chờ máy tính · mã hết hạn sau %d:%02d".format(left / 60, left % 60)
            if (left <= 0) return failed("Mã đã hết hạn. Tạo mã mới rồi bấm Cho phép trên máy tính.", retry = "Tạo mã mới")
            val (state, token) = runCatching { app.api.pairingStatus(base, p.requestId) }.getOrDefault("pending" to "")
            when (state) {
                "approved" -> if (token.isNotEmpty()) return done(token)
                "denied" -> return denied()
                "expired" -> return failed("Mã đã hết hạn. Tạo mã mới rồi bấm Cho phép trên máy tính.", retry = "Tạo mã mới")
            }
            delay(1500)
        }
    }

    private fun done(token: String) {
        app.store.savePairing(pcName, ip, port, httpsHost, httpsPort, intent.getStringExtra("version") ?: "", token)
        page {
            addView(FrameLayout(context).apply {
                background = rounded(C.LIME, 32f, context)
                addView(icon(R.drawable.ic_check, 32, C.DARK), FrameLayout.LayoutParams(dp(32), dp(32), Gravity.CENTER))
            }, lin(64, 64, context).margins(context, t = 50))
            addView(text("Đã ghép nối với $pcName", 24f, W.SEMIBOLD), lin(-2, -2, context).margins(context, t = 18))
            addView(text("Lần sau mở app là vào thẳng thư viện. TV đã ghép không bao giờ tự bị gỡ; gỡ trên PC ở Cài đặt › Remote, hoặc trong Cài đặt của TV.", 13f, W.REGULAR, C.INK2, 0).apply { gravity = Gravity.CENTER; setLineSpacing(dp(4).toFloat(), 1f) }, lin(560, -2, context).margins(context, t = 10))
            val go = button("Vào thư viện") {
                startActivity(Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK))
                finish()
            }
            addView(go, lin(-2, -2, context).margins(context, t = 26))
            go.post { go.requestFocus() }
        }
    }

    private fun denied() {
        page {
            addView(FrameLayout(context).apply {
                background = rounded(Color.TRANSPARENT, 32f, context, C.DANGER, 4f)
                addView(icon(R.drawable.ic_close, 28, C.DANGER), FrameLayout.LayoutParams(dp(28), dp(28), Gravity.CENTER))
            }, lin(64, 64, context).margins(context, t = 50))
            addView(text("Máy tính đã từ chối", 24f, W.SEMIBOLD), lin(-2, -2, context).margins(context, t = 18))
            addView(text("Có người bấm Từ chối trên $pcName, hoặc hộp đóng lại khi chưa ai bấm.", 13f, W.REGULAR, C.INK2, 0).apply { gravity = Gravity.CENTER }, lin(520, -2, context).margins(context, t = 10))
            val actions = row(10)
            val again = button("Thử lại") { start() }
            actions.addView(again)
            actions.addView(button("Chọn máy khác") { finish() })
            addView(actions, lin(-2, -2, context).margins(context, t = 26))
            again.post { again.requestFocus() }
        }
    }

    private fun failed(message: String, retry: String = "Thử lại") {
        page {
            addView(text("!", 34f, W.BOLD, C.WARN).apply { gravity = Gravity.CENTER; background = rounded(Color.TRANSPARENT, 32f, context, C.WARN, 4f) }, lin(64, 64, context).margins(context, t = 50))
            addView(text(message, 15f, W.MEDIUM, C.INK, 0).apply { gravity = Gravity.CENTER; setLineSpacing(dp(4).toFloat(), 1f) }, lin(560, -2, context).margins(context, t = 18))
            val actions = row(10)
            val again = button(retry) { start() }
            actions.addView(again)
            actions.addView(button("Chọn máy khác") { finish() })
            addView(actions, lin(-2, -2, context).margins(context, t = 26))
            again.post { again.requestFocus() }
        }
    }
}

// ---- TvOffline: the paired PC does not answer ---------------------------------------------------------------------

class OfflineActivity : Screen() {
    private lateinit var body: FrameLayout
    private var retryJob: Job? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val root = FrameLayout(this)
        root.addView(row(8).apply {
            addView(logo(context, 24))
            addView(text("ViSUBLY", 15f, W.BOLD))
        }, abs(48, 26, -2, -2, this))
        val seen = app.store.lastSeen
        if (seen > 0) {
            val time = java.text.SimpleDateFormat("HH:mm", java.util.Locale.US).format(java.util.Date(seen))
            root.addView(text("Lần cuối kết nối: ${Say.ago(seen)} $time", 11f, W.REGULAR, C.MUTED).apply { gravity = Gravity.END }, FrameLayout.LayoutParams(-2, -2, Gravity.END or Gravity.TOP).apply { topMargin = dp(30); rightMargin = dp(48) })
        }
        body = FrameLayout(this)
        root.addView(body, abs(180, 104, 600, 400, this))
        setContentView(root)
        check()
    }

    override fun onResume() {
        super.onResume()
        retryJob?.cancel()
        retryJob = scope.launch {
            while (true) {
                delay(10_000)
                val r = Connect.run(this@OfflineActivity)
                if (r != Connect.Result.Unreachable) { Connect.goAfter(this@OfflineActivity, r); return@launch }
            }
        }
    }

    override fun onPause() {
        retryJob?.cancel()
        super.onPause()
    }

    /** ViTVOS companion (port 8766) answering = the PC is on, only ViSUBLY is not running. */
    private fun check() {
        scope.launch {
            val pcOn = Api.portOpen(app.store.ip, 8766)
            render(pcOn)
        }
    }

    private fun render(pcOn: Boolean) {
        body.removeAllViews()
        val name = app.store.pcName.ifEmpty { "Máy tính" }
        val c = col().apply { gravity = Gravity.CENTER_HORIZONTAL }
        c.addView(FrameLayout(this).apply {
            background = rounded(Color.TRANSPARENT, 8f, context, C.DIM, 3.5f)
            addView(icon(if (pcOn) R.drawable.ic_info else R.drawable.ic_moon, 26, if (pcOn) C.WARN else C.MUTED), FrameLayout.LayoutParams(dp(26), dp(26), Gravity.CENTER))
        }, lin(76, 56, this))
        c.addView(text(if (pcOn) "PC đang bật, nhưng ViSUBLY chưa chạy" else "Không thấy $name", 22f, W.SEMIBOLD), lin(-2, -2, this).margins(this, t = 18))
        c.addView(text(
            if (pcOn) "Mở ViSUBLY trên máy tính, TV tự kết nối lại. Muốn khỏi mở tay: trên PC bật Cài đặt › Chạy ViSUBLY khi mở Windows."
            else "TV không thấy máy tính này trong mạng nhà. Bật máy tính, mở ViSUBLY rồi bấm Thử lại.",
            13f, W.REGULAR, C.INK2, 0).apply { gravity = Gravity.CENTER; setLineSpacing(dp(4).toFloat(), 1f) }, lin(-1, -2, this).margins(this, t = 10))
        val actions = row(10)
        if (!pcOn) actions.addView(row(6).apply {
            background = rounded(C.RAISED, 10f, context)
            alpha = 0.6f
            setPadding(dp(16), 0, dp(16), 0)
            addView(text("Bật PC", 13f, W.MEDIUM))
            addView(phaseTag("TV2"))
        }, lin(-2, 38, this))
        val retry = button("Thử lại") { retryNow() }
        actions.addView(retry)
        actions.addView(button("Chọn PC khác") { startActivity(Intent(this, FindActivity::class.java)) })
        c.addView(actions, lin(-2, -2, this).margins(this, t = 26))
        c.addView(text(
            if (pcOn) "TV tự thử lại mỗi 10 giây. TV biết PC đang bật nhờ PC companion của ViTVOS (cổng 8766) còn trả lời."
            else "TV tự thử lại mỗi 10 giây. Bật PC từ TV (Wake-on-LAN) có ở bản sau.",
            10f, W.REGULAR, C.MUTED, 0).apply { gravity = Gravity.CENTER }, lin(520, -2, this).margins(this, t = 22))
        body.addView(c, FrameLayout.LayoutParams(-1, -2))
        retry.post { retry.requestFocus() }
    }

    private fun retryNow() {
        body.alpha = 0.5f
        scope.launch {
            val r = Connect.run(this@OfflineActivity)
            body.alpha = 1f
            if (r != Connect.Result.Unreachable) Connect.goAfter(this@OfflineActivity, r) else check()
        }
    }
}
