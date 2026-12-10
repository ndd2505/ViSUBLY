package xyz.duytheegg.visubly.tv

// ---- Subtitles drawn by the TV app itself (TV1.3) -------------------------------------------------------------------
// The PC turns every subtitle (files next to the video, text tracks inside it, ASS) into WebVTT. The TV reads it,
// keeps the cues and shows the ones at "where the film is" + the delay chosen in Âm thanh & Phụ đề. Doing it here
// rather than in Media3 gives subtitles in stream mode too (the PC's stream starts at `offset`, the cues keep the
// film's own times) and lets the delay move in 0.1 s steps.

data class SubCue(val start: Double, val end: Double, val text: String)

object Vtt {
    private val TIME = Regex("""(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})""")
    private val TAG = Regex("""<[^>]*>""")

    /** Cues in time order. Tolerates SRT-style commas, missing hours, cue settings and styling tags. */
    fun parse(text: String): List<SubCue> {
        val out = ArrayList<SubCue>()
        val lines = text.replace("\r\n", "\n").replace('\r', '\n').split('\n')
        var i = 0
        while (i < lines.size) {
            val line = lines[i]
            val arrow = line.indexOf("-->")
            if (arrow < 0) { i++; continue }
            val a = time(line.substring(0, arrow))
            val b = time(line.substring(arrow + 3).trim().substringBefore(' '))
            i++
            val body = StringBuilder()
            while (i < lines.size && lines[i].isNotBlank()) {
                if (body.isNotEmpty()) body.append('\n')
                body.append(clean(lines[i]))
                i++
            }
            val t = body.toString().trim()
            if (a != null && b != null && b > a && t.isNotEmpty()) out += SubCue(a, b, t)
        }
        out.sortBy { it.start }
        return out
    }

    private fun time(s: String): Double? {
        val m = TIME.find(s.trim()) ?: return null
        val h = m.groupValues[1].ifEmpty { "0" }.toLong()
        val mi = m.groupValues[2].toLong()
        val se = m.groupValues[3].toLong()
        val frac = m.groupValues[4].padEnd(3, '0').take(3).toLong()
        return h * 3600 + mi * 60 + se + frac / 1000.0
    }

    private fun clean(s: String): String = TAG.replace(s, "")
        .replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">").replace("&nbsp;", " ").replace("&lrm;", "").replace("&rlm;", "")

    /** Text of the cues showing at t (several when they overlap), "" when none. */
    fun at(cues: List<SubCue>, t: Double): String {
        if (cues.isEmpty()) return ""
        // last cue that started at or before t
        var lo = 0
        var hi = cues.size - 1
        var idx = -1
        while (lo <= hi) {
            val mid = (lo + hi) ushr 1
            if (cues[mid].start <= t) { idx = mid; lo = mid + 1 } else hi = mid - 1
        }
        if (idx < 0) return ""
        val showing = ArrayList<String>(2)
        // overlapping cues: look back a little (long cues that started earlier and are still on)
        var k = idx
        while (k >= 0 && idx - k < 8) {
            val c = cues[k]
            if (c.end > t && c.start <= t) showing.add(0, c.text)
            k--
        }
        return showing.joinToString("\n")
    }
}

// ---- Small rules of the player, kept apart so they can be tested without a TV --------------------------------------

object Seek {
    /** Holding ◀ ▶: ×1, then ×2 → ×8 → ×32 the longer the key stays down (tvPlayerNote). */
    fun multiplier(heldMs: Long): Int = when {
        heldMs < 1200 -> 1
        heldMs < 2600 -> 2
        heldMs < 4200 -> 8
        else -> 32
    }

    /** "+7:34", "−0:20". */
    fun delta(sec: Double): String {
        val sign = if (sec < 0) "−" else "+"
        return sign + Say.clock(kotlin.math.abs(sec))
    }

    /** Which small picture shows second t: frame k of sheet k / perSheet, at (column, row). */
    data class Cell(val sheet: Int, val col: Int, val row: Int)

    fun cell(t: Double, step: Double, perSheet: Int, cols: Int, count: Int): Cell? {
        if (step <= 0 || count <= 0) return null
        val k = (t / step).toInt().coerceIn(0, count - 1)
        val inSheet = k % perSheet
        return Cell(k / perSheet, inSheet % cols, inSheet / cols)
    }

    /** Playback speeds offered by the Tốc độ pill, in order; labels with a Vietnamese comma. */
    val SPEEDS = floatArrayOf(1f, 1.25f, 1.5f, 2f, 0.75f)

    fun speedLabel(s: Float): String = (if (s == s.toInt().toFloat()) s.toInt().toString() else s.toString().replace('.', ',')) + "×"

    /** Subtitle delay shown in the panel: "0,0 s", "+0,3 s", "−1,2 s". */
    fun delayLabel(sec: Double): String {
        val tenths = Math.round(sec * 10)
        if (tenths == 0L) return "0,0 s"
        val sign = if (tenths < 0) "−" else "+"
        val a = kotlin.math.abs(tenths)
        return "$sign${a / 10},${a % 10} s"
    }
}

/** Language names for audio and subtitle choices (ISO 639-1 from the PC). */
object Lang {
    fun name(code: String): String = when (code.lowercase()) {
        "vi" -> "Tiếng Việt"; "en" -> "English"; "ja" -> "日本語 · Nhật"; "ko" -> "한국어 · Hàn"; "zh" -> "中文 · Trung"
        "fr" -> "Français"; "es" -> "Español"; "de" -> "Deutsch"; "th" -> "ไทย · Thái"; "ru" -> "Русский"; "it" -> "Italiano"
        "pt" -> "Português"; "id" -> "Bahasa Indonesia"; "ms" -> "Bahasa Melayu"; "hi" -> "हिन्दी · Hindi"
        "" -> ""; else -> code.uppercase()
    }

    fun channels(n: Int): String = when {
        n >= 8 -> "7.1"; n >= 6 -> "5.1"; n == 2 -> "2.0"; n == 1 -> "Mono"; n > 0 -> "$n kênh"; else -> ""
    }
}
