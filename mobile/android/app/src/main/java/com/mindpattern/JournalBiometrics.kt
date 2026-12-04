package com.mindpattern

import android.app.AlertDialog
import android.content.Context
import android.hardware.biometrics.BiometricManager
import android.hardware.biometrics.BiometricPrompt
import androidx.core.hardware.fingerprint.FingerprintManagerCompat
import android.os.Build
import android.os.CancellationSignal
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import android.util.Base64
import com.facebook.react.ReactPackage
import com.facebook.react.bridge.*
import com.facebook.react.uimanager.ViewManager
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** Each AES operation is authorized by the biometric prompt's CryptoObject. */
@Suppress("DEPRECATION")
class JournalBiometrics(private val context: ReactApplicationContext) :
    ReactContextBaseJavaModule(context), LifecycleEventListener {
    companion object {
        @JvmStatic fun keySpec(name: String): KeyGenParameterSpec {
            val spec = KeyGenParameterSpec.Builder(name, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256).setUserAuthenticationRequired(true)
                .setInvalidatedByBiometricEnrollment(true)
            if (Build.VERSION.SDK_INT >= 30) spec.setUserAuthenticationParameters(0, KeyProperties.AUTH_BIOMETRIC_STRONG)
            else spec.setUserAuthenticationValidityDurationSeconds(-1)
            return spec.build()
        }
    }
    private val prefs = context.getSharedPreferences("journal-biometric-v2", Context.MODE_PRIVATE)
    private var active: CancellationSignal? = null

    init { context.addLifecycleEventListener(this) }
    override fun getName() = "JournalBiometrics"
    override fun onHostResume() {}
    override fun onHostPause() { active?.cancel() }
    override fun onHostDestroy() { active?.cancel() }

    private fun alias(owner: String): String {
        require(owner.matches(Regex("[0-9a-f]{32}")))
        return "com.mindpattern.journal-biometric.v2.$owner"
    }
    private fun store() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    private fun clearOwner(owner: String) {
        val name = alias(owner)
        store().deleteEntry(name)
        check(prefs.edit().remove(name).commit())
    }
    @ReactMethod fun clear(owner: String, result: Promise) {
        try { clearOwner(owner); result.resolve(true) }
        catch (e: Exception) { result.reject("biometry_clear", "Could not clear the biometric credential", e) }
    }
    @ReactMethod fun has(owner: String, result: Promise) {
        try {
            // init decrypt detects enrollment changes without running a prompt.
            result.resolve(decryptCipher(owner) != null)
        } catch (e: KeyPermanentlyInvalidatedException) {
            try { clearOwner(owner) } catch (_: Exception) { }
            result.resolve(false)
        } catch (e: Exception) { result.resolve(false) }
    }
    private fun decryptCipher(owner: String): Pair<Cipher, ByteArray>? {
        val name = alias(owner)
        val stored = prefs.getString(name, null)?.split(":") ?: return null
        require(stored.size == 2)
        val key = store().getKey(name, null) as? SecretKey ?: return null
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, Base64.decode(stored[0], Base64.NO_WRAP)))
        return cipher to Base64.decode(stored[1], Base64.NO_WRAP)
    }

    @ReactMethod fun enable(owner: String, encodedKey: String, result: Promise) {
        var sensitive: ByteArray? = null
        try {
            val keyBytes = Base64.decode(encodedKey, Base64.NO_WRAP)
            sensitive = keyBytes
            require(keyBytes.size == 32)
            val name = alias(owner)
            val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
            generator.init(keySpec(name))
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.ENCRYPT_MODE, generator.generateKey())
            prompt(cipher, result, { authenticated ->
                val wrapped = authenticated.doFinal(keyBytes)
                val slot = Base64.encodeToString(authenticated.iv, Base64.NO_WRAP) + ":" + Base64.encodeToString(wrapped, Base64.NO_WRAP)
                check(prefs.edit().putString(name, slot).commit())
                true
            }, { keyBytes.fill(0) })
        } catch (e: Exception) {
            sensitive?.fill(0)
            result.reject("biometry_enable", "Biometric enrollment is unavailable", e)
        }
    }

    @ReactMethod fun open(owner: String, result: Promise) {
        try {
            val pair = decryptCipher(owner)
            if (pair == null) { result.resolve(null); return }
            prompt(pair.first, result, { approved ->
                val plain = approved.doFinal(pair.second)
                try { require(plain.size == 32); Base64.encodeToString(plain, Base64.NO_WRAP) }
                finally { plain.fill(0) }
            })
        } catch (e: Exception) { result.reject("biometry_open", "Use the account password to unlock", e) }
    }
    private fun prompt(cipher: Cipher, result: Promise, complete: (Cipher) -> Any, cleanup: () -> Unit = {}) {
        val activity = context.currentActivity
        if (activity == null) { cleanup(); result.reject("biometry_unavailable", "No foreground activity"); return }
        activity.runOnUiThread {
            if (active != null) { cleanup(); result.reject("biometry_busy", "Biometric authentication is busy"); return@runOnUiThread }
            val signal = CancellationSignal()
            active = signal
            var dialog: AlertDialog? = null
            fun finish(approved: Cipher?) {
                if (active !== signal) return
                active = null
                dialog?.dismiss()
                try {
                    if (approved == null) result.reject("biometry_cancelled", "Biometric authentication was not completed")
                    else result.resolve(complete(approved))
                } catch (e: Exception) { result.reject("biometry_failed", "Biometric authentication failed", e) }
                finally { cleanup() }
            }
            try {
                val title = activity.getString(R.string.journal_biometric_prompt)
                val cancel = activity.getString(android.R.string.cancel)
                if (Build.VERSION.SDK_INT >= 28) {
                    val builder = BiometricPrompt.Builder(activity).setTitle(title)
                        .setNegativeButton(cancel, activity.mainExecutor) { _, _ -> signal.cancel(); finish(null) }
                    if (Build.VERSION.SDK_INT >= 30) builder.setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_STRONG)
                    builder.build().authenticate(BiometricPrompt.CryptoObject(cipher), signal, activity.mainExecutor,
                        object : BiometricPrompt.AuthenticationCallback() {
                            override fun onAuthenticationSucceeded(value: BiometricPrompt.AuthenticationResult) { finish(value.cryptoObject?.cipher) }
                            override fun onAuthenticationError(code: Int, message: CharSequence) { finish(null) }
                        })
                } else {
                    val manager = FingerprintManagerCompat.from(activity)
                    dialog = AlertDialog.Builder(activity).setTitle(title)
                        .setNegativeButton(cancel) { _, _ -> signal.cancel(); finish(null) }
                        .setOnCancelListener { signal.cancel(); finish(null) }.show()
                    manager.authenticate(FingerprintManagerCompat.CryptoObject(cipher), 0, signal,
                        object : FingerprintManagerCompat.AuthenticationCallback() {
                            override fun onAuthenticationSucceeded(value: FingerprintManagerCompat.AuthenticationResult) { finish(value.cryptoObject?.cipher) }
                            override fun onAuthenticationError(code: Int, message: CharSequence) { finish(null) }
                        }, null)
                }
            } catch (e: Exception) { finish(null) }
        }
    }
}

class JournalBiometricsPackage : ReactPackage {
    override fun createNativeModules(context: ReactApplicationContext): List<NativeModule> = listOf(JournalBiometrics(context))
    override fun createViewManagers(context: ReactApplicationContext): List<ViewManager<*, *>> = emptyList()
}
