package org.fathom.trial

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.ByteArrayOutputStream

/** R7-04 (docs/android-trial.md, "Saving a file"): nothing half-written is left under the name the person chose, and a reload cannot leave the next save `Busy`. */
class DocumentWriteStateTest {
    private class Stream : ByteArrayOutputStream() {
        var closed = false
        override fun close() { closed = true; super.close() }
    }
    private class Fixture(expected: Long = 3) {
        val stream = Stream()
        var deleted = 0
        val slot = SaveSlot()
        val document = DocumentWrite("t1", expected, stream) { deleted++ }
        /** As the plugin does once the person has picked a place: claim, then open. */
        init { assertTrue(slot.claim()); slot.open(document) }
    }

    @Test fun anAbortDeletesWhatWasWritten() {
        val f = Fixture()
        f.slot.step("t1", true) { it.abandon() }
        assertEquals(1, f.deleted); assertTrue(f.stream.closed); assertFalse(f.slot.busy.get())
    }

    @Test fun aFailureDeletesAndFreesTheSlot() {
        val f = Fixture()
        try { f.slot.step("t1", false) { it.append(0, "bad !") }; fail("Expected refusal") } catch (error: DocumentFailure) { assertEquals("InvalidInput", error.code) }
        assertEquals(1, f.deleted); assertTrue(f.stream.closed); assertFalse(f.slot.busy.get())
        try { f.slot.step("t1", false) { }; fail("The document is gone") } catch (error: DocumentFailure) { assertEquals("NotSupported", error.code) }
    }

    @Test fun anIncompleteFinishDeletes() {
        val f = Fixture()
        try { f.slot.step("t1", true) { it.finish() }; fail("Expected Incomplete") } catch (error: DocumentFailure) { assertEquals("Incomplete", error.code) }
        assertEquals(1, f.deleted); assertFalse(f.slot.busy.get())
    }

    @Test fun aPageReloadDeletesAndClearsBusy() {
        val f = Fixture()
        f.slot.reset()
        assertEquals(1, f.deleted); assertTrue(f.stream.closed); assertFalse(f.slot.busy.get())
        assertTrue("the next save may begin", f.slot.claim())
    }

    @Test fun aReloadWhilePickingClearsBusyWithNothingToDelete() {
        val slot = SaveSlot(); assertTrue(slot.claim())
        slot.reset()
        assertFalse(slot.busy.get())
    }

    @Test fun aCompletedSaveIsNeverDeleted() {
        val f = Fixture(0)
        f.slot.step("t1", true) { it.finish() }
        assertEquals(0, f.deleted); assertTrue(f.stream.closed); assertFalse(f.slot.busy.get())
        f.slot.reset(); f.document.abandon()
        assertEquals("a later reset or abandon cannot reach a finished save", 0, f.deleted)
    }

    @Test fun aWrongTicketTouchesNothing() {
        val f = Fixture()
        try { f.slot.step("other", false) { }; fail("Expected NotSupported") } catch (error: DocumentFailure) { assertEquals("NotSupported", error.code) }
        assertEquals(0, f.deleted); assertFalse(f.stream.closed); assertTrue(f.slot.busy.get())
    }

    @Test fun aSecondAbandonDeletesOnce() {
        val f = Fixture()
        f.document.abandon(); f.document.abandon(); f.slot.reset()
        assertEquals(1, f.deleted)
    }

    @Test fun openingASecondDocumentAbandonsTheFirst() {
        val f = Fixture()
        val next = Stream()
        var nextDeleted = 0
        f.slot.open(DocumentWrite("t2", 3, next) { nextDeleted++ })
        assertEquals("the first save has no page left to finish it", 1, f.deleted); assertTrue(f.stream.closed)
        f.slot.step("t2", false) { }
        assertEquals(0, nextDeleted); assertFalse(next.closed)
    }
}
