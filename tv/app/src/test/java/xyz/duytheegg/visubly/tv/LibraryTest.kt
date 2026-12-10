package xyz.duytheegg.visubly.tv

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** How the TV turns the PC's flat video list into folders, episodes and rows (no Android needed). */
class LibraryTest {
    private val day = 86_400_000L
    private val now = System.currentTimeMillis()

    private fun video(name: String, folder: String = "", resume: Resume? = null, modifiedAt: Long = now - 30 * day, duration: Double = 1200.0) =
        Video("v" + name.hashCode().toString(16), name.substringBeforeLast('.'), name, folder, if (folder.isEmpty()) name else "$folder\\$name", "mp4",
            100L shl 20, modifiedAt, false, emptyList(), duration, "hevc", 1920, 1080, "", 0, resume)

    private fun watching(position: Double, at: Long, device: String = "PC") = Resume(position, 1200.0, false, at, device)
    private val done = Resume(0.0, 1200.0, true, now - day, "PC")

    @Test fun episodesInNumberOrder() {
        val names = listOf("Tập 10.mp4", "Tập 2.mp4", "Tập 1.mp4", "tập 03.mp4")
        val lib = Library("Phim", names.map { video(it, "Phim bộ") })
        assertEquals(listOf("Tập 1.mp4", "Tập 2.mp4", "tập 03.mp4", "Tập 10.mp4"), lib.folders.single().videos.map { it.name })
    }

    @Test fun vietnameseLettersSortLikeVietnamese() {
        assertTrue(Library.natural("Ánh trăng", "Bình minh") < 0)
        assertTrue(Library.natural("Đêm", "Em") < 0)
        assertTrue(Library.natural("Đêm", "Dâu") > 0)
    }

    @Test fun looseVideosAndNestedFolders() {
        val lib = Library("Video", listOf(video("Clip.mp4"), video("A.mp4", "Phim\\Hàn Quốc"), video("B.mp4", "Phim\\Hàn Quốc")))
        assertEquals("Hàn Quốc", lib.folders.single().name)
        assertEquals("Video lẻ", lib.loose!!.name)
        assertEquals(2, lib.allFolders.size)
        assertEquals("Hàn Quốc · Tập 2", lib.cardTitle(lib.videos[2]))
        assertEquals("Clip", lib.cardTitle(lib.videos[0]))
    }

    @Test fun continueWatchingNewestFirstAndNextEpisode() {
        val vids = listOf(
            video("Tập 1.mp4", "S", done),
            video("Tập 2.mp4", "S", watching(300.0, now - 2 * day)),
            video("Tập 3.mp4", "S"),
            video("Khác.mp4", "", watching(60.0, now - 3600_000L))
        )
        val lib = Library("", vids)
        assertEquals(listOf("Khác.mp4", "Tập 2.mp4"), lib.continueWatching.map { it.name })
        val s = lib.folders.single()
        assertEquals("Tập 2.mp4", s.next()!!.name)
        assertEquals("3 video · đang xem tập 2", s.meta())
        assertEquals(1, s.watchedCount)
    }

    @Test fun nextIsFirstUnwatchedWhenNothingInProgress() {
        val s = Library("", listOf(video("1.mp4", "S", done), video("2.mp4", "S"), video("3.mp4", "S"))).folders.single()
        assertEquals("2.mp4", s.next()!!.name)
        assertEquals("3 video · 1 đã xem", s.meta())
        val all = Library("", listOf(video("1.mp4", "S", done))).folders.single()
        assertEquals("1 video · đã xem hết", all.meta())
    }

    @Test fun newCountsOnlyRecentUnwatched() {
        val s = Library("", listOf(video("1.mp4", "S", modifiedAt = now - day), video("2.mp4", "S", done, now - day), video("3.mp4", "S", modifiedAt = now - 20 * day))).folders.single()
        assertEquals(1, s.newCount)
    }

    @Test fun recentRowSkipsWatchedAndOld() {
        val lib = Library("", listOf(video("Mới.mp4", modifiedAt = now - day), video("Cũ.mp4", modifiedAt = now - 30 * day), video("Xem rồi.mp4", "", done, now - day)))
        assertEquals(listOf("Mới.mp4"), lib.recent.map { it.name })
    }

    @Test fun emptyLibraryHasNoLooseFolder() {
        assertNull(Library("", emptyList()).loose)
    }

    @Test fun words() {
        assertEquals("Còn 1 phút", Say.left(38.0))
        assertEquals("Còn 24 phút", Say.left(24 * 60.0 + 10))
        assertEquals("Còn 1 giờ 05 phút", Say.left(3900.0))
        assertEquals("1:12:30", Say.clock(4350.0))
        assertEquals("4:05", Say.clock(245.4))
        assertEquals("4K", Say.res(2160))
        assertEquals("1080p", Say.res(1080))
        assertEquals("VI", Say.langBadge(listOf("en", "vi")))
        assertEquals("EN", Say.langBadge(listOf("en")))
        assertEquals("trên iPhone", Say.where("iPhone 15"))
        assertEquals("trên PC", Say.where("PC"))
        assertEquals("hôm nay", Say.ago(now, now))
        assertEquals("hôm qua", Say.ago(now - day, now))
    }
}
