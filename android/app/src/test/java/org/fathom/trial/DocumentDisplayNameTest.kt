package org.fathom.trial

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class DocumentDisplayNameTest {
    @Test fun keepsTheActualProviderNameIncludingUnicode() {
        assertEquals("Family été (2).fathom", readDocumentDisplayName { "Family été (2).fathom" })
    }
    @Test fun absentOrRefusedMetadataLeavesTheSavedNameUnknown() {
        assertNull(readDocumentDisplayName { null })
        assertNull(readDocumentDisplayName { throw SecurityException("metadata refused") })
    }
    @Test fun unusableLabelsAreNotShownAsSavedNames() {
        for (name in listOf("", "   ", "line\nname.fathom", "\u007f", "x".repeat(513))) {
            assertNull(readDocumentDisplayName { name })
        }
    }
}
