package org.fathom.trial

/** One incoming share, in memory. A share offered before unlock may enter the first
 * open session; after that, replacing or closing the session erases it. */
internal class CalendarShareSlot<T>(private val now: () -> Long) {
    private data class Offer<T>(val id: String, val content: T, val expires: Long)
    private var session: String? = null
    private var offer: Offer<T>? = null

    @Synchronized fun open(token: String) {
        if (session != null && session != token) offer = null
        session = token
    }

    @Synchronized fun close(token: String?) {
        if (session != token) return
        session = null
        offer = null
    }

    @Synchronized fun put(id: String, content: T) {
        offer = Offer(id, content, now() + 300000)
    }

    @Synchronized fun clear() { offer = null }

    @Synchronized fun pending(token: String?): String? {
        if (now() >= (offer?.expires ?: 0)) offer = null
        return if (token != null && token == session) offer?.id else null
    }

    @Synchronized fun take(token: String?, id: String?): T? {
        if (id == null || pending(token) != id) return null
        return offer?.content.also { offer = null }
    }
}
