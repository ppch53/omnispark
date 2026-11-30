package io.qzz.ppch.omnispark

import android.app.Activity
import android.os.Build
import android.util.Log
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

@InvokeArg
class RegisterHandlerArgs {
    lateinit var handler: app.tauri.plugin.Channel
}

@InvokeArg
class DismissSheetArgs {
    var replacementText: String? = null
}

@InvokeArg
class VaultWriteArgs {
    var blob: String? = null
}

/**
 * §7.3 app-local tauri android plugin — a thin command shuttle. All session
 * state lives in OmniNativeBridge because this plugin instance is bound to
 * the first activity while MainActivity is recreated across the session flow.
 */
@TauriPlugin
class OmniNativePlugin(private val activity: Activity) : Plugin(activity) {
    companion object {
        private const val TAG = "OmniNativePlugin"
    }

    @Command
    fun registerHandler(invoke: Invoke) {
        val args = invoke.parseArgs(RegisterHandlerArgs::class.java)
        OmniNativeBridge.registerHandler(args.handler)
        Log.i(TAG, "rust push handler registered")
        invoke.resolve()
    }

    @Command
    fun getLaunchMode(invoke: Invoke) {
        val ret = JSObject()
        ret.put("mode", OmniNativeBridge.launchMode)
        invoke.resolve(ret)
    }

    @Command
    fun dismissSheet(invoke: Invoke) {
        val args = invoke.parseArgs(DismissSheetArgs::class.java)
        val session = ProcessTextSession.active
        val status: String
        when {
            session != null && session.readOnly && args.replacementText != null -> {
                // frontend shows an error; the user can still close — no
                // completion, no finish
                status = "read_only"
            }
            session != null -> {
                ProcessTextSession.complete(args.replacementText)
                status = "ok"
                resolveThenFinish(invoke, status)
                return
            }
            OmniNativeBridge.wasOpenedForSession -> {
                // sheet activity still open for a session that has since ended
                status = "ok"
                resolveThenFinish(invoke, status)
                return
            }
            else -> {
                status = "no_session"
            }
        }
        val ret = JSObject()
        ret.put("status", status)
        invoke.resolve(ret)
    }

    private fun resolveThenFinish(invoke: Invoke, status: String) {
        val ret = JSObject()
        ret.put("status", status)
        invoke.resolve(ret)
        OmniNativeBridge.notifySessionEnded()
        OmniNativeBridge.finishCurrentMain()
    }

    @Command
    fun promoteToMain(invoke: Invoke) {
        val ret = JSObject()
        ret.put("status", OmniNativeBridge.promoteToMain())
        invoke.resolve(ret)
    }

    @Command
    fun vaultRead(invoke: Invoke) {
        try {
            val ret = JSObject()
            ret.put("blob", SecureVault.read(activity.applicationContext))
            invoke.resolve(ret)
        } catch (_: Exception) {
            invoke.reject("vault read failed")
        }
    }

    @Command
    fun vaultWrite(invoke: Invoke) {
        try {
            val args = invoke.parseArgs(VaultWriteArgs::class.java)
            if (SecureVault.write(activity.applicationContext, args.blob ?: "")) {
                invoke.resolve()
            } else {
                invoke.reject("vault write failed")
            }
        } catch (_: Exception) {
            invoke.reject("vault write failed")
        }
    }

    @Command
    fun osVersion(invoke: Invoke) {
        val ret = JSObject()
        ret.put("version", "${Build.VERSION.RELEASE} (api ${Build.VERSION.SDK_INT})")
        invoke.resolve(ret)
    }
}
