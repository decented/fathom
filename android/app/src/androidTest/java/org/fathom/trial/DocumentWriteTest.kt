package org.fathom.trial

import android.util.Base64
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import java.io.ByteArrayOutputStream
import java.io.IOException

@RunWith(AndroidJUnit4::class)
class DocumentWriteTest {
    private class Stream : ByteArrayOutputStream() {
        var closed = false
        var failClose = false
        override fun close() { closed = true; if (failClose) throw IOException("fixture close failure"); super.close() }
    }
    @Test fun exactChunksCloseOnlyAfterTheWholeDocument() {
        val stream = Stream(); val document = DocumentWrite("fixture", 65539, stream)
        val chunk = ByteArray(65536) { (it % 251).toByte() }
        document.append(0, Base64.encodeToString(chunk, Base64.NO_WRAP)); assertFalse(stream.closed)
        document.append(65536, Base64.encodeToString(byteArrayOf(1, 2, 3), Base64.NO_WRAP))
        document.finish(); assertTrue(stream.closed)
        assertArrayEquals(chunk + byteArrayOf(1, 2, 3), stream.toByteArray())
    }
    @Test fun refusesReorderedOversizedAndIncompleteWrites() {
        val stream = Stream(); val document = DocumentWrite("fixture", 3, stream)
        for (action in listOf<() -> Unit>(
            { document.append(1, "AQID") }, { document.append(0, "AQIDBA==") },
            { document.append(0, "bad !") }, { document.finish() }
        )) {
            try { action(); fail("Expected refusal") } catch (_: DocumentFailure) { }
        }
        assertEquals(0, stream.size()); assertFalse(stream.closed); document.close()
    }
    @Test fun reportsCloseFailureInsteadOfSuccessfulSave() {
        val stream = Stream(); stream.failClose = true; val document = DocumentWrite("fixture", 0, stream)
        try { document.finish(); fail("Expected close failure") } catch (_: IOException) { }
        assertTrue(stream.closed)
    }
}
