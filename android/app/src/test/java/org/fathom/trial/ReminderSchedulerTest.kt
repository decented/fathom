package org.fathom.trial

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

class ReminderSchedulerTest {
    @get:Rule val folder = TemporaryFolder()

    /** Models Android's AlarmManagerService: `setImpl` throws IllegalStateException once the app already has 500 pending, before the old copy of the same PendingIntent is removed (so re-setting a pending alarm throws too). */
    private class FakeAlarms(var limit: Int = 500) : AlarmPort {
        val pending = LinkedHashMap<Pair<String, String>, Long>()
        val sets = ArrayList<Triple<String, String, Long>>()
        val dismissed = ArrayList<String>()
        var peak = 0
        var failFor: String? = null
        override fun set(profile: String, item: StoredReminder, triggerAt: Long) {
            if (profile == failFor) throw RuntimeException("this profile's alarms cannot be set")
            if (pending.size >= limit) throw IllegalStateException("Maximum limit of concurrent alarms $limit reached.")
            pending[profile to item.id] = triggerAt; sets.add(Triple(profile, item.id, triggerAt)); peak = maxOf(peak, pending.size)
        }
        override fun cancel(profile: String, id: String) { pending.remove(profile to id) }
        override fun dismissAll(profile: String) { dismissed.add(profile) }
    }
    private var now = 1_800_000_000_000L
    private lateinit var alarms: FakeAlarms
    private lateinit var store: ReminderStore
    private lateinit var scheduler: ReminderScheduler
    private fun start() {
        alarms = FakeAlarms(); store = ReminderStore(File(folder.root, "r")); scheduler = ReminderScheduler(store, alarms) { now }
    }
    private fun id(n: Int) = n.toString(16).padStart(64, '0')
    private fun item(n: Int, at: Long, channel: String = "calendar") = StoredReminder(id(n), at, channel, "Fathom: you have a reminder", "Open Fathom to see what it is.", ReminderRules.PATHS[channel]!!)
    private val minute = 60_000L
    private val hour = 3_600_000L

    @Test fun storesAndSchedulesAnItemAtItsTime() {
        start()
        val result = scheduler.replaceAll("profile-a", listOf(item(1, now + hour)))
        assertEquals(1, result.scheduled); assertEquals(0, result.waiting)
        assertEquals(now + hour, alarms.pending["profile-a" to id(1)])
        assertEquals(listOf(item(1, now + hour)), store.read("profile-a").items)
    }

    @Test fun replaceCancelsWhatItReplacesIncludingAfterAProcessDeath() {
        start()
        scheduler.replaceAll("profile-a", listOf(item(1, now + hour), item(2, now + 2 * hour)))
        // The process dies: a new scheduler over the same files knows only what the store says.
        scheduler = ReminderScheduler(store, alarms) { now }
        scheduler.replaceAll("profile-a", listOf(item(2, now + 2 * hour), item(3, now + 3 * hour)))
        assertEquals(setOf("profile-a" to id(2), "profile-a" to id(3)), alarms.pending.keys)
        scheduler.replaceAll("profile-a", emptyList())
        assertTrue(alarms.pending.isEmpty()); assertTrue(store.read("profile-a").items.isEmpty())
    }

    @Test fun eachProfileKeepsItsOwnList() {
        start()
        scheduler.replaceAll("profile-a", listOf(item(1, now + hour)))
        scheduler.replaceAll("profile-b", listOf(item(1, now + 2 * hour), item(2, now + 3 * hour)))
        assertEquals(setOf("profile-a" to id(1), "profile-b" to id(1), "profile-b" to id(2)), alarms.pending.keys)
        scheduler.clear("profile-b")
        assertEquals(setOf("profile-a" to id(1)), alarms.pending.keys)
        assertEquals(listOf("profile-a"), store.profiles())
    }

    @Test fun clearCancelsFromTheStoredListAfterAProcessDeath() {
        start()
        scheduler.replaceAll("profile-a", listOf(item(1, now + hour)))
        scheduler = ReminderScheduler(store, alarms) { now }
        scheduler.clear("profile-a")
        assertTrue(alarms.pending.isEmpty()); assertTrue(store.profiles().isEmpty())
    }

    private fun many(from: Int, count: Int, start: Long) = (from until from + count).map { item(it, start + (it - from + 1) * minute) }

    @Test fun armsTheSoonest450AcrossAllProfilesAndKeepsTheRestStored() {
        start()
        val result = scheduler.replaceAll("profile-a", many(1, 620, now).shuffled())
        assertEquals(450, result.scheduled); assertEquals(170, result.waiting)
        assertEquals(450, alarms.pending.size)
        assertTrue(alarms.pending.containsKey("profile-a" to id(450))); assertFalse(alarms.pending.containsKey("profile-a" to id(451)))
        assertEquals(620, store.read("profile-a").items.size)
        // The limit is for the app, not for each profile: a second profile with earlier reminders takes places from the first, and the count never passes 450.
        val b = (1001..1010).map { item(it, now + it - 1000 + 30_000) }
        val second = scheduler.replaceAll("profile-b", b)
        assertEquals(10, second.scheduled)
        assertEquals(450, alarms.pending.size); assertTrue(alarms.peak <= 450)
        assertFalse(alarms.pending.containsKey("profile-a" to id(450))); assertTrue(alarms.pending.containsKey("profile-a" to id(440)))
        // Forgetting profile-b frees its places, and the next of profile-a are armed.
        scheduler.clear("profile-b")
        assertEquals(450, alarms.pending.size); assertTrue(alarms.pending.containsKey("profile-a" to id(450))); assertTrue(alarms.peak <= 450)
    }

    @Test fun androidsLimitOf500IsNeverReachedByTwoProfilesTogether() {
        start()
        // The review's first sequence: one profile holds 400, then another hands over 400.
        scheduler.replaceAll("profile-a", many(1, 400, now))
        val result = scheduler.replaceAll("profile-b", many(501, 400, now + 400 * minute))
        assertEquals(50, result.scheduled); assertEquals(350, result.waiting)
        assertEquals(450, alarms.pending.size); assertTrue(alarms.peak <= 450)
        assertEquals(400, alarms.pending.keys.count { it.first == "profile-a" })
        assertEquals(800, store.read("profile-a").items.size + store.read("profile-b").items.size)
    }

    @Test fun aRestartWithMoreStoredThanTheBudgetArmsTheSoonestAndLeavesNoProfileWithout() {
        start()
        // The review's second sequence: profile-a with 500 and profile-b with 1 (written as an older build might), nothing pending after a restart.
        store.write("profile-a", ProfileReminders(many(1, 500, now + hour), emptyMap()))
        store.write("profile-b", ProfileReminders(listOf(item(900, now + 2 * hour)), emptyMap()))
        scheduler.reregister()
        assertEquals(450, alarms.pending.size)
        assertTrue(alarms.pending.containsKey("profile-b" to id(900)))
        // And with the old 500 still pending (an older build, a time change), the ones past the budget are cancelled first, so the sets stay under Android's limit.
        alarms.pending.clear(); alarms.sets.clear()
        for (i in 1..500) alarms.pending["profile-a" to id(i)] = now + hour
        scheduler.reregister()
        assertEquals(450, alarms.pending.size); assertTrue(alarms.pending.containsKey("profile-b" to id(900))); assertTrue(alarms.sets.isNotEmpty())
    }

    @Test fun theSameListOf500HandedOverTwiceNeverThrowsAndNewItemsStillGetIn() {
        start()
        // The review's third sequence: one profile at exactly the limit, the same list again, then a sooner item.
        val list = many(1, 500, now)
        scheduler.replaceAll("profile-a", list)
        scheduler.replaceAll("profile-a", list)
        assertEquals(450, alarms.pending.size)
        val result = scheduler.replaceAll("profile-a", list + item(999, now + 30_000))
        assertEquals(450, result.scheduled); assertTrue(alarms.pending.containsKey("profile-a" to id(999)))
        assertTrue(alarms.peak <= 450)
    }

    @Test fun anAlarmThatAndroidRefusesIsSkippedAndTheRestStillGetSet() {
        start()
        alarms.limit = 3  // some other part of the app already holds alarms: only three more fit
        val result = scheduler.replaceAll("profile-a", many(1, 6, now))
        assertEquals(3, result.scheduled); assertEquals(3, result.waiting)
        assertEquals(6, store.read("profile-a").items.size)
    }

    @Test fun oneProfileThatCannotBeArmedDoesNotStopTheOthersOnARestart() {
        start()
        store.write("profile-a", ProfileReminders(many(1, 3, now), emptyMap()))
        store.write("profile-b", ProfileReminders(many(10, 3, now), emptyMap()))
        alarms.failFor = "profile-a"
        scheduler.reregister()
        assertEquals(setOf("profile-b" to id(10), "profile-b" to id(11), "profile-b" to id(12)), alarms.pending.keys)
    }

    @Test fun aFiredReminderFreesItsPlaceForTheNextInLine() {
        start()
        scheduler.replaceAll("profile-a", many(1, 451, now))
        assertFalse(alarms.pending.containsKey("profile-a" to id(451)))
        now += minute
        assertNotNull(scheduler.fire("profile-a", id(1)))
        assertTrue(alarms.pending.containsKey("profile-a" to id(451))); assertEquals(450, alarms.pending.size)
    }

    @Test fun duplicatesCountOnce() {
        start()
        val result = scheduler.replaceAll("profile-a", listOf(item(1, now + hour), item(1, now + hour)))
        assertEquals(1, result.scheduled)
    }

    @Test fun anItemAlreadyDueFiresOnceASecondFromNowAndAnOlderOneIsDroppedSilently() {
        start()
        val result = scheduler.replaceAll("profile-a", listOf(item(1, now - 30_000), item(2, now - 2 * hour)))
        assertEquals(1, result.scheduled)
        assertEquals(now + 1_000, alarms.pending["profile-a" to id(1)])
        assertFalse(alarms.pending.containsKey("profile-a" to id(2)))
    }

    @Test fun aFiredReminderShowsOnceAndIsNotScheduledAgainByTheNextHandOver() {
        start()
        scheduler.replaceAll("profile-a", listOf(item(1, now + hour)))
        now += hour
        assertNotNull(scheduler.fire("profile-a", id(1)))
        assertNull(scheduler.fire("profile-a", id(1)))
        alarms.pending.clear()
        scheduler.replaceAll("profile-a", listOf(item(1, now - 1_000), item(2, now + hour)))
        assertEquals(setOf("profile-a" to id(2)), alarms.pending.keys)
    }

    @Test fun anAlarmLeftOverFromAReplacedListShowsNothing() {
        start()
        scheduler.replaceAll("profile-a", listOf(item(1, now + hour)))
        scheduler.replaceAll("profile-a", listOf(item(2, now + 2 * hour)))
        now += hour
        assertNull(scheduler.fire("profile-a", id(1)))
        assertNull(scheduler.fire("profile-b", id(2)))
        assertNull(scheduler.fire("../x", id(2)))
    }

    @Test fun anAlarmThatFiresShowsWhatItFindsUpToADayLate() {
        start()
        val base = now
        scheduler.replaceAll("profile-a", listOf(item(1, now + hour), item(2, now + 2 * hour), item(3, now + 3 * hour)))
        now += hour + 59 * minute
        assertNotNull(scheduler.fire("profile-a", id(1)))
        now += 5 * hour  // a phone that was in deep sleep: the alarm itself went off, so the reminder shows
        assertNotNull(scheduler.fire("profile-a", id(2)))
        assertNull(scheduler.fire("profile-a", id(2)))
        now = base + 3 * hour + 24 * hour  // item 3 is exactly 24 hours late: still shown
        assertNotNull(scheduler.fire("profile-a", id(3)))
    }

    @Test fun anAlarmMoreThanADayLateIsDroppedAndShowsNothing() {
        start()
        scheduler.replaceAll("profile-a", listOf(item(1, now + hour), item(2, now + 2 * hour)))
        now += 2 * hour + 24 * hour + 1  // item 1 is 25 hours late, item 2 is 24 hours and 1 ms late
        assertNull(scheduler.fire("profile-a", id(1)))
        assertNull(scheduler.fire("profile-a", id(2)))
        assertTrue(store.read("profile-a").items.isEmpty())
        // Dropped, not remembered as shown: nothing is left of it to fire later, and the places it held are free.
        assertTrue(store.read("profile-a").delivered.isEmpty())
    }

    @Test fun aClockJumpForwardDoesNotPostABurstOfOldReminders() {
        start()
        scheduler.replaceAll("profile-a", many(1, 40, now + hour))
        now += 30 * 24 * hour
        var shown = 0
        for (i in 1..40) if (scheduler.fire("profile-a", id(i)) != null) shown++
        assertEquals(0, shown)
    }

    @Test fun anAlarmThatFiresInTheNextHoursOfADelayedDayStillShows() {
        start()
        scheduler.replaceAll("profile-a", listOf(item(1, now + hour)))
        now += hour + 23 * hour  // 23 hours late
        assertNotNull(scheduler.fire("profile-a", id(1)))
    }

    @Test fun startingTheAppGivesEveryProfileItsAlarmsBackAfterTheSystemDroppedThem() {
        start()
        // The re-check's first sequence: both profiles are armed, the app is force-stopped (the system drops every alarm, the stored lists stay), and only profile-a is unlocked afterwards.
        scheduler.replaceAll("profile-a", listOf(item(1, now + hour)))
        scheduler.replaceAll("profile-b", many(10, 3, now + 2 * hour))
        alarms.pending.clear()
        // Without the start-up registration profile-b would stay without alarms: its items count as pending already.
        scheduler = ReminderScheduler(store, alarms) { now }
        scheduler.replaceAll("profile-a", listOf(item(1, now + hour)))
        assertEquals(0, alarms.pending.keys.count { it.first == "profile-b" })
        // The plugin's load registers everything again; no unlock is needed.
        scheduler.reregister()
        assertEquals(setOf("profile-a" to id(1), "profile-b" to id(10), "profile-b" to id(11), "profile-b" to id(12)), alarms.pending.keys)
        scheduler.replaceAll("profile-a", listOf(item(1, now + hour)))
        assertEquals(4, alarms.pending.size)
    }

    @Test fun staleItemsOfOneProfileDoNotStarveAnotherProfilesHandOverOnceTheAppHasStarted() {
        start()
        // The re-check's second sequence: profile-a holds 450 reminders, the app is force-stopped and next started five days later.
        scheduler.replaceAll("profile-a", many(1, 450, now + minute))
        alarms.pending.clear()
        now += 5 * 24 * hour
        scheduler.reregister()
        assertTrue(store.read("profile-a").items.isEmpty()); assertTrue(alarms.pending.isEmpty())
        val result = scheduler.replaceAll("profile-c", listOf(item(900, now + hour)))
        assertEquals(1, result.scheduled); assertEquals(0, result.waiting)
        assertEquals(setOf("profile-c" to id(900)), alarms.pending.keys)
    }

    @Test fun waitingItemsThatAreFiveDaysOldNeverShowAfterAForceStopWhetherOrNotTheAppRegisteredAgain() {
        // The re-check's 117-hour case: more than the budget is stored, the app is force-stopped, and five days later a list is replaced.
        for (registeredAtStart in listOf(true, false)) {
            start()
            scheduler.replaceAll("profile-a", many(1, 450, now))
            scheduler.replaceAll("profile-b", listOf(item(900, now + 10 * hour)))
            assertFalse(alarms.pending.containsKey("profile-b" to id(900)))  // waiting behind a's 450
            alarms.pending.clear()
            now += 117 * hour
            if (registeredAtStart) {
                scheduler.reregister()
                assertTrue(store.read("profile-b").items.isEmpty())
            }
            scheduler.replaceAll("profile-a", emptyList())
            // Whatever b's item arrives as, it shows nothing: either it was dropped at the start or `fire` finds it more than a day late.
            assertNull(scheduler.fire("profile-b", id(900)))
            assertTrue(store.read("profile-b").items.isEmpty())
        }
    }

    @Test fun registeringAtEveryStartNeverDoubleFiresNorPassesTheBudget() {
        start()
        scheduler.replaceAll("profile-a", many(1, 300, now + minute))
        scheduler.replaceAll("profile-b", many(500, 300, now + 2 * minute))
        assertEquals(450, alarms.pending.size)
        val before = alarms.pending.toMap()
        repeat(5) {
            scheduler = ReminderScheduler(store, alarms) { now }
            scheduler.reregister()
            assertEquals(450, alarms.pending.size)
        }
        assertEquals(before.keys, alarms.pending.keys)
        assertTrue(alarms.peak <= 450)
        // One pending alarm for each profile and id, so a reminder shows once however often the app started.
        now += 2 * minute
        assertNotNull(scheduler.fire("profile-a", id(1)))
        scheduler.reregister()
        assertNull(scheduler.fire("profile-a", id(1)))
        assertFalse(alarms.pending.containsKey("profile-a" to id(1)))
    }

    @Test fun afterARestartTheListIsRegisteredAgainWithTheLateRule() {
        start()
        scheduler.replaceAll("profile-a", listOf(item(1, now + 10 * minute), item(2, now + 30 * minute), item(3, now + 3 * hour)))
        scheduler.replaceAll("profile-b", listOf(item(4, now + 20 * minute)))
        alarms.pending.clear(); alarms.sets.clear()
        scheduler = ReminderScheduler(store, alarms) { now }
        now += 90 * minute + 20 * minute  // restarted 1h50m later: item 1 is 1h40m late, item 2 is 1h20m late, item 4 is 1h30m late, item 3 is in 1h10m
        scheduler.reregister()
        assertEquals(setOf("profile-a" to id(3)), alarms.pending.keys)
        assertEquals(listOf(id(3)), store.read("profile-a").items.map { it.id })
        assertTrue(store.read("profile-b").items.isEmpty())
    }

    @Test fun afterARestartAReminderLessThanAnHourLateFiresOnce() {
        start()
        scheduler.replaceAll("profile-a", listOf(item(1, now + 10 * minute)))
        alarms.pending.clear()
        now += 40 * minute  // 30 minutes late
        scheduler.reregister()
        assertEquals(now + 1_000, alarms.pending["profile-a" to id(1)])
        assertNotNull(scheduler.fire("profile-a", id(1)))
        alarms.pending.clear()
        scheduler.reregister()
        assertTrue(alarms.pending.isEmpty())
    }

    // ---- Third fix round: I1 (a hand-over keeps what is already due), M1 (an app start uses the day), the accepted gaps ----

    @Test fun aHandOverMoreThanAMinutePastDueKeepsTheItemAndItsAlarmSoItStillShows() {
        start()
        // The inexact path: the alarm was set for now + 10 minutes but has not arrived. The page's plan drops the item 60 seconds after it is due and hands over without it.
        scheduler.replaceAll("profile-a", listOf(item(1, now + 10 * minute), item(2, now + 3 * hour)))
        now += 10 * minute + 5 * minute
        scheduler.replaceAll("profile-a", listOf(item(2, now + 3 * hour - 15 * minute)))
        assertEquals(setOf("profile-a" to id(1), "profile-a" to id(2)), alarms.pending.keys)
        assertEquals(now + 1_000, alarms.pending["profile-a" to id(1)])  // due already: one second from now, as for a late hand-over
        assertEquals(listOf(id(1), id(2)), store.read("profile-a").items.map { it.id })
        assertNotNull(scheduler.fire("profile-a", id(1)))
    }

    @Test fun aHandOverKeepsAStoredDueItemUpToADayPastAndDropsOneOlderAndAFutureOneIsCancelledAsBefore() {
        start()
        scheduler.replaceAll("profile-a", listOf(item(1, now + 10 * minute), item(2, now + 20 * minute), item(3, now + 30 * hour), item(4, now + 40 * hour)))
        val base = now
        now = base + 10 * minute + 24 * hour + 1  // item 1 is due 24 h 1 ms ago, item 2 is due 23 h 50 min ago, items 3 and 4 are not due
        scheduler.replaceAll("profile-a", emptyList())
        assertEquals(setOf("profile-a" to id(2)), alarms.pending.keys)
        assertEquals(listOf(id(2)), store.read("profile-a").items.map { it.id })
        // The page's own items still get only the hour: one handed over two hours past is dropped.
        scheduler.replaceAll("profile-a", listOf(item(5, now - 2 * hour)))
        assertFalse(alarms.pending.containsKey("profile-a" to id(5)))
    }

    @Test fun aHandOverRightAfterAnAppStartDoesNotCancelWhatTheStartKept() {
        start()
        scheduler.replaceAll("profile-a", listOf(item(1, now + hour)))
        alarms.pending.clear()
        now += 3 * hour  // 2 hours late; the app starts and keeps it, alarm set one second ahead
        scheduler.reregisterAtStart()
        assertEquals(now + 1_000, alarms.pending["profile-a" to id(1)])
        // The person unlocks before that alarm fires; the page's list no longer has the item.
        scheduler.replaceAll("profile-a", emptyList())
        assertEquals(setOf("profile-a" to id(1)), alarms.pending.keys)
        assertNotNull(scheduler.fire("profile-a", id(1)))
        assertNull(scheduler.fire("profile-a", id(1)))
    }

    @Test fun aKeptItemThatHasShownIsNotShownAgainByLaterHandOversAndClearRemovesEverything() {
        start()
        scheduler.replaceAll("profile-a", listOf(item(1, now + 10 * minute), item(2, now + 20 * minute)))
        now += 15 * minute
        scheduler.replaceAll("profile-a", listOf(item(2, now + 5 * minute)))
        assertNotNull(scheduler.fire("profile-a", id(1)))
        scheduler.replaceAll("profile-a", listOf(item(2, now + 5 * minute)))
        assertEquals(setOf("profile-a" to id(2)), alarms.pending.keys)
        assertNull(scheduler.fire("profile-a", id(1)))
        // A hand-over that repeats it does not bring it back either.
        scheduler.replaceAll("profile-a", listOf(item(1, now - 30_000), item(2, now + 5 * minute)))
        assertEquals(setOf("profile-a" to id(2)), alarms.pending.keys)
        // Clear removes what is due too.
        now += 5 * minute + 10 * minute
        scheduler.replaceAll("profile-a", emptyList())  // item 2 is due 10 minutes ago and kept
        assertEquals(setOf("profile-a" to id(2)), alarms.pending.keys)
        scheduler.clear("profile-a")
        assertTrue(alarms.pending.isEmpty()); assertTrue(store.read("profile-a").items.isEmpty())
        assertNull(scheduler.fire("profile-a", id(2)))
    }

    @Test fun aJustDeletedItemThatIsAlreadyDueStillShowsOnceBecauseTheNativeSideCannotTellItFromOneThatAgedOutOfThePagesWindow() {
        start()
        // Accepted, stated in the code doc: the page sends a list without the item in both cases (the person deleted or completed it; it is more than 60 seconds past due), and nothing on the page says which.
        scheduler.replaceAll("profile-a", listOf(item(1, now + 10 * minute)))
        now += 20 * minute  // the inexact alarm has not arrived
        scheduler.replaceAll("profile-a", emptyList())  // the person deleted the event
        assertNotNull(scheduler.fire("profile-a", id(1)))
        assertNull(scheduler.fire("profile-a", id(1)))
    }

    @Test fun anAppStartRegistersAReminderTwoHoursLateAndItShowsButAnOlderThanADayOneIsDropped() {
        start()
        scheduler.replaceAll("profile-a", listOf(item(1, now + hour), item(2, now + 2 * hour)))
        alarms.pending.clear()
        now += 25 * hour + hour  // item 1 is 25 hours late, item 2 is 24 hours late
        scheduler.reregisterAtStart()
        assertEquals(setOf("profile-a" to id(2)), alarms.pending.keys)
        assertNotNull(scheduler.fire("profile-a", id(2)))
        assertNull(scheduler.fire("profile-a", id(1)))
    }

    @Test fun anAppStartKeepsAReminderTwoHoursLateThatBootOrATimeChangeWouldDrop() {
        start()
        scheduler.replaceAll("profile-a", listOf(item(1, now + hour)))
        alarms.pending.clear()
        now += 3 * hour  // 2 hours late
        scheduler.reregisterAtStart()
        assertEquals(setOf("profile-a" to id(1)), alarms.pending.keys)
        assertNotNull(scheduler.fire("profile-a", id(1)))

        // The same list through the restart/update/clock path keeps the one-hour grace.
        start()
        scheduler.replaceAll("profile-a", listOf(item(1, now + hour)))
        alarms.pending.clear()
        now += 3 * hour
        scheduler.reregister()
        assertTrue(alarms.pending.isEmpty()); assertTrue(store.read("profile-a").items.isEmpty())
    }

    @Test fun aClockJumpOfOneToTwentyFourHoursShowsABurstOrDropsEverythingDependingOnWhichArrivesFirst() {
        // The accepted gap (the code doc states it): within a day both orders are legal, so a jump of 2 hours either posts every due reminder or none.
        start()
        scheduler.replaceAll("profile-a", many(1, 5, now + minute))
        now += 2 * hour
        var shown = 0
        for (i in 1..5) if (scheduler.fire("profile-a", id(i)) != null) shown++
        assertEquals(5, shown)  // the alarms arrive first
        start()
        scheduler.replaceAll("profile-a", many(1, 5, now + minute))
        now += 2 * hour
        scheduler.reregister()  // TIME_SET arrives first
        shown = 0
        for (i in 1..5) if (scheduler.fire("profile-a", id(i)) != null) shown++
        assertEquals(0, shown)
    }

    @Test fun keptDueItemsNeverPushTheStoredListPastWhatTheFileCanHoldAndTheNewestDueGoLast() {
        start()
        // 4000 stored, all future; two hours later they are all due. A hand-over of 2000 new future items would make 6000, which the file refuses to read back.
        scheduler.replaceAll("profile-a", (1..4000).map { item(it, now + it * 1_000L) })
        now += 2 * hour
        scheduler.replaceAll("profile-a", (5001..7000).map { item(it, now + hour + it * 1_000L) })
        val stored = store.read("profile-a").items
        assertEquals(ReminderRules.MAX_INCOMING, stored.size)
        // The page's new items all stay; of the kept due items the oldest go: 1 to 1000 are dropped, 1001 to 4000 stay.
        assertTrue((5001..7000).all { n -> stored.any { it.id == id(n) } })
        assertTrue((1001..4000).all { n -> stored.any { it.id == id(n) } })
        assertFalse(stored.any { it.id == id(1000) || it.id == id(1) })
    }

    @Test fun refusesAnythingButAFixedChannelAndPath() {
        for (bad in listOf(Triple("calendar", "/calendar/event/x/y", "id"), Triple("calendar", "/log", "id"), Triple("other", "/calendar", "id"), Triple("deadlines", "https://x", "id"))) {
            try { ReminderRules.checked(id(1), 1.0, bad.first, "t", "b", bad.second); fail("accepted ${bad.first} ${bad.second}") } catch (e: ReminderFailure) { assertEquals("InvalidInput", e.code) }
        }
        for (badId in listOf("entry-0042", id(10).uppercase(), "")) {
            try { ReminderRules.checked(badId, 1.0, "calendar", "t", "b", "/calendar"); fail("accepted id $badId") } catch (e: ReminderFailure) { assertEquals("InvalidInput", e.code) }
        }
        for (badAt in listOf(Double.NaN, -1.0, 1.5, 1e300)) {
            try { ReminderRules.checked(id(1), badAt, "calendar", "t", "b", "/calendar"); fail("accepted at $badAt") } catch (e: ReminderFailure) { assertEquals("InvalidInput", e.code) }
        }
        for (badText in listOf(null, "", "  ", "x".repeat(201), "line\nbreak")) {
            try { ReminderRules.checked(id(1), 1.0, "calendar", badText, "b", "/calendar"); fail("accepted title $badText") } catch (e: ReminderFailure) { assertEquals("InvalidInput", e.code) }
        }
        start()
        for (profile in listOf("", "../x", "a/b", "a".repeat(65), "has space")) {
            try { scheduler.replaceAll(profile, emptyList()); fail("accepted $profile") } catch (e: ReminderFailure) { assertEquals("InvalidInput", e.code) }
        }
    }

    @Test fun storeRoundTripsAndTreatsDamageAsEmpty() {
        start()
        val state = ProfileReminders(listOf(item(1, now + hour, "deadlines"), item(2, now + 2 * hour, "log")), mapOf(id(9) to now))
        store.write("profile-a", state)
        assertEquals(state, store.read("profile-a"))
        File(folder.root, "r/profile-a.rem").writeBytes(byteArrayOf(1, 2, 3))
        assertEquals(ProfileReminders.EMPTY, store.read("profile-a"))
        File(folder.root, "r/profile-a.rem").writeBytes(ReminderStore.encode(state).copyOf(40))
        assertEquals(ProfileReminders.EMPTY, store.read("profile-a"))
    }

    /**
     * The real path, with planted values: `bridge-items.tsv` is what the page's `toNativeItem` produced for items carrying a recognisable title, name, owner and entry id (a vitest test regenerates and
     * compares it, so it cannot drift from the page). Those items go through the same check the plugin applies, into the scheduler, and the bytes of the stored file are what is asserted.
     */
    @Test fun theFileHoldsOnlyWhatThePageSentAndNoneOfTheValuesPlantedInTheirSource() {
        start()
        val lines = javaClass.getResource("/bridge-items.tsv")!!.readText().trim().lines().map { it.split("\t") }
        val planted = lines.filter { it[0] == "planted" }.map { it[1] }
        val sent = lines.filter { it[0] == "item" }.map { ReminderRules.checked(it[1], it[2].toDouble(), it[3], it[4], it[5], it[6]) }
        assertEquals(6, planted.size); assertEquals(2, sent.size)
        scheduler.replaceAll("profile-a", sent.map { it.copy(at = now + hour + (it.at - sent[0].at)) })
        val bytes = File(folder.root, "r/profile-a.rem").readBytes()
        val raw = String(bytes, Charsets.ISO_8859_1)
        for (value in planted) assertFalse("$value reached the file", raw.contains(value))
        assertTrue(raw.contains("Fathom: you have a reminder")); assertTrue(raw.contains("Open Fathom to see what it is."))
        // Everything in the file decodes to exactly the sent fields, so there is nowhere for anything else to sit.
        assertEquals(sent.map { Triple(it.id, it.channel, it.path) }, ReminderStore.decode(bytes).items.map { Triple(it.id, it.channel, it.path) })
        assertEquals(sent.map { it.title to it.body }.toSet(), ReminderStore.decode(bytes).items.map { it.title to it.body }.toSet())
    }

    @Test fun clearRemovesTheHalfWrittenFileAndThePostedNotificationsOfThatProfileOnly() {
        start()
        scheduler.replaceAll("profile-a", listOf(item(1, now + hour)))
        scheduler.replaceAll("profile-b", listOf(item(2, now + hour)))
        File(folder.root, "r/profile-a.tmp").writeBytes(byteArrayOf(1, 2, 3))
        scheduler.clear("profile-a")
        assertFalse(File(folder.root, "r/profile-a.tmp").exists()); assertFalse(File(folder.root, "r/profile-a.rem").exists())
        assertEquals(listOf("profile-a"), alarms.dismissed); assertTrue(File(folder.root, "r/profile-b.rem").exists())
    }

    @Test fun theStartUpSweepDropsProfilesNotOnThePhoneAndAMissingOrBadListDropsNothing() {
        start()
        scheduler.replaceAll("profile-a", listOf(item(1, now + hour))); scheduler.replaceAll("profile-b", listOf(item(2, now + hour))); scheduler.replaceAll("profile-c", listOf(item(3, now + hour)))
        File(folder.root, "r/profile-d.tmp").writeBytes(byteArrayOf(9))
        for (bad in listOf<List<String>?>(null, listOf("profile-a", "../x"), listOf("profile-a", ""))) {
            try { scheduler.keepOnly(bad); fail("accepted $bad") } catch (e: ReminderFailure) { assertEquals("InvalidInput", e.code) }
        }
        assertEquals(listOf("profile-a", "profile-b", "profile-c"), store.profiles()); assertEquals(3, alarms.pending.size)
        scheduler.keepOnly(listOf("profile-a", "profile-c"))
        assertEquals(listOf("profile-a", "profile-c"), store.profiles()); assertFalse(File(folder.root, "r/profile-d.tmp").exists())
        assertEquals(setOf("profile-a" to id(1), "profile-c" to id(3)), alarms.pending.keys); assertTrue("profile-b" in alarms.dismissed)
    }

    @Test fun aPostedNotificationShowsAnIdThatIsNotTheReminderIdAndATagThatIsNotTheProfile() {
        val tag = ReminderRules.notificationTag("profile-a")
        assertTrue(tag.startsWith("fathom-")); assertFalse(tag.contains("profile-a")); assertEquals(tag, ReminderRules.notificationTag("profile-a")); assertTrue(tag != ReminderRules.notificationTag("profile-b"))
        val one = "a1b2c3d4e5f60718".repeat(4); val two = "b1b2c3d4e5f60718".repeat(4)
        val number = ReminderRules.notificationNumber(one)
        assertTrue(number >= 0); assertTrue(number != ReminderRules.notificationNumber(two)); assertFalse(number.toString(16) == one)
    }

    @Test fun aTappedPathIsHeldOnceAndExpires() {
        var t = 1_000L
        val open = OpenRequest { t }
        open.offer("/calendar/event/someone/an-entry"); assertNull(open.take())
        open.offer("//evil.example"); assertNull(open.take())
        open.offer("/calendar"); assertEquals("/calendar", open.take()); assertNull(open.take())
        open.offer("/log"); t += OpenRequest.EXPIRY_MS + 1; assertNull(open.take())
        open.offer("/log"); t += 1_000; assertEquals("/log", open.take())
    }
}
