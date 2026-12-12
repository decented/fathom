package org.fathom.trial

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SaveAllowListTest {
    @Test fun eachFileKindIsSavedWithItsOwnTypeOnly() {
        assertTrue(saveAllowed("fathom-2026-12-02.fathom", "application/octet-stream"))
        assertTrue(saveAllowed("family.ics", "text/calendar"))
        assertTrue(saveAllowed("fathom-evidence-2026-12-02.fathom-proof", "application/octet-stream"))
    }
    @Test fun aTypeIsNeverAllowedForAnotherKindsName() {
        assertFalse(saveAllowed("x.fathom", "application/json"))
        assertFalse(saveAllowed("x.fathom-proof", "application/json"))
        assertFalse(saveAllowed("x.fathom-proof.json", "application/json"))
        assertFalse(saveAllowed("x.fathom-proof.json", "application/octet-stream"))
        assertFalse(saveAllowed("x.ics", "application/octet-stream"))
        assertFalse(saveAllowed("x.ics", "application/json"))
        assertFalse(saveAllowed("x.fathom-proof", "text/calendar"))
        assertFalse(saveAllowed("x.json", "application/json"))
        assertFalse(saveAllowed("x.fathom-proof.txt", "application/json"))
        assertFalse(saveAllowed("x.fathom-proof", "text/plain"))
    }
    @Test fun unsafeOrOversizedNamesAreRefused() {
        for (name in listOf("", "a/b.fathom-proof", "a\\b.fathom-proof", "a:b.fathom-proof", "line\n.fathom-proof", "x".repeat(117) + ".fathom-proof")) {
            assertFalse(name, saveAllowed(name, "application/octet-stream"))
        }
        assertTrue(saveAllowed("x".repeat(115) + ".fathom-proof", "application/octet-stream"))
    }
}
