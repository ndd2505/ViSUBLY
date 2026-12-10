package xyz.duytheegg.visubly.tv

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** The one PC this TV is paired with (TV decision: one PC per TV; never unpaired by itself). */
class PairStore(ctx: Context) {
    private val prefs = ctx.getSharedPreferences("pair", Context.MODE_PRIVATE)

    val paired: Boolean get() = token != null && ip.isNotEmpty()
    val pcName: String get() = prefs.getString("pcName", "") ?: ""
    val ip: String get() = prefs.getString("ip", "") ?: ""
    val port: Int get() = prefs.getInt("port", 3588)
    /** HTTPS name of the PC, "<id>.lan.visubly.duytheegg.xyz", and its port; empty when the PC has none. */
    val httpsHost: String get() = prefs.getString("httpsHost", "") ?: ""
    val httpsPort: Int get() = prefs.getInt("httpsPort", 3589)
    val version: String get() = prefs.getString("version", "") ?: ""
    val pairedAt: Long get() = prefs.getLong("pairedAt", 0L)
    val lastSeen: Long get() = prefs.getLong("lastSeen", 0L)

    val token: String?
        get() = prefs.getString("token", null)?.let { runCatching { Vault.open(it) }.getOrNull() }

    fun savePairing(pcName: String, ip: String, port: Int, httpsHost: String, httpsPort: Int, version: String, token: String) {
        prefs.edit()
            .putString("pcName", pcName).putString("ip", ip).putInt("port", port)
            .putString("httpsHost", httpsHost).putInt("httpsPort", httpsPort).putString("version", version)
            .putLong("pairedAt", System.currentTimeMillis()).putLong("lastSeen", System.currentTimeMillis())
            .putString("token", Vault.seal(token))
            .apply()
    }

    fun updateAddress(ip: String, port: Int) = prefs.edit().putString("ip", ip).putInt("port", port).apply()
    fun updateHttps(host: String, port: Int) = prefs.edit().putString("httpsHost", host).putInt("httpsPort", port).apply()
    fun updateSeen(version: String, pcName: String) =
        prefs.edit().putLong("lastSeen", System.currentTimeMillis()).putString("version", version).also { if (pcName.isNotEmpty()) it.putString("pcName", pcName) }.apply()

    fun clear() = prefs.edit().clear().apply()

    /** AES-GCM key kept in the Android Keystore: the token never sits in the preferences file as plain text. */
    private object Vault {
        private const val ALIAS = "visubly-device-token"

        private fun key(): SecretKey {
            val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
            (ks.getKey(ALIAS, null) as? SecretKey)?.let { return it }
            val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
            gen.init(KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build())
            return gen.generateKey()
        }

        fun seal(plain: String): String {
            val c = Cipher.getInstance("AES/GCM/NoPadding")
            c.init(Cipher.ENCRYPT_MODE, key())
            val out = c.iv + c.doFinal(plain.toByteArray(Charsets.UTF_8))
            return Base64.encodeToString(out, Base64.NO_WRAP)
        }

        fun open(sealed: String): String {
            val all = Base64.decode(sealed, Base64.NO_WRAP)
            val c = Cipher.getInstance("AES/GCM/NoPadding")
            c.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, all, 0, 12))
            return String(c.doFinal(all, 12, all.size - 12), Charsets.UTF_8)
        }
    }
}

/** Settings kept on the TV (TvSettings board). Positions are on the PC, not here. */
class TvPrefs(ctx: Context) {
    private val p = ctx.getSharedPreferences("tv", Context.MODE_PRIVATE)

    var subSize: String by pref("subSize", "Vừa")            // Nhỏ / Vừa / Lớn / Rất lớn
    var subBack: String by pref("subBack", "Mờ")             // Không / Mờ / Đặc
    var subLang: String by pref("subLang", "Tiếng Việt")      // Tiếng Việt / English / Tắt
    var autoNext: Boolean
        get() = p.getBoolean("autoNext", true)
        set(v) = p.edit().putBoolean("autoNext", v).apply()
    var countdown: String by pref("countdown", "10 giây")    // 5 / 10 / 15 giây
    var seekStep: String by pref("seekStep", "10 giây")      // 10 / 30 giây
    var quality: String by pref("quality", "Tự động")        // Tự động / 1080p / 720p

    private fun pref(key: String, def: String) = object : kotlin.properties.ReadWriteProperty<Any?, String> {
        override fun getValue(thisRef: Any?, property: kotlin.reflect.KProperty<*>): String = p.getString(key, def) ?: def
        override fun setValue(thisRef: Any?, property: kotlin.reflect.KProperty<*>, value: String) = p.edit().putString(key, value).apply()
    }
}
