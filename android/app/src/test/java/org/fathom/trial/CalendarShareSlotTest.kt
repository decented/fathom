package org.fathom.trial

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class CalendarShareSlotTest {
    @Test fun lockedShareEntersTheFirstOpenSessionAndCanOnlyBeReadOnce() {
        val slot = CalendarShareSlot<String> { 0 }
        slot.put("poster", "text")
        assertNull(slot.pending(null))
        slot.open("one")
        assertNull(slot.take("two", "poster"))
        assertEquals("poster", slot.pending("one"))
        assertEquals("text", slot.take("one", "poster"))
        assertNull(slot.take("one", "poster"))
    }
    @Test fun handoverReplacesThePendingShareAndLateCloseCannotEraseTheNextOne() {
        val slot = CalendarShareSlot<String> { 0 }
        slot.open("one")
        slot.put("poster", "text")
        slot.open("two")
        assertNull(slot.pending("two"))
        slot.put("new", "new text")
        slot.close("one")
        assertNull(slot.take("one", "new"))
        assertEquals("new text", slot.take("two", "new"))
        slot.put("another", "discard on lock")
        slot.close("two")
        slot.open("three")
        assertNull(slot.pending("three"))
    }
    @Test fun staleTokensCannotReadReplacementsOrExpiredShares() {
        var now = 0L
        val slot = CalendarShareSlot<String> { now }
        slot.open("one")
        slot.put("first", "old")
        slot.put("second", "new")
        assertNull(slot.take("one","first"))
        now = 300000
        assertNull(slot.take("one","second"))
    }
}
