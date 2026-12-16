package dev.tea.androidhelper.helper

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log

/** In-memory session token pushed by the host (see [TokenReceiver]). Never persisted. */
object TokenStore {
    @Volatile
    var token: String? = null
        private set

    val isSet: Boolean get() = !token.isNullOrBlank()

    fun set(value: String?) {
        token = value?.trim()?.takeIf { it.isNotEmpty() }
    }
}

/**
 * Receives the host's session token (ARTEMIS-style protected push).
 *
 * Guarded in the manifest by `android.permission.WRITE_SECURE_SETTINGS`, which only
 * `adb shell` / system can hold:
 *
 * ```
 * adb shell am broadcast -n dev.tea.androidhelper/.helper.TokenReceiver \
 *     -a dev.tea.androidhelper.SET_TOKEN --es token <hex>
 * ```
 */
class TokenReceiver : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent) {
        if (ACTION_SET_TOKEN != intent.action) return
        val value = intent.getStringExtra(EXTRA_TOKEN)
        val active = HelperAccessibilityService.instance?.onTokenBroadcast(value) ?: run {
            TokenStore.set(value)
            TokenStore.isSet
        }
        Log.i(HelperAccessibilityService.TAG, if (active) "Session token set" else "Session token cleared")
    }

    companion object {
        const val ACTION_SET_TOKEN = "dev.tea.androidhelper.SET_TOKEN"
        const val EXTRA_TOKEN = "token"
    }
}
