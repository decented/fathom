package org.fathom.trial

import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.File
import java.io.FileOutputStream
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.MessageDigest

/*
 * Reminders while the app is closed (spec 14 §4; docs/m5-android-reminders.md). This file is plain Kotlin with no Android classes, so the JVM unit tests run it.
 *
 * Privacy (the default under M5 question 3): an item holds ONLY an opaque id, a time, a channel, the generic words and a fixed screen. The web layer never sends a title, a name or an
 * entry id, and `ReminderRules.checked` refuses a path that is not the channel's fixed one, so a content-bearing link cannot be stored even by mistake.
 */

internal class ReminderFailure(val code: String) : Exception("Reminder operation could not complete")

internal data class StoredReminder(val id: String, val at: Long, val channel: String, val title: String, val body: String, val path: String)
internal data class ProfileReminders(val items: List<StoredReminder>, val delivered: Map<String, Long>) {
    companion object { val EMPTY = ProfileReminders(emptyList(), emptyMap()) }
}

internal object ReminderRules {
    /**
     * The screen a start of the app asks for, or null. Only a reminder's own notification names one, and it starts the app with ACTION_MAIN. A `fathom://` link is ACTION_VIEW, and a web page's `intent:` address can put any extras on it, so it is never read (14 §4; docs/m5-nip55.md).
     */
    fun openPathOf(action: String?, extra: String?): String? = if (action == "android.intent.action.MAIN") extra else null
    /**
     * Whether the system has an "Alarms & reminders" page where the person can allow exact alarms for the app. Only on Android 12 and 12L (API 31 and 32): before 31 exact alarms need no permission, and
     * from 33 Fathom holds USE_EXACT_ALARM, which is granted at install and has no switch (SCHEDULE_EXACT_ALARM is declared for 32 and below only).
     */
    fun exactAlarmSettingApplies(sdk: Int): Boolean = sdk == 31 || sdk == 32
    /**
     * How many alarms the app arms at once, across ALL profiles together. Android allows an app 500 pending alarms in total (one limit for the uid, not one for each profile), and `AlarmManager.set`
     * throws once that is reached, even when it only sets an alarm that is already pending. 450 keeps clear of it with room for a few leftovers. The soonest 450 by time are armed; the rest stay in
     * the stored lists and are armed as earlier ones show, are replaced or are cleared.
     */
    const val APP_BUDGET = 450
    /**
     * After a restart, an app update or a clock or zone change, a stored reminder up to an hour late is registered again and fires once; an older one is dropped without a word. An app start uses
     * [FIRE_LATE_LIMIT_MS] instead, and so does a hand-over for the stored reminders it keeps (see [ReminderScheduler.replaceAll]), so a hand-over cannot cancel what an app start just kept.
     */
    const val LATE_GRACE_MS = 3_600_000L
    /**
     * An alarm that fires shows what it finds unless the reminder is more than this late: a reminder a day late is of no use, and a clock jump forward drops each reminder it leaves more than this late (one it leaves less late still shows when its alarm arrives first).
     * Accepted gap: a jump of 1 to 24 hours can post a burst (the alarms arrive first) or drop everything (the time-change broadcast arrives first and applies the one-hour grace), whichever arrives first.
     * Also used by the app start's registration and by a hand-over's kept items, so what `fire` would show neither drops. Accepted: an app start after a force-stop arms and shows every stored reminder up to this late, one notification each. One that comes before the boot registration arms them too; what fires first shows, and the registration drops the rest over an hour late.
     */
    const val FIRE_LATE_LIMIT_MS = 86_400_000L
    /** How long a shown reminder's id is remembered, so a hand-over that repeats it does not show it again. */
    const val DELIVERED_KEEP_MS = 86_400_000L
    const val MAX_INCOMING = 5_000
    val PATHS: Map<String, String> = mapOf("calendar" to "/calendar", "deadlines" to "/calendar", "log" to "/log")
    private val PROFILE = Regex("[A-Za-z0-9_-]{1,64}")
    private val ID = Regex("[0-9a-f]{64}")

    fun validProfile(value: String?): Boolean = value != null && PROFILE.matches(value)
    fun validId(value: String?): Boolean = value != null && ID.matches(value)
    fun validPath(value: String?): Boolean = value != null && PATHS.containsValue(value)

    /**
     * What a notification listener sees of a posted reminder: a tag that is a hash of the random profile id (so it can be cancelled per profile, and means nothing to anyone without the profile id)
     * and a number taken from the id. The reminder id itself is never the tag or the number in full.
     */
    fun notificationTag(profile: String): String = "fathom-" + MessageDigest.getInstance("SHA-256").digest(profile.toByteArray(Charsets.UTF_8)).take(8).joinToString("") { "%02x".format(it) }
    fun notificationNumber(id: String): Int = id.substring(0, 7).toInt(16)

    private fun words(value: String?): String {
        if (value == null || value.isBlank() || value.length > 200 || value.any { it.code < 32 }) throw ReminderFailure("InvalidInput")
        return value
    }
    /** One incoming item, or InvalidInput. */
    fun checked(id: String?, at: Double?, channel: String?, title: String?, body: String?, path: String?): StoredReminder {
        if (!validId(id) || at == null || !at.isFinite() || at % 1.0 != 0.0 || at < 0 || at > 9_007_199_254_740_991.0) throw ReminderFailure("InvalidInput")
        val fixed = PATHS[channel] ?: throw ReminderFailure("InvalidInput")
        if (path != fixed) throw ReminderFailure("InvalidInput")
        return StoredReminder(id!!, at.toLong(), channel!!, words(title), words(body), fixed)
    }
}

/** The items worth keeping from a list: no duplicates, none already shown, none more than [grace] past (an hour unless asked otherwise). Sorted by time. */
internal class Selection(val live: List<StoredReminder>, val late: Int)

internal fun select(items: List<StoredReminder>, now: Long, delivered: Map<String, Long>, grace: Long = ReminderRules.LATE_GRACE_MS): Selection {
    val seen = HashSet<String>()
    var late = 0
    val live = ArrayList<StoredReminder>()
    for (item in items.sortedWith(compareBy({ it.at }, { it.id }))) {
        if (!seen.add(item.id) || delivered.containsKey(item.id)) continue
        if (item.at < now - grace) { late++; continue }
        live.add(item)
    }
    return Selection(live, late)
}

internal class Armed(val profile: String, val item: StoredReminder) { val key: String get() = "$profile/${item.id}" }

/** The alarms that should be pending, from every profile's stored list: the soonest [ReminderRules.APP_BUDGET] by time (then profile, then id), none already shown. A pure function of the stored state. */
internal fun armed(states: Map<String, ProfileReminders>): Map<String, Armed> {
    val all = ArrayList<Armed>()
    for ((profile, state) in states) for (item in state.items) if (!state.delivered.containsKey(item.id)) all.add(Armed(profile, item))
    all.sortWith(compareBy({ it.item.at }, { it.profile }, { it.item.id }))
    val out = LinkedHashMap<String, Armed>()
    for (a in all.take(ReminderRules.APP_BUDGET)) out[a.key] = a
    return out
}

/** One file for each profile in app-private storage (never backed up: the manifest turns backup and device transfer off). A file that cannot be read counts as empty. */
internal class ReminderStore(private val dir: File) {
    private fun file(profile: String): File {
        if (!ReminderRules.validProfile(profile)) throw ReminderFailure("InvalidInput")
        return File(dir, "$profile.rem")
    }
    fun profiles(): List<String> = (dir.listFiles() ?: emptyArray()).map { it.name }.filter { it.endsWith(".rem") }.map { it.removeSuffix(".rem") }.filter { ReminderRules.validProfile(it) }.sorted()
    /** Every profile with anything on disk, a half-written `.tmp` included (the start-up sweep drops those too). */
    fun known(): List<String> = (dir.listFiles() ?: emptyArray()).map { it.name }.filter { it.endsWith(".rem") || it.endsWith(".tmp") }.map { it.substringBeforeLast('.') }.filter { ReminderRules.validProfile(it) }.distinct().sorted()
    fun read(profile: String): ProfileReminders {
        val f = file(profile)
        if (!f.isFile) return ProfileReminders.EMPTY
        return try { decode(f.readBytes()) } catch (_: Exception) { ProfileReminders.EMPTY }
    }
    fun write(profile: String, state: ProfileReminders) {
        val f = file(profile)
        dir.mkdirs()
        val temp = File(dir, "$profile.tmp")
        FileOutputStream(temp).use { it.write(encode(state)); it.flush(); it.fd.sync() }
        Files.move(temp.toPath(), f.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
    }
    /** Removes the list and any half-written `.tmp` a crash left (it holds times too). */
    fun delete(profile: String) { file(profile).delete(); File(dir, "$profile.tmp").delete() }

    companion object {
        private const val MAGIC = 0x46525031
        fun encode(state: ProfileReminders): ByteArray {
            val out = ByteArrayOutputStream()
            DataOutputStream(out).use { d ->
                d.writeInt(MAGIC); d.writeInt(state.items.size)
                for (i in state.items) { d.writeUTF(i.id); d.writeLong(i.at); d.writeUTF(i.channel); d.writeUTF(i.title); d.writeUTF(i.body); d.writeUTF(i.path) }
                d.writeInt(state.delivered.size)
                for ((id, at) in state.delivered) { d.writeUTF(id); d.writeLong(at) }
            }
            return out.toByteArray()
        }
        fun decode(bytes: ByteArray): ProfileReminders {
            DataInputStream(ByteArrayInputStream(bytes)).use { d ->
                if (d.readInt() != MAGIC) throw ReminderFailure("Corrupt")
                val count = d.readInt()
                if (count !in 0..ReminderRules.MAX_INCOMING) throw ReminderFailure("Corrupt")
                val items = ArrayList<StoredReminder>(count)
                repeat(count) {
                    val id = d.readUTF(); val at = d.readLong(); val channel = d.readUTF(); val title = d.readUTF(); val body = d.readUTF(); val path = d.readUTF()
                    items.add(ReminderRules.checked(id, at.toDouble(), channel, title, body, path).copy(at = at))
                }
                val deliveredCount = d.readInt()
                if (deliveredCount !in 0..100_000) throw ReminderFailure("Corrupt")
                val delivered = LinkedHashMap<String, Long>()
                repeat(deliveredCount) { delivered[d.readUTF()] = d.readLong() }
                return ProfileReminders(items, delivered)
            }
        }
    }
}

/** The system alarm, behind a seam so the logic runs on the JVM. A pending alarm is found again by (profile, id) alone, which is what lets a replace cancel after the process died. */
internal interface AlarmPort {
    /** May throw IllegalStateException when Android's own limit on pending alarms is reached. */
    fun set(profile: String, item: StoredReminder, triggerAt: Long)
    fun cancel(profile: String, id: String)
    /** Removes this profile's reminders from the notification shade. */
    fun dismissAll(profile: String)
}

internal class ReplaceResult(val scheduled: Int, val waiting: Int)

internal class ReminderScheduler(private val store: ReminderStore, private val alarms: AlarmPort, private val now: () -> Long) {
    private fun pruned(delivered: Map<String, Long>, at: Long): Map<String, Long> = delivered.filter { it.value >= at - ReminderRules.DELIVERED_KEEP_MS }
    private fun readAll(): Map<String, ProfileReminders> { val out = LinkedHashMap<String, ProfileReminders>(); for (p in store.profiles()) out[p] = store.read(p); return out }
    private fun trigger(item: StoredReminder, at: Long) = maxOf(item.at, at + 1_000)
    private fun cancelQuietly(profile: String, id: String) { try { alarms.cancel(profile, id) } catch (_: Exception) { /* one alarm that cannot be cancelled must not stop the rest */ } }
    /** True when the alarm is set. Android's limit (IllegalStateException) or a refusal leaves the item stored without an alarm; a replace of the same profile, or the next start of the app, tries again. */
    private fun setQuietly(a: Armed, at: Long): Boolean = try { alarms.set(a.profile, a.item, trigger(a.item, at)); true } catch (_: Exception) { false }

    /**
     * Moves the system's alarms from what [before] says is pending to [after]. Whatever leaves is cancelled first, then what arrives is set, so the count never passes the larger of the two and, because
     * both are within the budget, never reaches Android's limit. Items of [refresh] are set again even if already pending (a repeat is harmless under the budget). Returns the keys that could not be set.
     */
    private fun move(before: Map<String, Armed>, after: Map<String, Armed>, at: Long, refresh: String?): Set<String> {
        for ((key, a) in before) if (key !in after) cancelQuietly(a.profile, a.item.id)
        val failed = HashSet<String>()
        for ((key, a) in after) if (key !in before || a.profile == refresh) { if (!setQuietly(a, at)) failed.add(key) }
        return failed
    }

    /**
     * Replaces everything this profile has stored with [incoming], except that a stored reminder that is already due, no more than [ReminderRules.FIRE_LATE_LIMIT_MS] past (what `fire` would show, and what an app start keeps), not shown and not in [incoming] is kept (and its
     * alarm is set for one second from now). The page's plan drops an item 60 seconds after its time, and on the inexact path the alarm can arrive up to an hour late, so a hand-over in between would
     * otherwise cancel a reminder that was never shown. `fire` marks a shown one as delivered, which stops repeats; `clear` still removes everything.
     * Consequence, accepted: this side cannot tell an item that aged out of the page's window from one the person deleted or completed, so a just-deleted item that is already due and has not shown may still show once (a moved event shows its old reminder, and a clock jump forward and back can show one early and not again).
     * The list never passes MAX_INCOMING (a larger file reads back as empty): the page's own items take priority, and of the kept due items the oldest go first.
     * The new list is stored before any alarm changes, so a crash in between leaves a list that boot can register; an alarm left over from the old list finds no item and does nothing.
     */
    @Synchronized fun replaceAll(profile: String, incoming: List<StoredReminder>): ReplaceResult {
        if (!ReminderRules.validProfile(profile) || incoming.size > ReminderRules.MAX_INCOMING) throw ReminderFailure("InvalidInput")
        val at = now()
        val states = readAll()
        val delivered = pruned((states[profile] ?: ProfileReminders.EMPTY).delivered, at)
        val incomingIds = incoming.map { it.id }.toHashSet()
        val dueAndStored = (states[profile] ?: ProfileReminders.EMPTY).items.filter { it.at <= at && it.id !in incomingIds }
        val kept = select(dueAndStored, at, delivered, ReminderRules.FIRE_LATE_LIMIT_MS).live
        val fresh = select(incoming, at, delivered).live
        // What the page just handed over takes priority; the file holds at most MAX_INCOMING, so of the kept due items the oldest go first (the newest due are the likeliest still to be wanted).
        val room = ReminderRules.MAX_INCOMING - fresh.size
        val keptInRoom = if (kept.size <= room) kept else kept.sortedWith(compareBy({ -it.at }, { it.id })).take(room)
        val live = (fresh + keptInRoom).sortedWith(compareBy({ it.at }, { it.id }))
        val next = ProfileReminders(live, delivered)
        val before = armed(states)
        store.write(profile, next)
        val after = armed(states + (profile to next))
        val failed = move(before, after, at, profile)
        val mine = after.values.count { it.profile == profile } - failed.count { it.startsWith("$profile/") }
        return ReplaceResult(mine, live.size - mine)
    }

    /** Cancels everything the profile has stored, forgets the profile (its list and any half-written file), removes its notifications, and arms what its freed places allow for the others. */
    @Synchronized fun clear(profile: String) {
        if (!ReminderRules.validProfile(profile)) throw ReminderFailure("InvalidInput")
        val at = now()
        val states = readAll()
        val before = armed(states)
        for (item in (states[profile] ?: ProfileReminders.EMPTY).items) cancelQuietly(profile, item.id)
        try { alarms.dismissAll(profile) } catch (_: Exception) { /* the shade is not worth stopping for */ }
        store.delete(profile)
        move(before, armed(states - profile), at, null)
    }

    /** The start-up sweep: drops every profile with anything on disk that is not in [live]. A missing or malformed list drops nothing. */
    @Synchronized fun keepOnly(live: List<String>?) {
        if (live == null || live.size > 10_000 || live.any { !ReminderRules.validProfile(it) }) throw ReminderFailure("InvalidInput")
        val keep = live.toHashSet()
        for (profile in store.known()) if (profile !in keep) try { clear(profile) } catch (_: Exception) { /* the next start tries again */ }
    }

    /**
     * After a restart, an app update or a clock or zone change (and, through [reregisterAtStart], at every start of the app; the plugin's `load` needs no unlock because it touches only this native data):
     * every profile's alarms again. A reminder up to the grace late (an hour here, a day at an app start) fires once; an older one is dropped. Setting an alarm that is already pending replaces it (one pending intent for each profile and id), so doing this at every
     * start cannot make a reminder fire twice, and what is not within the budget is cancelled before anything is set, so it cannot pass the budget. Each profile is handled on its own,
     * so one that cannot be read, written or armed does not stop the others.
     */
    @Synchronized fun reregister() = reregister(ReminderRules.LATE_GRACE_MS)

    /** The registration at an app start: the day `fire` allows rather than the hour, so a reminder an alarm was late with is not dropped just because the app was opened. */
    @Synchronized fun reregisterAtStart() = reregister(ReminderRules.FIRE_LATE_LIMIT_MS)

    private fun reregister(grace: Long) {
        val at = now()
        val old = readAll()
        val fresh = LinkedHashMap<String, ProfileReminders>()
        for ((profile, state) in old) {
            try {
                val live = select(state.items, at, state.delivered, grace).live
                val next = ProfileReminders(live, pruned(state.delivered, at))
                if (next.items.size != state.items.size || next.delivered.size != state.delivered.size) store.write(profile, next)
                fresh[profile] = next
            } catch (_: Exception) { fresh[profile] = state }
        }
        val after = armed(fresh)
        // Everything stored that is not to be armed is cancelled first, armed before or not: after a time change alarms may still be pending, and an older build may have left more than the budget.
        for ((profile, state) in old) for (item in state.items) if ("$profile/${item.id}" !in after) cancelQuietly(profile, item.id)
        for (profile in fresh.keys) try { for (a in after.values) if (a.profile == profile) setQuietly(a, at) } catch (_: Exception) { /* the next profile still gets its alarms */ }
    }

    /**
     * An alarm went off. Returns the reminder to show, once: null for one that was replaced or already shown, and for one more than [ReminderRules.FIRE_LATE_LIMIT_MS] late, which is dropped
     * (the inexact window ends an hour after the time and Doze or battery saver can add to it, so a day late is, in practice, a clock jump forward). A place freed by this one goes to the next in line.
     */
    @Synchronized fun fire(profile: String, id: String): StoredReminder? {
        if (!ReminderRules.validProfile(profile) || !ReminderRules.validId(id)) return null
        val at = now()
        val states = readAll()
        val state = states[profile] ?: return null
        val item = state.items.firstOrNull { it.id == id } ?: return null
        if (state.delivered.containsKey(id)) return null
        val tooLate = item.at < at - ReminderRules.FIRE_LATE_LIMIT_MS
        val next = ProfileReminders(state.items.filter { it.id != id }, if (tooLate) pruned(state.delivered, at) else pruned(state.delivered, at) + (id to item.at))
        val before = armed(states)
        store.write(profile, next)
        move(before, armed(states + (profile to next)), at, null)
        return if (tooLate) null else item
    }
}

/** A tapped notification's screen, held until the web layer asks for it after unlock. It expires, so an old tap never opens a screen later. */
internal class OpenRequest(private val now: () -> Long) {
    private var path: String? = null
    private var at = 0L
    @Synchronized fun offer(value: String?) { if (ReminderRules.validPath(value)) { path = value; at = now() } }
    @Synchronized fun take(): String? {
        val value = path; path = null
        return if (value != null && now() - at <= EXPIRY_MS) value else null
    }
    companion object { const val EXPIRY_MS = 600_000L }
}
