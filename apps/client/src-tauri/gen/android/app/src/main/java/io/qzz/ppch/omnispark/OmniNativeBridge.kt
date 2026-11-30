package io.qzz.ppch.omnispark

import android.content.Intent
import android.util.Log
import app.tauri.plugin.Channel
import app.tauri.plugin.JSObject
import java.lang.ref.WeakReference
import java.util.concurrent.CopyOnWriteArrayList

/**
 * §7.3 process-wide bridge for the process-text session machine. The tauri
 * PluginManager constructs plugin instances once against the FIRST activity,
 * so session acceptance cannot live in the plugin: MainActivity is finished
 * and recreated when the user returns, and every creation intent must be
 * inspected against the CURRENT activity. MainActivity forwards its intents
 * here; the OmniNativePlugin only shuttles commands/responses.
 */
object OmniNativeBridge {
    private const val TAG = "OmniNativeBridge"

    @Volatile
    var handler: Channel? = null

    /** token accepted by the current MainActivity instance, null once finished */
    @Volatile
    private var acceptedToken: String? = null

    /** token for which a process_text push was already sent (idempotency) */
    @Volatile
    private var pushedToken: String? = null

    private var mainRef: WeakReference<MainActivity>? = null
    private val pendingPushes = CopyOnWriteArrayList<ProcessTextSession.Session>()

    /**
     * process_text_sheet iff the active session was accepted by MainActivity
     * and is not completed; otherwise main. Back press completes the session
     * and therefore flips this back to main.
     */
    val launchMode: String
        get() {
            val session = ProcessTextSession.active
            return if (session != null && session.token == acceptedToken && !session.completed) {
                "process_text_sheet"
            } else {
                "main"
            }
        }

    /** true when MainActivity was opened for a session (even one since ended) */
    val wasOpenedForSession: Boolean
        get() = acceptedToken != null

    fun setMain(activity: MainActivity) {
        mainRef = WeakReference(activity)
    }

    fun clearMain(activity: MainActivity) {
        if (mainRef?.get() === activity) {
            mainRef = null
            acceptedToken = null
        }
    }

    @Synchronized
    fun handleIntent(intent: Intent?) {
        val token = intent?.getStringExtra(ProcessTextSession.EXTRA_SESSION) ?: return
        if (!ProcessTextSession.matches(token)) {
            Log.i(TAG, "rejected intent with unknown session token")
            return
        }
        val session = ProcessTextSession.active ?: return
        acceptedToken = token
        if (pushedToken == token) return
        pushedToken = token
        Log.i(TAG, "process-text session accepted (preset ${session.presetId})")
        push(session)
    }

    fun registerHandler(channel: Channel) {
        handler = channel
        for (session in pendingPushes) {
            push(session)
        }
        pendingPushes.clear()
    }

    /**
     * 续聊 promote: the session is completed without a replacement (the
     * source app later gets RESULT_CANCELED, nothing is written back) and the
     * activity is detached from the sheet, so wasOpenedForSession flips false
     * and a stray dismissSheet resolves no_session instead of finishing the
     * main UI. The activity itself stays open.
     */
    @Synchronized
    fun promoteToMain(): String {
        val session = ProcessTextSession.active
        return if (session != null && session.token == acceptedToken && !session.completed) {
            ProcessTextSession.complete(null)
            acceptedToken = null
            notifySessionEnded()
            Log.i(TAG, "process-text session promoted to main")
            "promoted"
        } else {
            "no_session"
        }
    }

    fun notifySessionEnded() {
        val h = handler ?: return
        val msg = JSObject()
        msg.put("type", "session_ended")
        h.send(msg)
    }

    fun finishCurrentMain() {
        val main = mainRef?.get() ?: return
        main.runOnUiThread { main.finish() }
    }

    private fun push(session: ProcessTextSession.Session) {
        val h = handler
        if (h == null) {
            pendingPushes.add(session)
            return
        }
        val payload = JSObject()
        payload.put("text", session.text)
        payload.put("truncated", session.truncated)
        payload.put("readOnly", session.readOnly)
        payload.put("presetId", session.presetId)
        payload.put("sourcePackage", session.sourcePackage)
        val msg = JSObject()
        msg.put("type", "process_text")
        msg.put("sessionId", session.token)
        msg.put("payload", payload)
        h.send(msg)
    }
}
