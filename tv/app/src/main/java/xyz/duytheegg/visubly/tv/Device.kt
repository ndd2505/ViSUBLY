package xyz.duytheegg.visubly.tv

import android.content.Context
import android.media.MediaCodecList
import android.os.Build

/** What this TV can do by itself: the player plays a file straight from the PC only when the TV decodes it. */
object Device {
    /** Mime types (video/avc, video/hevc, …) with a hardware decoder on this TV. */
    val hardwareVideo: Set<String> by lazy {
        runCatching {
            MediaCodecList(MediaCodecList.REGULAR_CODECS).codecInfos
                .filter { !it.isEncoder && it.isHardwareAccelerated }
                .flatMap { info -> info.supportedTypes.filter { it.startsWith("video/") } }
                .toSet()
        }.getOrDefault(emptySet())
    }

    /** Audio decoders (audio/ac3, audio/eac3, audio/vnd.dts, …), any kind. */
    val audio: Set<String> by lazy {
        runCatching {
            MediaCodecList(MediaCodecList.REGULAR_CODECS).codecInfos
                .filter { !it.isEncoder }
                .flatMap { it.supportedTypes.filter { t -> t.startsWith("audio/") } }
                .toSet()
        }.getOrDefault(emptySet())
    }

    fun decodes(codec: String): Boolean = when (codec.lowercase()) {
        "h264" -> "video/avc" in hardwareVideo
        "hevc" -> "video/hevc" in hardwareVideo
        "av1" -> "video/av01" in hardwareVideo
        "vp9" -> "video/x-vnd.on2.vp9" in hardwareVideo
        "mpeg2video" -> "video/mpeg2" in hardwareVideo
        else -> false
    }

    /** "H.264, HEVC, VP9, AV1" for Settings › Giới thiệu. */
    fun videoList(): String = hardwareVideo.mapNotNull {
        when (it) {
            "video/avc" -> "H.264"; "video/hevc" -> "HEVC"; "video/av01" -> "AV1"; "video/x-vnd.on2.vp9" -> "VP9"
            "video/dolby-vision" -> "Dolby Vision"; "video/mpeg2" -> "MPEG-2"; else -> null
        }
    }.distinct().sorted().joinToString(", ")

    fun version(ctx: Context): String = runCatching { ctx.packageManager.getPackageInfo(ctx.packageName, 0).versionName }.getOrNull() ?: "?"

    val bits: String get() = if (Build.SUPPORTED_64_BIT_ABIS.isEmpty()) "32-bit" else "64-bit"
}
