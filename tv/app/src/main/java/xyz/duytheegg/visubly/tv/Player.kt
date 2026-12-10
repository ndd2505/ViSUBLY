package xyz.duytheegg.visubly.tv

import android.content.Intent
import android.graphics.Color
import android.os.Bundle
import android.os.SystemClock
import android.text.SpannableStringBuilder
import android.text.Spanned
import android.text.style.AbsoluteSizeSpan
import android.text.style.ForegroundColorSpan
import android.view.FocusFinder
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.FrameLayout
import androidx.annotation.OptIn
import androidx.media3.common.C as MC
import androidx.media3.common.MediaItem
import androidx.media3.common.MimeTypes
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.TrackSelectionOverride
import androidx.media3.common.Tracks
import androidx.media3.common.text.Cue
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.okhttp.OkHttpDataSource
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.ui.CaptionStyleCompat
import androidx.media3.ui.PlayerView
import androidx.media3.ui.SubtitleView
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject
import kotlin.math.abs
import kotlin.math.ceil

object Play {
    /** Opens the player: from the saved position, or from the start. `auto`: episodes in a row that started on their own. */
    fun start(screen: Screen, v: Video, fromStart: Boolean = false, auto: Int = 0) {
        val t = if (fromStart || v.watched) 0.0 else v.resume?.position ?: 0.0
        screen.startActivity(Intent(screen, PlayerActivity::class.java).putExtra("id", v.id).putExtra("t", t).putExtra("auto", auto))
    }
}

/**
 * TV1.3: the Netflix-style player of board 4 (tvPlayerNote on the master canvas).
 *  * Plays the file straight from the PC when this TV decodes it, otherwise asks the PC for an MPEG-TS stream that
 *    starts at a keyframe (audio to AC-3, picture copied or re-encoded on the PC's GPU).
 *  * ◀ ▶ pause and show the picture at the place it will go to, 10 s a press, faster while held; OK plays from there,
 *    Back goes back, letting go for 1.5 s plays from there.
 *  * ▼ (or Các tập) opens the folder's episodes over the video; Âm thanh & Phụ đề is one panel.
 *  * Subtitles are drawn by the app (Subs.kt), so they show in stream mode too and move with the delay setting.
 *  * Credits: a Tập tiếp theo card counts down; 3 episodes in a row with no key pressed: "Bạn vẫn đang xem?".
 * Positions go back to the PC (shared with PC and phone).
 */
@OptIn(markerClass = [UnstableApi::class])
class PlayerActivity : Screen() {
    private enum class Mode { NONE, BAR, SEEK, EPISODES, PANEL, PAUSED, NEXT, STILL }

    private val id by lazy { intent.getStringExtra("id") ?: "" }
    private var auto = 0
    private lateinit var view: PlayerView
    private lateinit var hud: PlayerHud
    private lateinit var subView: SubtitleView
    private var player: ExoPlayer? = null
    private var duration = 0.0
    private var sidecars: List<JSONObject> = emptyList()
    private var audios: List<JSONObject> = emptyList()
    private var embedded: List<JSONObject> = emptyList()
    private var video: Video? = null
    private var folder: Folder? = null
    private var nextVideo: Video? = null
    private var pictures: SeekPictures? = null
    private var titleText = ""
    private var formatText = ""

    // How it plays: straight from the file, or a stream from the PC that starts at `offset`.
    private var stream = false
    private var pictureOk = true
    private var container = true
    private var copyVideo = true
    private var copyAudio = false
    private var offset = 0.0
    private var audioIndex = 0
    private var audioOverride = false
    private var speed = 1f
    private var startJob: Job? = null
    private var holdForStill = false
    private var firstReady = true

    // Subtitles drawn by the app.
    private var cues: List<SubCue> = emptyList()
    private var subChoice = "off"
    private var subDelay = 0.0
    private var shownSub = "\u0000"
    private var subJob: Job? = null

    private var mode = Mode.NONE
    private var lastKey = SystemClock.uptimeMillis()
    private var pausedAt = 0L
    private var ended = false
    private var nextDismissed = false
    private var nextLeft = 0.0
    private var saver: Job? = null
    private var ticker: Job? = null
    private var stillTimer: Job? = null
    private var barFocus = 0
    private val choices by lazy { getSharedPreferences("choices", MODE_PRIVATE) }

    // Seeking with ◀ ▶.
    private var seekFrom = 0.0
    private var seekTarget = 0.0
    private var seekMult = 1
    private var seekWasPlaying = false
    private var holdStart = 0L
    private var lastStep = 0L
    private var commitJob: Job? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        window.decorView.setBackgroundColor(Color.BLACK)
        auto = intent.getIntExtra("auto", 0)
        holdForStill = auto >= 3
        val root = FrameLayout(this)
        view = PlayerView(this).apply {
            useController = false
            setShowBuffering(PlayerView.SHOW_BUFFERING_WHEN_PLAYING)
            setKeepContentOnPlayerReset(true)
            subtitleView?.visibility = View.GONE
        }
        root.addView(view, FrameLayout.LayoutParams(-1, -1))
        subView = SubtitleView(this)
        root.addView(subView, FrameLayout.LayoutParams(-1, -1))
        hud = PlayerHud(this, root)
        styleSubtitles()
        setContentView(root)
        wire()

        video = app.library.find(id)
        folder = video?.let { app.library.folderOf(it) }
        val f = folder
        val v = video
        nextVideo = if (f != null && v != null && !f.loose) f.videos.getOrNull(f.episode(v)) else null
        val episode = f != null && v != null && !f.loose
        titleText = when {
            v == null -> ""
            episode -> Say.episode(f!!.episode(v), v.title, f.name)
            else -> v.title
        }
        hud.folderLine.text = if (episode) f!!.name else ""
        hud.titleLine.text = titleText
        hud.episodesBtn.visibility = if (episode && f!!.videos.size > 1) View.VISIBLE else View.GONE
        hud.nextBtn.visibility = if (nextVideo != null) View.VISIBLE else View.GONE
        subDelay = choices.getFloat("d:$id", 0f).toDouble()
        scope.launch { open(intent.getDoubleExtra("t", 0.0)) }
    }

    private fun wire() {
        hud.playBtn.setOnClickListener { togglePause() }
        hud.episodesBtn.setOnClickListener { showEpisodes() }
        hud.audioBtn.setOnClickListener { showPanel() }
        hud.speedBtn.setOnClickListener { cycleSpeed() }
        hud.nextBtn.setOnClickListener { playNext(false) }
        hud.nextPlay.setOnClickListener { playNext(false) }
        hud.nextStay.setOnClickListener { dismissNext() }
        hud.stillGo.setOnClickListener { keepWatching() }
        hud.stillExit.setOnClickListener { finish() }
    }

    /** Cài đặt › Phụ đề: size and background, in the app's font, lifted off the bottom edge (TVs crop it). */
    private fun styleSubtitles() {
        val none = app.prefs.subBack == "Không"
        val back = when (app.prefs.subBack) { "Đặc" -> Color.BLACK; "Không" -> Color.TRANSPARENT; else -> 0x99000000.toInt() }
        subView.setStyle(CaptionStyleCompat(Color.WHITE, back, Color.TRANSPARENT,
            if (none) CaptionStyleCompat.EDGE_TYPE_OUTLINE else CaptionStyleCompat.EDGE_TYPE_NONE, Color.BLACK, Fonts.medium))
        val scale = when (app.prefs.subSize) { "Nhỏ" -> 0.78f; "Lớn" -> 1.22f; "Rất lớn" -> 1.44f; else -> 1f }
        subView.setFractionalTextSize(SubtitleView.DEFAULT_TEXT_SIZE_FRACTION * scale)
        subView.setApplyEmbeddedStyles(false)
        subView.setApplyEmbeddedFontSizes(false)
        placeSubtitles()
    }

    /** The subtitle line moves above the control bar and the episode strip. */
    private fun placeSubtitles() {
        val bottom = when (mode) { Mode.BAR -> 150; Mode.EPISODES -> 300; else -> 30 }
        subView.setPadding(dp(48), 0, dp(48), dp(bottom))
    }

    // ---- Opening ----------------------------------------------------------------------------------------------

    private var t0 = 0L
    /** Timings in logcat (tag VisPlayer): how long each step of opening and seeking took. */
    private fun mark(what: String) = android.util.Log.i("VisPlayer", "${SystemClock.uptimeMillis() - t0} ms  $what")

    private suspend fun open(t: Double) {
        t0 = SystemClock.uptimeMillis()
        val o = try { app.api.item(id) } catch (e: Exception) { return fail("Không mở được video này. Kiểm tra máy tính còn bật.") }
        val it = o.optJSONObject("item") ?: return fail("Không thấy video này trên máy tính.")
        val inf = o.optJSONObject("info") ?: return fail(
            if (o.optBoolean("cloud")) "Video này còn trên mây (iCloud, OneDrive…), chưa tải về máy tính. Mở trên PC để tải về rồi xem lại."
            else "Máy tính không đọc được video này."
        )
        if (titleText.isEmpty()) { titleText = it.optString("title"); hud.titleLine.text = titleText }
        sidecars = o.optJSONArray("sidecars")?.let { a -> (0 until a.length()).map { a.getJSONObject(it) } } ?: emptyList()
        audios = inf.optJSONArray("audio")?.let { a -> (0 until a.length()).map { a.getJSONObject(it) } } ?: emptyList()
        embedded = inf.optJSONArray("subtitles")?.let { a -> (0 until a.length()).map { a.getJSONObject(it) } }
            ?.filter { s -> s.optBoolean("text") && s.optString("url").isNotEmpty() } ?: emptyList()
        duration = inf.optDouble("duration", 0.0)
        mark("item")
        val vid = inf.optJSONObject("video")
        val vcodec = vid?.optString("codec") ?: ""
        val dv = it.optJSONObject("video")?.optInt("dv") ?: 0
        formatText = listOf(Say.codec(vcodec), Say.res(vid?.optInt("height") ?: 0)).filter { s -> s.isNotEmpty() }.joinToString(" ")
        // Dolby Vision profile 5 has no HDR10 fallback: without a DV decoder it plays with wrong colours, so the PC re-encodes it.
        pictureOk = Device.decodes(vcodec) && !(dv == 5 && "video/dolby-vision" !in Device.hardwareVideo)
        container = it.optString("ext") in setOf("mp4", "m4v", "mkv", "webm", "mov")
        audioIndex = firstAudio()
        val audioOk = audios.isEmpty() || audioDecodes(audios[audioIndex].optString("codec"))
        copyVideo = pictureOk
        copyAudio = audioOk
        stream = !(pictureOk && audioOk && container)
        audioOverride = !stream && audioIndex != defaultAudio()
        pictures = SeekPictures(app.api, id, scope).also { p -> p.start(t) }
        pickSub(firstSub(), remember = false)
        updatePill()
        start(t)
        if (holdForStill) showStill()
    }

    private fun audioDecodes(codec: String): Boolean = when (codec.lowercase()) {
        "aac", "mp3", "opus", "vorbis", "flac", "alac", "pcm_s16le", "pcm_s24le" -> true
        "ac3" -> "audio/ac3" in Device.audio
        "eac3" -> "audio/eac3" in Device.audio
        else -> false // DTS, TrueHD: the PC turns them into AC-3
    }

    private fun quality(): String = when (app.prefs.quality) { "1080p" -> "saver"; "720p" -> "720"; else -> "auto" }

    /** Plays from t: the file itself, or a new stream from the PC starting at the keyframe at or before t. */
    private fun start(t: Double) {
        startJob?.cancel()
        startJob = scope.launch {
            ended = false
            val p = player ?: makePlayer()
            val item = MediaItem.Builder()
            var startMs = 0L
            if (stream) {
                offset = runCatching { app.api.streamStart(id, t, copyVideo) }.getOrDefault(t).coerceAtMost(t)
                item.setUri(app.api.playUrl(id, offset, copyVideo, copyAudio, audioIndex, quality())).setMimeType(MimeTypes.VIDEO_MP2T)
            } else {
                offset = 0.0
                item.setUri(app.api.directUrl(id))
                startMs = (t * 1000).toLong()
            }
            mark(if (stream) "stream from $offset (copy $copyVideo/$copyAudio)" else "direct from $t")
            p.setMediaItem(item.build(), startMs)
            p.playWhenReady = !holdForStill
            p.prepare()
            showBadge()
            saver?.cancel()
            saver = scope.launch { while (true) { delay(15_000); save() } }
            if (ticker == null) ticker = scope.launch { while (true) { tick(); delay(200) } }
        }
    }

    private fun makePlayer(): ExoPlayer {
        val http = OkHttpDataSource.Factory(app.api.http).setDefaultRequestProperties(mapOf("Authorization" to "Bearer ${app.api.token}"))
        val p = ExoPlayer.Builder(this).setMediaSourceFactory(DefaultMediaSourceFactory(this).setDataSourceFactory(http)).build()
        // Subtitles are drawn by the app (Subs.kt): Media3's own text tracks stay off.
        p.trackSelectionParameters = p.trackSelectionParameters.buildUpon().setTrackTypeDisabled(MC.TRACK_TYPE_TEXT, true).build()
        p.addListener(object : Player.Listener {
            override fun onPlaybackStateChanged(state: Int) {
                if (state == Player.STATE_READY) {
                    mark("ready")
                    hud.status.text = ""
                    if (firstReady) { firstReady = false; if (mode == Mode.NONE && !holdForStill) { lastKey = SystemClock.uptimeMillis(); setMode(Mode.BAR) } }
                }
                if (state == Player.STATE_ENDED && !ended) { ended = true; finished() }
            }

            override fun onIsPlayingChanged(isPlaying: Boolean) { if (!isPlaying) save() }

            override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
                hud.setPlaying(playWhenReady)
                pausedAt = if (playWhenReady) 0L else SystemClock.uptimeMillis()
            }

            override fun onTracksChanged(tracks: Tracks) {
                if (audioOverride && !stream) { audioOverride = false; applyAudioOverride() }
            }

            override fun onPlayerError(error: PlaybackException) {
                val at = position()
                if (!stream) {
                    // The TV could not play the file itself after all: let the PC send a stream from here.
                    stream = true
                    copyAudio = false
                    start(at)
                } else if (copyVideo) {
                    copyVideo = false
                    start(at)
                } else fail("Không phát được video này (${error.errorCodeName}).")
            }
        })
        view.player = p
        player = p
        return p
    }

    private fun showBadge() {
        val a = audios.getOrNull(audioIndex)?.optString("codec")?.uppercase() ?: ""
        val text = when {
            !stream -> ""
            !copyVideo && !copyAudio -> "PC đang chuyển mã hình và tiếng"
            !copyVideo -> "PC đang chuyển mã hình sang HEVC"
            !copyAudio -> "PC đang chuyển mã tiếng · $a → AC-3"
            else -> ""
        }
        hud.badge.text = text
        hud.badge.visibility = if (text.isEmpty()) View.GONE else View.VISIBLE
    }

    private fun position(): Double = offset + (player?.currentPosition ?: 0L) / 1000.0

    private fun save(at: Double = position()) {
        if (at < 1 || duration <= 0) return
        val d = duration
        scope.launch { runCatching { app.api.saveResume(id, at.coerceAtMost(d), d) } }
    }

    private fun fail(message: String) {
        player?.release()
        player = null
        setMode(Mode.NONE)
        hud.status.text = message
        hud.status.setTextColor(C.INK)
    }

    // ---- The clock: subtitles, the bar, the credits card --------------------------------------------------------

    private fun tick() {
        val p = player ?: return
        val now = SystemClock.uptimeMillis()
        val pos = position()
        if (mode == Mode.NONE || mode == Mode.BAR || mode == Mode.EPISODES) {
            val txt = if (cues.isEmpty()) "" else Vtt.at(cues, pos - subDelay)
            if (txt != shownSub) {
                shownSub = txt
                subView.setCues(if (txt.isEmpty()) emptyList() else listOf(Cue.Builder().setText(txt).build()))
            }
        }
        when (mode) {
            Mode.BAR -> {
                updateBar()
                if (p.playWhenReady && now - lastKey > 4500) setMode(Mode.NONE)
            }
            Mode.NEXT -> {
                hud.nextProgress.fraction = if (duration > 0) (pos / duration).toFloat() else 0f
                if (app.prefs.autoNext && p.playWhenReady) {
                    nextLeft -= 0.2
                    val total = countdownSeconds()
                    hud.nextRing.fraction = (nextLeft / total).toFloat()
                    hud.nextPlayLabel.text = "Phát ngay · ${ceil(nextLeft.coerceAtLeast(0.0)).toInt()} giây"
                    if (nextLeft <= 0) playNext(true)
                }
            }
            else -> {}
        }
        if ((mode == Mode.NONE || mode == Mode.BAR) && !p.playWhenReady && pausedAt > 0 && p.playbackState != Player.STATE_ENDED &&
            now - maxOf(pausedAt, lastKey) > 8000) showPaused()
        if ((mode == Mode.NONE || mode == Mode.BAR) && nextVideo != null && !nextDismissed && duration > 120 && pos >= duration - 20 && p.playWhenReady) showNext()
    }

    private fun updateBar() {
        val p = player ?: return
        if (duration <= 0) return
        val pos = position()
        hud.bar.set((pos / duration).toFloat(), ((offset + p.bufferedPosition / 1000.0) / duration).toFloat())
        hud.remaining.text = "−" + Say.clock((duration - pos).coerceAtLeast(0.0))
        hud.clock.text = java.text.SimpleDateFormat("HH:mm", java.util.Locale.US).format(java.util.Date())
    }

    private fun setMode(m: Mode) {
        mode = m
        fun vis(on: Boolean) = if (on) View.VISIBLE else View.GONE
        hud.controls.visibility = vis(m == Mode.BAR)
        hud.seek.visibility = vis(m == Mode.SEEK)
        hud.episodes.visibility = vis(m == Mode.EPISODES)
        hud.panel.visibility = vis(m == Mode.PANEL)
        hud.paused.visibility = vis(m == Mode.PAUSED)
        hud.next.visibility = vis(m == Mode.NEXT)
        hud.still.visibility = vis(m == Mode.STILL)
        val subsOn = m == Mode.NONE || m == Mode.BAR || m == Mode.EPISODES
        subView.visibility = vis(subsOn)
        shownSub = "\u0000"
        placeSubtitles()
        if (m == Mode.BAR) {
            updateBar()
            hud.setPlaying(player?.playWhenReady == true)
            focusBar(barFocus)
        } else hud.bar.focusedLook = false
    }

    // ---- Keys ---------------------------------------------------------------------------------------------------

    private val handled = setOf(
        KeyEvent.KEYCODE_DPAD_UP, KeyEvent.KEYCODE_DPAD_DOWN, KeyEvent.KEYCODE_DPAD_LEFT, KeyEvent.KEYCODE_DPAD_RIGHT,
        KeyEvent.KEYCODE_DPAD_CENTER, KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER, KeyEvent.KEYCODE_BACK, KeyEvent.KEYCODE_ESCAPE,
        KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE, KeyEvent.KEYCODE_MEDIA_PLAY, KeyEvent.KEYCODE_MEDIA_PAUSE, KeyEvent.KEYCODE_SPACE,
        KeyEvent.KEYCODE_MEDIA_FAST_FORWARD, KeyEvent.KEYCODE_MEDIA_REWIND, KeyEvent.KEYCODE_MEDIA_NEXT
    )

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        val code = event.keyCode
        if (code !in handled) return super.dispatchKeyEvent(event)
        if (code == KeyEvent.KEYCODE_BACK || code == KeyEvent.KEYCODE_ESCAPE) {
            if (event.action == KeyEvent.ACTION_UP && !event.isCanceled) back()
            return true
        }
        if (event.action == KeyEvent.ACTION_UP) {
            if (mode == Mode.SEEK && isSeekKey(code)) { holdStart = 0L; scheduleCommit() }
            return true
        }
        if (event.action != KeyEvent.ACTION_DOWN) return true
        lastKey = SystemClock.uptimeMillis()
        auto = 0
        if (player == null) return true
        val dir = when (code) {
            KeyEvent.KEYCODE_DPAD_LEFT, KeyEvent.KEYCODE_MEDIA_REWIND -> -1
            KeyEvent.KEYCODE_DPAD_RIGHT, KeyEvent.KEYCODE_MEDIA_FAST_FORWARD -> 1
            else -> 0
        }
        val ok = code == KeyEvent.KEYCODE_DPAD_CENTER || code == KeyEvent.KEYCODE_ENTER || code == KeyEvent.KEYCODE_NUMPAD_ENTER
        if (code == KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE || code == KeyEvent.KEYCODE_SPACE || code == KeyEvent.KEYCODE_MEDIA_PLAY || code == KeyEvent.KEYCODE_MEDIA_PAUSE) {
            if (mode == Mode.NONE || mode == Mode.BAR || mode == Mode.PAUSED) {
                when (code) {
                    KeyEvent.KEYCODE_MEDIA_PLAY -> player?.play()
                    KeyEvent.KEYCODE_MEDIA_PAUSE -> player?.pause()
                    else -> togglePause()
                }
                setMode(Mode.BAR)
            }
            return true
        }
        if (code == KeyEvent.KEYCODE_MEDIA_NEXT) { if (nextVideo != null) playNext(false); return true }
        when (mode) {
            Mode.NONE -> when {
                dir != 0 -> beginSeek(dir, event)
                code == KeyEvent.KEYCODE_DPAD_DOWN -> if (hud.episodesBtn.visibility == View.VISIBLE) showEpisodes() else { barFocus = 1; setMode(Mode.BAR) }
                code == KeyEvent.KEYCODE_DPAD_UP -> { barFocus = 0; setMode(Mode.BAR) }
                ok -> { togglePause(); barFocus = 0; setMode(Mode.BAR) }
            }
            Mode.BAR -> {
                val buttons = barButtons()
                if (barFocus == 0) when {
                    dir != 0 -> beginSeek(dir, event)
                    code == KeyEvent.KEYCODE_DPAD_DOWN -> focusBar(1)
                    ok -> togglePause()
                } else when {
                    dir != 0 -> focusBar((barFocus + dir).coerceIn(1, buttons.size))
                    code == KeyEvent.KEYCODE_DPAD_UP -> focusBar(0)
                    ok -> buttons.getOrNull(barFocus - 1)?.performClick()
                }
            }
            Mode.SEEK -> when {
                dir != 0 -> stepSeek(dir, event)
                ok -> commitSeek()
            }
            Mode.EPISODES -> when {
                code == KeyEvent.KEYCODE_DPAD_UP -> setMode(Mode.NONE)
                dir != 0 -> {
                    val next = currentFocus?.focusSearch(if (dir < 0) View.FOCUS_LEFT else View.FOCUS_RIGHT)
                    if (next != null && isInside(next, hud.episodesList)) next.requestFocus()
                }
                ok -> currentFocus?.performClick()
            }
            Mode.PANEL -> {
                val stepper = currentFocus?.tag as? PlayerHud.Stepper
                when {
                    dir != 0 && stepper != null -> stepper.step(dir)
                    ok -> currentFocus?.performClick()
                    else -> panelMove(code)
                }
            }
            Mode.PAUSED -> setMode(Mode.BAR)
            Mode.NEXT -> if (ok) currentFocus?.performClick() else if (dir != 0) moveWithin(hud.next, code)
            Mode.STILL -> if (ok) currentFocus?.performClick() else if (dir != 0) moveWithin(hud.still, code)
        }
        return true
    }

    private fun isSeekKey(code: Int) = code == KeyEvent.KEYCODE_DPAD_LEFT || code == KeyEvent.KEYCODE_DPAD_RIGHT ||
        code == KeyEvent.KEYCODE_MEDIA_REWIND || code == KeyEvent.KEYCODE_MEDIA_FAST_FORWARD

    private var panelColumn: ViewGroup? = null

    /**
     * Moves in the Âm thanh & Phụ đề panel by its own shape, not Android's nearest-box guess (which sent ▼ from the
     * sound column across to the subtitle column): ▲▼ go down a column and on to the settings rows below it, ◀▶
     * change column, to the choice level with the one left.
     */
    private fun panelMove(code: Int) {
        fun items(g: ViewGroup) = (0 until g.childCount).map { g.getChildAt(it) }.filter { it.isFocusable && it.visibility == View.VISIBLE }
        fun childOf(g: ViewGroup, v: View): View? { var c: View? = v; while (c != null && c.parent !== g) c = c.parent as? View; return c }
        val f = currentFocus ?: return moveWithin(hud.panelBox, code)
        val col = listOf(hud.audioCol, hud.subsCol).firstOrNull { isInside(f, it) }
        val rows = items(hud.extraCol)
        when (code) {
            KeyEvent.KEYCODE_DPAD_DOWN, KeyEvent.KEYCODE_DPAD_UP -> {
                val d = if (code == KeyEvent.KEYCODE_DPAD_DOWN) 1 else -1
                if (col != null) {
                    panelColumn = col
                    val list = items(col)
                    val next = list.getOrNull(list.indexOf(childOf(col, f)) + d) ?: if (d > 0) rows.firstOrNull() else null
                    next?.requestFocus()
                } else {
                    val next = rows.getOrNull(rows.indexOf(childOf(hud.extraCol, f)) + d)
                        ?: if (d < 0) items(panelColumn ?: hud.audioCol).ifEmpty { items(hud.subsCol) }.lastOrNull() else null
                    next?.requestFocus()
                }
            }
            KeyEvent.KEYCODE_DPAD_LEFT, KeyEvent.KEYCODE_DPAD_RIGHT -> {
                val other = when {
                    col === hud.audioCol && code == KeyEvent.KEYCODE_DPAD_RIGHT -> hud.subsCol
                    col === hud.subsCol && code == KeyEvent.KEYCODE_DPAD_LEFT -> hud.audioCol
                    else -> null
                } ?: return
                val y = IntArray(2).also { f.getLocationOnScreen(it) }[1] + f.height / 2
                items(other).minByOrNull { v -> abs(IntArray(2).also { v.getLocationOnScreen(it) }[1] + v.height / 2 - y) }?.let { it.requestFocus(); panelColumn = other }
            }
        }
    }

    private fun isInside(v: View, parent: ViewGroup): Boolean {
        var p: Any? = v.parent
        while (p != null) { if (p === parent) return true; p = (p as? View)?.parent }
        return false
    }

    /** Focus moves only among the views of an open panel or card. */
    private fun moveWithin(group: ViewGroup, code: Int) {
        val dir = when (code) {
            KeyEvent.KEYCODE_DPAD_UP -> View.FOCUS_UP
            KeyEvent.KEYCODE_DPAD_DOWN -> View.FOCUS_DOWN
            KeyEvent.KEYCODE_DPAD_LEFT -> View.FOCUS_LEFT
            KeyEvent.KEYCODE_DPAD_RIGHT -> View.FOCUS_RIGHT
            else -> return
        }
        val focused = currentFocus?.takeIf { isInside(it, group) }
        val next = if (focused == null) FocusFinder.getInstance().findNextFocus(group, null, View.FOCUS_DOWN)
            else FocusFinder.getInstance().findNextFocus(group, focused, dir)
        next?.requestFocus()
    }

    private fun back() {
        lastKey = SystemClock.uptimeMillis()
        when (mode) {
            Mode.SEEK -> cancelSeek()
            Mode.EPISODES -> setMode(Mode.NONE)
            Mode.PANEL -> { barFocus = barButtons().indexOf(hud.audioBtn) + 1; setMode(Mode.BAR) }
            Mode.BAR -> setMode(Mode.NONE)
            Mode.PAUSED -> setMode(Mode.BAR)
            Mode.NEXT -> dismissNext()
            Mode.STILL -> keepWatching()
            Mode.NONE -> finish()
        }
    }

    private fun barButtons(): List<View> = listOf(hud.playBtn, hud.episodesBtn, hud.audioBtn, hud.speedBtn, hud.nextBtn).filter { it.visibility == View.VISIBLE }

    private fun focusBar(i: Int) {
        val buttons = barButtons()
        barFocus = i.coerceIn(0, buttons.size)
        if (barFocus == 0) {
            hud.bar.focusedLook = true
            hud.bar.requestFocus()
        } else {
            hud.bar.focusedLook = false
            buttons[barFocus - 1].requestFocus()
        }
    }

    private fun togglePause() {
        val p = player ?: return
        if (p.playbackState == Player.STATE_ENDED) { p.seekTo(0); p.play(); return }
        p.playWhenReady = !p.playWhenReady
    }

    // ---- Seeking ------------------------------------------------------------------------------------------------

    private fun stepSeconds(): Double = if (app.prefs.seekStep.startsWith("30")) 30.0 else 10.0

    private fun beginSeek(dir: Int, e: KeyEvent) {
        val p = player ?: return
        if (duration <= 0) return
        seekFrom = position()
        seekTarget = seekFrom
        seekWasPlaying = p.playWhenReady
        p.playWhenReady = false
        holdStart = 0L
        hud.seekTitle.text = "Tạm dừng để chọn chỗ" + if (titleText.isNotEmpty()) " · $titleText" else ""
        setMode(Mode.SEEK)
        stepSeek(dir, e)
    }

    private fun stepSeek(dir: Int, e: KeyEvent) {
        val now = SystemClock.uptimeMillis()
        scheduleCommit()
        if (e.repeatCount == 0 || holdStart == 0L) holdStart = now
        else if (now - lastStep < 110) return
        lastStep = now
        seekMult = if (e.repeatCount == 0) 1 else Seek.multiplier(now - holdStart)
        seekTarget = (seekTarget + dir * stepSeconds() * seekMult).coerceIn(0.0, (duration - 2).coerceAtLeast(0.0))
        updateSeek()
    }

    private fun scheduleCommit() {
        commitJob?.cancel()
        commitJob = scope.launch { delay(1500); commitSeek() }
    }

    private fun updateSeek() {
        val f = (seekTarget / duration).toFloat()
        hud.seekBar.set((seekFrom / duration).toFloat(), 0f, f)
        hud.seekTime.text = Say.clock(seekTarget)
        val d = seekTarget - seekFrom
        hud.seekDelta.text = if (abs(d) < 0.5) "" else Seek.delta(d) + if (seekMult > 1) " · tua ×$seekMult" else ""
        hud.seekRemaining.text = "−" + Say.clock((duration - seekTarget).coerceAtLeast(0.0))
        hud.setSeekHints(seekTarget, seekFrom)
        hud.placePreview(f, pictures?.available == true)
        updateSeekPicture()
    }

    private fun updateSeekPicture() {
        val pics = pictures ?: return
        if (!pics.available || mode != Mode.SEEK) return
        val t = seekTarget
        val bmp = pics.frame(t) { if (mode == Mode.SEEK && seekTarget == t) updateSeekPicture() } ?: pics.nearest(t)
        if (bmp != null) hud.sizePreview(bmp.width, bmp.height)
        hud.previewImg.setImageBitmap(bmp)
        hud.previewWait.visibility = if (bmp == null) View.VISIBLE else View.GONE
    }

    private fun commitSeek() {
        commitJob?.cancel()
        if (mode != Mode.SEEK) return
        val p = player ?: return
        val t = seekTarget
        barFocus = 0
        setMode(Mode.BAR)
        lastKey = SystemClock.uptimeMillis()
        if (abs(t - seekFrom) < 0.5) { p.playWhenReady = true; return }
        nextDismissed = false
        t0 = SystemClock.uptimeMillis(); mark("seek to $t")
        if (!stream) {
            p.seekTo((t * 1000).toLong())
            p.playWhenReady = true
        } else if (t >= offset && t - offset < p.bufferedPosition / 1000.0 - 1.0) {
            // Still inside what the stream has already sent: no new stream needed.
            p.seekTo(((t - offset) * 1000).toLong())
            p.playWhenReady = true
        } else start(t)
    }

    private fun cancelSeek() {
        commitJob?.cancel()
        setMode(Mode.NONE)
        player?.playWhenReady = true
    }

    // ---- Các tập ------------------------------------------------------------------------------------------------

    private fun showEpisodes() {
        val f = folder ?: return
        if (f.loose) return
        val head = SpannableStringBuilder(f.name)
        val tail = " · ${f.videos.size} tập · video vẫn phát phía sau"
        head.append(tail)
        head.setSpan(ForegroundColorSpan(C.MUTED), head.length - tail.length, head.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
        head.setSpan(AbsoluteSizeSpan(11, true), head.length - tail.length, head.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
        hud.episodesTitle.text = head
        val list = hud.episodesList
        list.adapter = Cells(f.videos, { it.id }, { parent -> hud.episodeCell(parent) }) { cell, v, i ->
            val h = cell.tag as PlayerHud.EpisodeCell
            h.frame.background = rounded(C.tone(v.id), 10f, this)
            app.images.into(h.img, v.id, dp(168))
            h.dur.text = if (v.dur > 0) Say.clock(v.dur) else ""
            h.dur.visibility = if (v.dur > 0) View.VISIBLE else View.GONE
            val current = v.id == id
            h.prog.fraction = when {
                current && duration > 0 -> (position() / duration).toFloat()
                v.watched -> 1f
                v.inProgress && v.dur > 0 -> (v.resume!!.position / v.dur).toFloat()
                else -> 0f
            }
            h.title.text = Say.episodeRest(v.title, folder?.name ?: "", i + 1).let { r -> if (r.isEmpty()) "Tập ${i + 1}" else "${i + 1} · $r" }
            val (note, color) = when {
                current -> "Đang phát" to C.LIME
                v.watched -> "Đã xem" to C.OK
                v.inProgress && v.dur > 0 -> Say.left(v.dur - v.resume!!.position) to C.INK2
                else -> "Chưa xem" to C.MUTED
            }
            h.note.text = note
            h.note.setTextColor(color)
            cell.setOnClickListener { pickEpisode(v) }
        }
        setMode(Mode.EPISODES)
        val cur = f.videos.indexOfFirst { it.id == id }.coerceAtLeast(0)
        (list.layoutManager as androidx.recyclerview.widget.LinearLayoutManager).scrollToPositionWithOffset(cur, 0)
        list.post { list.findViewHolderForAdapterPosition(cur)?.itemView?.requestFocus() }
    }

    private fun pickEpisode(v: Video) {
        if (v.id == id) { setMode(Mode.NONE); return }
        save()
        Play.start(this, v)
        finish()
    }

    // ---- Âm thanh & Phụ đề --------------------------------------------------------------------------------------

    /** Choices are kept for the whole folder (episodes), or for the one video when it is not in a folder. */
    private val choiceKey: String get() = folder?.takeIf { !it.loose }?.key?.let { "f:$it" } ?: "v:$id"

    private fun defaultAudio(): Int = audios.indexOfFirst { it.optBoolean("default") }.coerceAtLeast(0)

    private fun firstAudio(): Int {
        if (audios.isEmpty()) return 0
        val saved = choices.getString("a:$choiceKey", null)
        if (saved != null) {
            val i = if (saved.startsWith("#")) saved.drop(1).toIntOrNull() ?: -1 else audios.indexOfFirst { it.optString("lang") == saved }
            if (i in audios.indices) return i
        }
        return defaultAudio()
    }

    private fun firstSub(): String {
        fun side(lang: String) = sidecars.firstOrNull { it.optString("lang") == lang }?.let { "side:${it.optInt("n")}" }
        fun emb(lang: String) = embedded.firstOrNull { it.optString("lang") == lang }?.let { "emb:${it.optInt("index")}" }
        val saved = choices.getString("s:$choiceKey", null)
        if (saved != null) {
            when {
                saved == "off" -> return "off"
                saved.startsWith("side:") -> side(saved.removePrefix("side:"))?.let { return it }
                saved.startsWith("emb:") -> emb(saved.removePrefix("emb:"))?.let { return it }
            }
        }
        val pref = app.prefs.subLang
        if (pref == "Tắt") return "off"
        val code = if (pref == "English") "en" else "vi"
        return side(code) ?: emb(code) ?: sidecars.firstOrNull { it.optString("lang").isEmpty() }?.let { "side:${it.optInt("n")}" } ?: "off"
    }

    private fun audioName(a: JSONObject, i: Int): String {
        val lang = Lang.name(a.optString("lang"))
        val base = lang.ifEmpty { a.optString("title").ifEmpty { if (i == 0) "Gốc" else "Âm thanh ${i + 1}" } }
        val ch = Lang.channels(a.optInt("channels"))
        return if (ch.isEmpty()) base else "$base · $ch"
    }

    private fun audioNote(a: JSONObject): String {
        val codec = a.optString("codec").uppercase().replace("EAC3", "E-AC-3").replace("AC3", "AC-3")
        val how = if (audioDecodes(a.optString("codec"))) "phát thẳng" else "PC đổi sang AC-3 cho loa TV"
        val title = a.optString("title").takeIf { it.isNotEmpty() && Lang.name(a.optString("lang")).isNotEmpty() }
        return listOfNotNull(title, codec, how).joinToString(", ")
    }

    private fun subName(s: JSONObject): String =
        s.optString("label").ifEmpty { Lang.name(s.optString("lang")) }.ifEmpty { s.optString("title") }.ifEmpty { s.optString("name") }.ifEmpty { "Phụ đề" }

    private fun updatePill() {
        val a = audios.getOrNull(audioIndex)?.optString("lang")?.uppercase()?.ifEmpty { null } ?: "Gốc"
        val s = when {
            subChoice == "off" -> "Tắt"
            subChoice.startsWith("side:") -> sidecars.firstOrNull { "side:${it.optInt("n")}" == subChoice }?.optString("lang")?.uppercase()?.ifEmpty { null } ?: "Bật"
            else -> embedded.firstOrNull { "emb:${it.optInt("index")}" == subChoice }?.optString("lang")?.uppercase()?.ifEmpty { null } ?: "Bật"
        }
        hud.audioValue.text = "$a · $s"
    }

    private fun showPanel() {
        buildPanel()
        setMode(Mode.PANEL)
        val chosen = (1 until hud.audioCol.childCount).map { hud.audioCol.getChildAt(it) }.getOrNull(audioIndex)
            ?: hud.subsCol.getChildAt(1)
        chosen?.requestFocus()
    }

    private fun buildPanel() {
        val f = folder
        val episode = f != null && !f.loose && video != null
        hud.panelSub.text = (if (episode) "Tập ${f!!.episode(video!!)} · lựa chọn được nhớ cho cả thư mục này" else "Lựa chọn được nhớ cho video này")
        hud.audioCol.removeAllViews()
        hud.audioCol.addView(hud.columnTitle("Âm thanh"))
        if (audios.isEmpty()) hud.audioCol.addView(ctxText("Video không có tiếng"))
        audios.forEachIndexed { i, a -> hud.audioCol.addView(hud.option(audioName(a, i), audioNote(a), i == audioIndex) { pickAudio(i) }) }
        hud.subsCol.removeAllViews()
        hud.subsCol.addView(hud.columnTitle("Phụ đề"))
        hud.subsCol.addView(hud.option("Tắt", "", subChoice == "off") { choose("off") })
        for (s in sidecars) {
            val key = "side:${s.optInt("n")}"
            hud.subsCol.addView(hud.option(subName(s), "file ${s.optString("name")} cạnh video", subChoice == key) { choose(key) })
        }
        for (s in embedded) {
            val key = "emb:${s.optInt("index")}"
            val note = if (s.optString("codec").lowercase() in setOf("ass", "ssa")) "trong video, bản ASS, PC đổi sang chữ thường" else "trong video"
            hud.subsCol.addView(hud.option(subName(s), note, subChoice == key) { choose(key) })
        }
        if (sidecars.isEmpty() && embedded.isEmpty()) hud.subsCol.addView(ctxText("Không có phụ đề rời hay phụ đề chữ trong video"))
        hud.extraCol.removeAllViews()
        val sizes = listOf("Nhỏ", "Vừa", "Lớn", "Rất lớn")
        hud.extraCol.addView(hud.stepper("Cỡ chữ", sizes, sizes.indexOf(app.prefs.subSize).coerceAtLeast(1), "") { i ->
            app.prefs.subSize = sizes[i]; styleSubtitles(); ""
        })
        val backs = listOf("Không", "Mờ", "Đặc")
        hud.extraCol.addView(hud.stepper("Nền chữ", backs, backs.indexOf(app.prefs.subBack).coerceAtLeast(1), "") { i ->
            app.prefs.subBack = backs[i]; styleSubtitles(); ""
        })
        hud.extraCol.addView(hud.stepper("Lệch thời gian phụ đề", emptyList(), 0, Seek.delayLabel(subDelay)) { dir ->
            subDelay = (Math.round((subDelay + dir * 0.1) * 10) / 10.0).coerceIn(-30.0, 30.0)
            choices.edit().putFloat("d:$id", subDelay.toFloat()).apply()
            shownSub = "\u0000"
            Seek.delayLabel(subDelay)
        })
    }

    private fun ctxText(s: String) = text(s, 11f, W.REGULAR, C.MUTED, 2).apply { setPadding(dp(10), dp(6), dp(10), dp(6)) }

    private fun pickAudio(i: Int) {
        if (i == audioIndex || i !in audios.indices) return
        audioIndex = i
        val lang = audios[i].optString("lang")
        choices.edit().putString("a:$choiceKey", lang.ifEmpty { "#$i" }).apply()
        val ok = audioDecodes(audios[i].optString("codec"))
        val at = position()
        if (stream) {
            copyAudio = ok
            if (pictureOk && ok && container) stream = false
            start(at)
        } else if (ok) applyAudioOverride()
        else {
            stream = true
            copyVideo = pictureOk
            copyAudio = false
            start(at)
        }
        updatePill()
        buildPanel()
        hud.audioCol.getChildAt(i + 1)?.requestFocus()
    }

    private fun applyAudioOverride() {
        val p = player ?: return
        val groups = p.currentTracks.groups.filter { it.type == MC.TRACK_TYPE_AUDIO }
        val g = groups.getOrNull(audioIndex) ?: run { audioOverride = true; return }
        p.trackSelectionParameters = p.trackSelectionParameters.buildUpon().setOverrideForType(TrackSelectionOverride(g.mediaTrackGroup, 0)).build()
    }

    private fun choose(key: String) {
        pickSub(key, remember = true)
        updatePill()
        buildPanel()
        val idx = when {
            key == "off" -> 1
            key.startsWith("side:") -> 2 + sidecars.indexOfFirst { "side:${it.optInt("n")}" == key }
            else -> 2 + sidecars.size + embedded.indexOfFirst { "emb:${it.optInt("index")}" == key }
        }
        hud.subsCol.getChildAt(idx)?.requestFocus()
    }

    /** Loads the chosen subtitle (WebVTT from the PC) and keeps the choice for the folder. */
    private fun pickSub(key: String, remember: Boolean) {
        subChoice = key
        subJob?.cancel()
        cues = emptyList()
        shownSub = "\u0000"
        subView.setCues(emptyList())
        val src: JSONObject? = when {
            key.startsWith("side:") -> sidecars.firstOrNull { "side:${it.optInt("n")}" == key }
            key.startsWith("emb:") -> embedded.firstOrNull { "emb:${it.optInt("index")}" == key }
            else -> null
        }
        if (remember) {
            val saved = when {
                src == null -> "off"
                key.startsWith("side:") -> "side:${src.optString("lang")}"
                else -> "emb:${src.optString("lang")}"
            }
            choices.edit().putString("s:$choiceKey", saved).apply()
        }
        val url = src?.optString("url")?.takeIf { it.isNotEmpty() } ?: return
        subJob = scope.launch {
            val parsed = runCatching { val t = app.api.text(url); withContext(Dispatchers.Default) { Vtt.parse(t) } }.getOrNull()
            if (parsed != null && subChoice == key) { cues = parsed; shownSub = "\u0000" }
        }
    }

    private fun cycleSpeed() {
        val list = Seek.SPEEDS
        val i = list.indexOfFirst { it == speed }
        speed = list[(i + 1) % list.size]
        player?.setPlaybackSpeed(speed)
        hud.speedValue.text = Seek.speedLabel(speed)
    }

    // ---- Paused, credits, still watching -------------------------------------------------------------------------

    private fun showPaused() {
        val f = folder
        val episode = f != null && !f.loose
        hud.pausedFolder.text = if (episode) f!!.name else titleText
        hud.pausedEpisode.text = if (episode) titleText else ""
        hud.pausedEpisode.visibility = if (episode) View.VISIBLE else View.GONE
        val sub = when {
            subChoice == "off" -> ""
            subChoice.startsWith("side:") -> sidecars.firstOrNull { "side:${it.optInt("n")}" == subChoice }?.let { "Phụ đề " + subName(it) } ?: ""
            else -> embedded.firstOrNull { "emb:${it.optInt("index")}" == subChoice }?.let { "Phụ đề " + subName(it) } ?: ""
        }
        hud.pausedMeta.text = listOf(Say.left((duration - position()).coerceAtLeast(0.0)), formatText, sub).filter { it.isNotEmpty() }.joinToString(" · ")
        setMode(Mode.PAUSED)
    }

    private fun countdownSeconds(): Double = app.prefs.countdown.takeWhile { it.isDigit() }.toDoubleOrNull()?.takeIf { it > 0 } ?: 10.0

    private fun showNext() {
        val n = nextVideo ?: return
        val f = folder ?: return
        hud.nextTitle.text = Say.episode(f.episode(n), n.title, f.name)
        hud.nextMeta.text = listOfNotNull(if (n.dur > 0) Say.clock(n.dur) else null, Say.langBadge(n.subs).takeIf { it.isNotEmpty() }?.let { "Phụ đề $it" }).joinToString(" · ")
        hud.nextPic.first.background = rounded(C.tone(n.id), 9f, this)
        app.images.into(hud.nextPic.second, n.id, dp(128))
        nextLeft = countdownSeconds()
        val autoOn = app.prefs.autoNext
        hud.nextPlayLabel.text = if (autoOn) "Phát ngay · ${nextLeft.toInt()} giây" else "Phát ngay"
        hud.nextRing.visibility = if (autoOn) View.VISIBLE else View.GONE
        hud.nextRing.fraction = 1f
        setMode(Mode.NEXT)
        hud.nextPlay.requestFocus()
    }

    private fun dismissNext() {
        nextDismissed = true
        setMode(Mode.NONE)
    }

    /** End of the video: counts as watched on the PC; next episode when Tự sang tập sau is on. */
    private fun finished() {
        save(duration)
        if (nextVideo != null && app.prefs.autoNext) playNext(true) else finish()
    }

    /** byItself: the countdown or the end of the video started it (counts toward "Bạn vẫn đang xem?"). */
    private fun playNext(byItself: Boolean) {
        val n = nextVideo ?: return
        if (!ended) save()
        startActivity(Intent(this, PlayerActivity::class.java).putExtra("id", n.id)
            .putExtra("t", if (n.inProgress) n.resume!!.position else 0.0).putExtra("auto", if (byItself) auto + 1 else 0))
        finish()
    }

    private fun showStill() {
        val name = folder?.takeIf { !it.loose }?.name ?: titleText
        hud.stillTitle.text = "Bạn vẫn đang xem “$name” chứ?"
        setMode(Mode.STILL)
        hud.stillGo.requestFocus()
        stillTimer?.cancel()
        stillTimer = scope.launch { delay(5 * 60_000L); finish() }
    }

    private fun keepWatching() {
        stillTimer?.cancel()
        holdForStill = false
        auto = 0
        setMode(Mode.NONE)
        player?.play()
    }

    override fun onPause() {
        save()
        player?.pause()
        super.onPause()
    }

    override fun onDestroy() {
        saver?.cancel()
        ticker?.cancel()
        commitJob?.cancel()
        player?.release()
        player = null
        pictures?.release()
        super.onDestroy()
    }
}
