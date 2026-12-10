package xyz.duytheegg.visubly.tv

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** Subtitles drawn by the app and the small rules of the player (no TV needed). */
class PlayerRulesTest {
    private val vtt = """
        WEBVTT

        1
        00:00:01.000 --> 00:00:03.500 line:90%
        <i>Xin chào</i> &amp; tạm biệt

        00:00:03.000 --> 00:00:05.000
        Câu thứ hai
        dòng hai

        01:02:03,250 --> 01:02:04,000
        Kiểu SRT
    """.trimIndent()

    @Test fun parsesCuesTagsAndBothSeparators() {
        val cues = Vtt.parse(vtt)
        assertEquals(3, cues.size)
        assertEquals(1.0, cues[0].start, 1e-9)
        assertEquals(3.5, cues[0].end, 1e-9)
        assertEquals("Xin chào & tạm biệt", cues[0].text)
        assertEquals("Câu thứ hai\ndòng hai", cues[1].text)
        assertEquals(3723.25, cues[2].start, 1e-9)
    }

    @Test fun showsOverlappingCuesAndNothingBetween() {
        val cues = Vtt.parse(vtt)
        assertEquals("", Vtt.at(cues, 0.5))
        assertEquals("Xin chào & tạm biệt", Vtt.at(cues, 2.0))
        assertEquals("Xin chào & tạm biệt\nCâu thứ hai\ndòng hai", Vtt.at(cues, 3.2))
        assertEquals("", Vtt.at(cues, 10.0))
    }

    @Test fun shortTimesWithoutHours() {
        val cues = Vtt.parse("WEBVTT\n\n01:05.5 --> 01:07.000\nNgắn\n")
        assertEquals(65.5, cues.single().start, 1e-9)
    }

    @Test fun holdingSpeedsUp() {
        assertEquals(1, Seek.multiplier(300))
        assertEquals(2, Seek.multiplier(1500))
        assertEquals(8, Seek.multiplier(3000))
        assertEquals(32, Seek.multiplier(9000))
    }

    @Test fun pictureCells() {
        // frame 123 (t = 1230 s, step 10) sits on sheet 1, row 2, column 3
        assertEquals(Seek.Cell(1, 3, 2), Seek.cell(1235.0, 10.0, 100, 10, 700))
        // past the end: the last frame
        assertEquals(Seek.Cell(6, 9, 9), Seek.cell(99999.0, 10.0, 100, 10, 700))
        assertNull(Seek.cell(10.0, 0.0, 100, 10, 700))
    }

    @Test fun labels() {
        assertEquals("+7:34", Seek.delta(454.0))
        assertEquals("−0:20", Seek.delta(-20.0))
        assertEquals("1,25×", Seek.speedLabel(1.25f))
        assertEquals("2×", Seek.speedLabel(2f))
        assertEquals("0,0 s", Seek.delayLabel(0.04))
        assertEquals("+0,3 s", Seek.delayLabel(0.3))
        assertEquals("−1,2 s", Seek.delayLabel(-1.2))
    }

    @Test fun episodeNamesDropWhatTheFolderAlreadySays() {
        assertEquals("Tập 2", Say.episode(2, "Hành trình phương Nam - Tập 02", "Hành trình phương Nam"))
        assertEquals("Tập 1", Say.episode(1, "Bếp nhà mình 1", "Bếp nhà mình"))
        assertEquals("Tập 2 · Cá kho", Say.episode(2, "Bếp nhà mình 2 - Cá kho", "Bếp nhà mình"))
        assertEquals("Tập 3 · Pilot", Say.episode(3, "Show S01E03 Pilot", "Show"))
        assertEquals("Tập 4 · Đêm cuối", Say.episode(4, "Ep. 4 - Đêm cuối", "Mùa 1"))
        assertEquals("Tập 1", Say.episode(1, "Bếp nhà mình", "Bếp nhà mình"))
        // the number in the name is not the episode's place (Tập 01 missing): the name stays
        assertEquals("Tập 1 · Tập 02", Say.episode(1, "Hành trình phương Nam - Tập 02", "Hành trình phương Nam"))
        // a film whose name starts with a number keeps it
        assertEquals("Tập 1 · 1917", Say.episode(1, "1917", "Phim chiến tranh"))
        assertEquals("", Say.episodeRest("Hành trình phương Nam - Tập 05", "Hành trình phương Nam", 5))
    }
}
