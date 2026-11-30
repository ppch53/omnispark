package io.qzz.ppch.omnispark

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * §11 Android vault: one AES-256-GCM key in AndroidKeyStore (non-exportable,
 * randomized encryption required), AAD "io.qzz.ppch.omnispark/vault/v1",
 * stores base64(iv || ciphertext) in the private SharedPreferences
 * "omnispark_secure". An invalidated key or undecryptable blob reads as null
 * (fresh vault).
 */
object SecureVault {
    private const val KEY_ALIAS = "omnispark_vault_v1"
    private const val PREFS = "omnispark_secure"
    private const val PREF_KEY = "vault_blob"
    private const val AAD = "io.qzz.ppch.omnispark/vault/v1"
    private const val GCM_TAG_BITS = 128
    private const val IV_BYTES = 12

    private fun key(): SecretKey {
        val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (ks.getEntry(KEY_ALIAS, null) as? KeyStore.SecretKeyEntry)?.let { return it.secretKey }
        val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        gen.init(
            KeyGenParameterSpec.Builder(
                KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setRandomizedEncryptionRequired(true)
                .setKeySize(256)
                .build(),
        )
        return gen.generateKey()
    }

    @Synchronized
    fun read(context: Context): String? {
        return try {
            val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            val b64 = prefs.getString(PREF_KEY, null) ?: return null
            val raw = Base64.decode(b64, Base64.NO_WRAP)
            if (raw.size <= IV_BYTES) return null
            val iv = raw.copyOfRange(0, IV_BYTES)
            val ct = raw.copyOfRange(IV_BYTES, raw.size)
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(GCM_TAG_BITS, iv))
            cipher.updateAAD(AAD.toByteArray(Charsets.UTF_8))
            String(cipher.doFinal(ct), Charsets.UTF_8)
        } catch (_: Exception) {
            // key invalidated or blob undecryptable → fresh vault
            null
        }
    }

    @Synchronized
    fun write(context: Context, blob: String): Boolean {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key())
        cipher.updateAAD(AAD.toByteArray(Charsets.UTF_8))
        val ct = cipher.doFinal(blob.toByteArray(Charsets.UTF_8))
        val combined = cipher.iv + ct
        val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        return prefs
            .edit()
            .putString(PREF_KEY, Base64.encodeToString(combined, Base64.NO_WRAP))
            .commit()
    }
}
