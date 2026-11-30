package io.qzz.ppch.omnispark

import java.util.UUID

/**
 * In-process process-text session holder (§7.3). Exactly one session is
 * active at a time; starting a new one cancels the old. The token is the
 * anti-spoofing secret: ProcessTextActivity passes it to MainActivity as an
 * intent extra and MainActivity only accepts it when it matches the active
 * in-process session.
 */
object ProcessTextSession {
    const val EXTRA_SESSION = "io.qzz.ppch.omnispark.extra.PT_SESSION"

    class Session(
        val token: String,
        val text: String,
        val truncated: Boolean,
        val readOnly: Boolean,
        val presetId: String,
        val sourcePackage: String?,
    ) {
        @Volatile
        var replacement: String? = null

        @Volatile
        var completed: Boolean = false
    }

    @Volatile
    var active: Session? = null
        private set

    @Synchronized
    fun start(
        text: String,
        truncated: Boolean,
        readOnly: Boolean,
        presetId: String,
        sourcePackage: String?,
    ): Session {
        val s = Session(UUID.randomUUID().toString(), text, truncated, readOnly, presetId, sourcePackage)
        active = s
        return s
    }

    @Synchronized
    fun matches(token: String?): Boolean = token != null && active?.token == token

    @Synchronized
    fun complete(replacement: String?) {
        active?.let {
            it.replacement = replacement
            it.completed = true
        }
    }

    @Synchronized
    fun end() {
        active = null
    }
}
