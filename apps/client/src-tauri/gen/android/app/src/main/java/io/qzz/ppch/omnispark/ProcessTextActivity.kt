package io.qzz.ppch.omnispark

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.util.Log

/**
 * §7.3 process-text entry point. Invisible translucent activity launched
 * for-result by the source app X (in X's task, so the result path is real).
 * Reads EXTRA_PROCESS_TEXT, truncates to 20 000 UTF-16 units without
 * splitting a surrogate pair, creates the in-process session and forwards
 * the token to MainActivity. P stays alive underneath; on its SECOND
 * onResume the result is delivered.
 */
class ProcessTextActivity : Activity() {
    companion object {
        private const val TAG = "ProcessTextActivity"
        private const val MAX_UNITS = 20_000
        private const val STATE_FIRST_RESUME = "firstResumeDone"
        private const val STATE_TOKEN = "sessionToken"
    }

    private var firstResumeDone = false
    private var token: String? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // no content view — invisible
        if (savedInstanceState != null) {
            firstResumeDone = savedInstanceState.getBoolean(STATE_FIRST_RESUME, false)
            token = savedInstanceState.getString(STATE_TOKEN)
        }
        if (token == null) {
            val text = intent.getCharSequenceExtra(Intent.EXTRA_PROCESS_TEXT)?.toString() ?: ""
            if (text.isBlank()) {
                setResult(RESULT_CANCELED)
                finish()
                return
            }
            val readOnly = intent.getBooleanExtra(Intent.EXTRA_PROCESS_TEXT_READONLY, false)
            val presetId = when (intent.component?.className) {
                "$packageName.ProcessTextTranslateAlias" -> "translate"
                "$packageName.ProcessTextExplainAlias" -> "explain"
                else -> "translate"
            }
            val (truncatedText, truncated) = truncateUtf16(text, MAX_UNITS)
            val session = ProcessTextSession.start(
                truncatedText, truncated, readOnly, presetId, callingPackage,
            )
            token = session.token
            Log.i(TAG, "process-text session created (preset $presetId, readOnly $readOnly)")
            val main = Intent(this, MainActivity::class.java).apply {
                putExtra(ProcessTextSession.EXTRA_SESSION, session.token)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            startActivity(main)
        }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putBoolean(STATE_FIRST_RESUME, firstResumeDone)
        outState.putString(STATE_TOKEN, token)
    }

    override fun onResume() {
        super.onResume()
        if (!firstResumeDone) {
            firstResumeDone = true
            return
        }
        // second resume: the user came back from MainActivity
        val session = ProcessTextSession.active
        if (session != null && session.token == token) {
            val replacement = session.replacement
            if (session.completed && replacement != null && !session.readOnly) {
                setResult(
                    RESULT_OK,
                    Intent().putExtra(Intent.EXTRA_PROCESS_TEXT, replacement),
                )
            } else {
                setResult(RESULT_CANCELED)
            }
        } else {
            setResult(RESULT_CANCELED)
        }
        ProcessTextSession.end()
        finish()
    }

    private fun truncateUtf16(text: String, maxUnits: Int): Pair<String, Boolean> {
        if (text.length <= maxUnits) return text to false
        var end = maxUnits
        // do not split a surrogate pair
        if (end < text.length && Character.isHighSurrogate(text[end - 1])) {
            end -= 1
        }
        return text.substring(0, end) to true
    }
}
