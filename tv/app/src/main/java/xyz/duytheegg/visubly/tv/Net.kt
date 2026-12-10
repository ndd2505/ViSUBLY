package xyz.duytheegg.visubly.tv

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.os.Build
import android.os.Handler
import android.os.Looper
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.net.Inet4Address
import java.net.InetSocketAddress
import java.net.Socket
import java.net.URLEncoder
import java.time.Instant
import java.util.concurrent.TimeUnit

// ---- What the PC sends (src/main/tv-api.js) -----------------------------------------------------------------------

data class Resume(val position: Double, val duration: Double, val watched: Boolean, val updatedAt: Long, val device: String) {
    companion object {
        fun from(o: JSONObject?): Resume? = o?.let {
            Resume(it.optDouble("position", 0.0), it.optDouble("duration", 0.0), it.optBoolean("watched"), iso(it.optString("updatedAt")), it.optString("device"))
        }
    }
}

data class Video(
    val id: String, val title: String, val name: String, val folder: String, val relativePath: String, val ext: String,
    val size: Long, val modifiedAt: Long, val sub: Boolean, val subs: List<String>, val duration: Double,
    val codec: String, val width: Int, val height: Int, val hdr: String, val dv: Int, val resume: Resume?
) {
    val dur: Double get() = if (duration > 0) duration else resume?.duration ?: 0.0
    val inProgress: Boolean get() = resume != null && resume.position > 0 && !resume.watched
    val watched: Boolean get() = resume?.watched == true
    val format: String get() = listOf(Say.codec(codec), Say.res(height) + if (hdr.isNotEmpty()) " " + hdr.uppercase().replace("HDR10", "HDR10") else "").filter { it.isNotBlank() }.joinToString(" ")

    companion object {
        fun from(o: JSONObject): Video {
            val v = o.optJSONObject("video")
            val subs = o.optJSONArray("subs")?.let { a -> (0 until a.length()).map { a.optString(it) } } ?: emptyList()
            return Video(
                o.optString("id"), o.optString("title"), o.optString("name"), o.optString("folder"), o.optString("relativePath"), o.optString("ext"),
                o.optLong("size"), iso(o.optString("modifiedAt")), o.optBoolean("sub"), subs, o.optDouble("duration", 0.0),
                v?.optString("codec") ?: "", v?.optInt("width") ?: 0, v?.optInt("height") ?: 0, v?.optString("hdr") ?: "", v?.optInt("dv") ?: 0,
                Resume.from(o.optJSONObject("resume"))
            )
        }
    }
}

data class Hello(val api: Int, val pc: String, val version: String, val httpsHost: String, val httpsPort: Int, val saveResume: Boolean, val folder: String, val deviceName: String)

fun iso(s: String?): Long = if (s.isNullOrBlank()) 0L else runCatching { Instant.parse(s).toEpochMilli() }.getOrDefault(0L)

class HttpError(val code: Int, message: String = "HTTP $code") : IOException(message)

// ---- Talking to the PC ------------------------------------------------------------------------------------------

class Api(private val store: PairStore) {
    val http: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(4, TimeUnit.SECONDS)
        .readTimeout(20, TimeUnit.SECONDS)
        .build()
    private val quick = http.newBuilder().connectTimeout(3, TimeUnit.SECONDS).readTimeout(5, TimeUnit.SECONDS).build()
    private val JSON = "application/json; charset=utf-8".toMediaType()

    /** "https://<id>.lan.visubly.duytheegg.xyz:3589" or "http://<ip>:3588", chosen by connect(). */
    @Volatile var base: String = ""
        private set
    val secure: Boolean get() = base.startsWith("https:")
    val token: String get() = store.token ?: ""

    fun httpBase(ip: String = store.ip, port: Int = store.port) = "http://$ip:$port"
    fun httpsBase(host: String = store.httpsHost, port: Int = store.httpsPort) = if (host.isEmpty()) "" else "https://$host:$port"

    /** HTTPS first (the PC's own certificate), then plain http on the LAN. Throws HttpError(401) when the PC removed this TV. */
    suspend fun connect(): Hello = withContext(Dispatchers.IO) {
        var last: Exception? = null
        for (b in listOf(httpsBase(), httpBase()).filter { it.isNotEmpty() }) {
            try {
                val o = call(quick, Request.Builder().url("$b/api/tv/hello").header("Authorization", "Bearer $token").build())
                base = b
                val hello = parseHello(o)
                if (hello.httpsHost.isNotEmpty() && hello.httpsHost != store.httpsHost) store.updateHttps(hello.httpsHost, hello.httpsPort)
                store.updateSeen(hello.version, hello.pc)
                return@withContext hello
            } catch (e: HttpError) {
                if (e.code == 401) throw e
                last = e
            } catch (e: Exception) {
                last = e
            }
        }
        throw last ?: IOException("no address")
    }

    private fun parseHello(o: JSONObject): Hello {
        val h = o.optJSONObject("https")
        val folder = o.optJSONObject("folder")
        return Hello(o.optInt("api"), o.optString("pc"), o.optString("version"), h?.optString("host") ?: "", h?.optInt("port") ?: 3589,
            o.optBoolean("saveResume", true), folder?.optString("name") ?: "", o.optJSONObject("device")?.optString("name") ?: "")
    }

    suspend fun library(): Pair<String, List<Video>> = withContext(Dispatchers.IO) {
        val o = get("/api/library")
        val a = o.optJSONArray("videos") ?: JSONArray()
        (o.optJSONObject("folder")?.optString("name") ?: "") to (0 until a.length()).map { Video.from(a.getJSONObject(it)) }
    }

    suspend fun item(id: String): JSONObject = withContext(Dispatchers.IO) { get("/api/library/${enc(id)}") }

    suspend fun saveResume(id: String, position: Double, duration: Double, watched: Boolean = false): Resume? = withContext(Dispatchers.IO) {
        val body = JSONObject().put("id", id).put("position", position).put("duration", duration).put("watched", watched)
        Resume.from(post("/api/resume", body).optJSONObject("resume"))
    }

    suspend fun removeResume(id: String) = withContext(Dispatchers.IO) {
        call(http, Request.Builder().url("$base/api/resume/${enc(id)}").delete().header("Authorization", "Bearer $token").build())
    }

    fun thumbUrl(id: String) = "$base/api/thumb/${enc(token)}/${enc(id)}"
    fun directUrl(id: String) = "$base/api/video/${enc(id)}"
    /** quality: "auto" (up to 4K) | "saver" (1080p) | "720", used only when the PC has to re-encode the picture. */
    fun playUrl(id: String, t: Double, copyVideo: Boolean, copyAudio: Boolean, audioIndex: Int, quality: String) =
        "$base/api/tv/play/${enc(id)}?t=${"%.3f".format(java.util.Locale.US, t)}&v=${if (copyVideo) "copy" else "enc"}&a=${if (copyAudio) "copy" else "ac3"}&ai=$audioIndex&q=$quality"
    fun absolute(path: String) = if (path.startsWith("http")) path else base + path

    /** Where a stream asked for at t really starts (the keyframe at or before t when the picture is copied). */
    suspend fun streamStart(id: String, t: Double, copyVideo: Boolean): Double = withContext(Dispatchers.IO) {
        get("/api/tv/start/${enc(id)}?t=${"%.3f".format(java.util.Locale.US, t)}&v=${if (copyVideo) "copy" else "enc"}").optDouble("start", t)
    }

    /** A text file from the PC (subtitles as WebVTT). */
    suspend fun text(path: String): String = withContext(Dispatchers.IO) {
        http.newCall(Request.Builder().url(absolute(path)).header("Authorization", "Bearer $token").build()).execute().use { r ->
            if (!r.isSuccessful) throw HttpError(r.code)
            r.body?.string() ?: ""
        }
    }

    fun get(path: String): JSONObject = call(http, Request.Builder().url(base + path).header("Authorization", "Bearer $token").build())
    fun post(path: String, body: JSONObject): JSONObject =
        call(http, Request.Builder().url(base + path).post(body.toString().toRequestBody(JSON)).header("Authorization", "Bearer $token").build())

    // ---- Pairing (no token yet; the base is the PC that was picked) ----
    data class Pairing(val requestId: String, val code: String, val expiresIn: Int, val api: Int)

    suspend fun requestPairing(base: String, deviceName: String, model: String): Pairing = withContext(Dispatchers.IO) {
        val body = JSONObject().put("kind", "tv").put("deviceName", deviceName).put("model", model)
        val o = call(quick, Request.Builder().url("$base/api/request-pairing").post(body.toString().toRequestBody(JSON)).build())
        if (o.optString("code").isEmpty()) throw IOException("old-pc")
        Pairing(o.optString("requestId"), o.optString("code"), o.optInt("expiresIn", 120), o.optInt("api"))
    }

    /** pending | approved (+token) | denied | expired */
    suspend fun pairingStatus(base: String, requestId: String): Pair<String, String> = withContext(Dispatchers.IO) {
        val o = call(quick, Request.Builder().url("$base/api/pairing-status?requestId=${enc(requestId)}").build())
        o.optString("status") to o.optString("token")
    }

    private fun call(client: OkHttpClient, req: Request): JSONObject {
        client.newCall(req).execute().use { r: Response ->
            val text = r.body?.string() ?: ""
            if (!r.isSuccessful) throw HttpError(r.code)
            return if (text.isBlank()) JSONObject() else JSONObject(text)
        }
    }

    companion object {
        fun enc(s: String): String = URLEncoder.encode(s, "UTF-8").replace("+", "%20")

        /** TV2 "Bật PC" hint and the Offline screen: is something answering on the PC's ViTVOS companion port? */
        suspend fun portOpen(ip: String, port: Int, timeoutMs: Int = 1500): Boolean = withContext(Dispatchers.IO) {
            runCatching { Socket().use { it.connect(InetSocketAddress(ip, port), timeoutMs); true } }.getOrDefault(false)
        }
    }
}

// ---- Live updates (WebSocket /ws): library_changed, resume_changed, library_probed --------------------------------

class Events(private val api: Api, private val onEvent: (String) -> Unit) {
    private val main = Handler(Looper.getMainLooper())
    /** A PC that sleeps or drops off Wi-Fi sends nothing: a ping every 15 s without a pong ends the socket. */
    private val client = api.http.newBuilder().pingInterval(15, TimeUnit.SECONDS).build()
    private var ws: WebSocket? = null
    private var stopped = true
    private var backoff = 2000L
    private var dropped = false
    var onUnpaired: (() -> Unit)? = null
    /** false as soon as the link drops (the PC quit or turned Remote off); "reconnected" follows when it is back. */
    var onLink: ((Boolean) -> Unit)? = null

    fun start() {
        if (!stopped) return
        stopped = false
        open()
    }

    fun stop() {
        stopped = true
        main.removeCallbacksAndMessages(null)
        ws?.close(1000, "bye")
        ws = null
    }

    private fun open() {
        if (stopped || api.base.isEmpty()) return
        val url = api.base.replaceFirst("http", "ws") + "/ws"
        ws = client.newWebSocket(Request.Builder().url(url).header("Authorization", "Bearer ${api.token}").build(), object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) = main.post {
                if (webSocket !== ws) return@post
                backoff = 2000L
                // Back after a drop: whatever changed meanwhile was missed, so the screen reloads.
                if (dropped) { dropped = false; onEvent("reconnected") }
            }.let { }
            override fun onMessage(webSocket: WebSocket, text: String) {
                val type = runCatching { JSONObject(text).optString("type") }.getOrDefault("")
                if (type.isNotEmpty()) main.post { if (webSocket === ws) onEvent(type) }
            }
            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(code, null)
                main.post { ended(webSocket, code) }
            }
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                main.post { ended(webSocket, response?.code ?: 0) }
            }
        })
    }

    /** 4401 = the PC removed this TV (or its pairing ended). Anything else: try again, waiting longer each time. */
    private fun ended(socket: WebSocket, code: Int) {
        if (socket !== ws) return
        ws = null
        if (code == 4401 || code == 401) { onUnpaired?.invoke(); return }
        if (stopped) return
        if (!dropped) onLink?.invoke(false)
        dropped = true
        main.postDelayed({ open() }, backoff)
        backoff = (backoff * 2).coerceAtMost(30_000L)
    }
}

// ---- Finding ViSUBLY on the home network (Bonjour _visubly._tcp) ------------------------------------------------

data class FoundPc(val serviceName: String, val name: String, val ip: String, val port: Int, val api: Int, val version: String, val httpsId: String, val httpsPort: Int) {
    val ready: Boolean get() = api >= 1
    val httpsHost: String get() = if (httpsId.isEmpty()) "" else "$httpsId.lan.visubly.duytheegg.xyz"
}

class Discovery(ctx: Context, private val onChange: (List<FoundPc>) -> Unit) {
    private val nsd = ctx.getSystemService(Context.NSD_SERVICE) as NsdManager
    private val main = Handler(Looper.getMainLooper())
    private val found = LinkedHashMap<String, FoundPc>()
    private val queue = ArrayDeque<NsdServiceInfo>()
    private var resolving = false
    private var listener: NsdManager.DiscoveryListener? = null

    fun start() {
        if (listener != null) return
        val l = object : NsdManager.DiscoveryListener {
            override fun onDiscoveryStarted(serviceType: String) {}
            override fun onDiscoveryStopped(serviceType: String) {}
            override fun onStartDiscoveryFailed(serviceType: String, errorCode: Int) { main.post { listener = null } }
            override fun onStopDiscoveryFailed(serviceType: String, errorCode: Int) {}
            override fun onServiceFound(info: NsdServiceInfo) = main.post { queue.addLast(info); next() }.let { }
            override fun onServiceLost(info: NsdServiceInfo) = main.post {
                if (found.remove(info.serviceName) != null) onChange(found.values.toList())
            }.let { }
        }
        listener = l
        runCatching { nsd.discoverServices("_visubly._tcp", NsdManager.PROTOCOL_DNS_SD, l) }.onFailure { listener = null }
    }

    fun stop() {
        listener?.let { runCatching { nsd.stopServiceDiscovery(it) } }
        listener = null
        queue.clear()
    }

    // The old resolve API takes one request at a time.
    @Suppress("DEPRECATION")
    private fun next() {
        if (resolving || queue.isEmpty()) return
        resolving = true
        val info = queue.removeFirst()
        nsd.resolveService(info, object : NsdManager.ResolveListener {
            override fun onResolveFailed(serviceInfo: NsdServiceInfo, errorCode: Int) = main.post { resolving = false; next() }.let { }
            override fun onServiceResolved(s: NsdServiceInfo) = main.post {
                resolving = false
                val ip = hostOf(s)
                if (ip.isNotEmpty()) {
                    val txt = s.attributes.mapValues { (_, v) -> v?.toString(Charsets.UTF_8) ?: "" }
                    val name = s.serviceName.removePrefix("ViSUBLY Desktop - ").trim()
                    found[s.serviceName] = FoundPc(s.serviceName, name, ip, s.port, txt["api"]?.toIntOrNull() ?: 0, txt["v"] ?: "",
                        txt["id"] ?: "", txt["hp"]?.toIntOrNull() ?: 3589)
                    onChange(found.values.toList())
                }
                next()
            }.let { }
        })
    }

    @Suppress("DEPRECATION")
    private fun hostOf(s: NsdServiceInfo): String {
        if (Build.VERSION.SDK_INT >= 34) {
            s.hostAddresses.firstOrNull { it is Inet4Address }?.hostAddress?.let { return it }
        }
        val h = s.host ?: return ""
        return if (h is Inet4Address) h.hostAddress ?: "" else ""
    }
}
