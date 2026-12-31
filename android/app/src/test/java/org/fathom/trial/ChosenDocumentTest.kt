package org.fathom.trial

import android.content.ContentProvider
import android.content.ContentValues
import android.database.Cursor
import android.database.MatrixCursor
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.provider.OpenableColumns
import org.junit.Assert.assertEquals
import org.junit.Assert.assertSame
import org.junit.Assert.fail
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileNotFoundException
import java.io.IOException
import java.io.OutputStream
import java.util.concurrent.CountDownLatch

/** docs/android-trial.md, "Saving a file": the picker may return a document that was there before, and the only copy of a family's backup must not be lost to a save over it. */
@RunWith(RobolectricTestRunner::class)
@Config(manifest = Config.NONE, sdk = [26, 35])
class ChosenDocumentTest {
    private class Picked(holds: Holding, open: () -> OutputStream = { ByteArrayOutputStream() }) {
        var opened = 0
        var deleted = 0
        val document = ChosenDocument({ holds }, { opened++; open() }, { deleted++ })
    }
    private val offline: () -> OutputStream = { throw IOException("provider offline") }

    @Test fun aDocumentThatHoldsSomethingOrMightIsRefusedUntouched() {
        for ((holds, code) in listOf(Holding.SOMETHING to "NameTaken", Holding.UNKNOWN to "PlaceUnknown")) {
            val picked = Picked(holds)
            try { picked.document.openForWriting(); fail("Expected $code") } catch (error: DocumentFailure) { assertEquals(code, error.code) }
            assertEquals(0, picked.opened); assertEquals(0, picked.deleted)
        }
    }

    @Test fun anEmptyDocumentIsOpened() {
        for (holds in listOf(Holding.EMPTY, Holding.SAID_EMPTY)) {
            val stream = ByteArrayOutputStream()
            val picked = Picked(holds) { stream }
            assertSame(stream, picked.document.openForWriting())
            assertEquals(1, picked.opened); assertEquals(0, picked.deleted)
        }
    }

    @Test fun aFailedOpenOrWriteDeletesOnlyADocumentSeenToBeEmpty() {
        for ((holds, deleted) in listOf(Holding.EMPTY to 1, Holding.SAID_EMPTY to 0)) {
            val unopened = Picked(holds, offline)
            try { unopened.document.openForWriting(); fail("Expected the provider's failure") } catch (error: IOException) { assertEquals("provider offline", error.message) }
            assertEquals("open, $holds", deleted, unopened.deleted)
            val picked = Picked(holds)
            DocumentWrite("ticket", 3, picked.document.openForWriting()) { picked.document.discard() }.abandon()
            assertEquals("write, $holds", deleted, picked.deleted)
        }
    }

    @Test fun aSaveWithNoPageLeftOpensNothingAndDeletesOnlyADocumentSeenToBeEmpty() {
        for (holds in Holding.values()) {
            val picked = Picked(holds)
            picked.document.discard()
            assertEquals(0, picked.opened); assertEquals("$holds", if (holds == Holding.EMPTY) 1 else 0, picked.deleted)
        }
    }

    @Test fun aProviderThatNeverAnswersIsGivenUp() {
        val never = CountDownLatch(1)
        try { assertEquals(Holding.UNKNOWN, holdsWithin(100) { never.await(); Holding.EMPTY }) } finally { never.countDown() }
        assertEquals(Holding.EMPTY, holdsWithin(5_000) { Holding.EMPTY })
    }

    /** Named `<size said>-<what a read finds>`: answers the size query, and a read with a file. */
    class Sizes : ContentProvider() {
        override fun onCreate() = true
        override fun query(uri: Uri, projection: Array<out String>?, selection: String?, args: Array<out String>?, order: String?): Cursor {
            val said: Any? = when (uri.lastPathSegment!!.substringBefore('-')) { "refused" -> throw SecurityException("no"); "seven" -> 7L; "zero" -> 0L; "negative" -> -1L; else -> null }
            return MatrixCursor(arrayOf(OpenableColumns.SIZE)).apply { addRow(arrayOf(said)) }
        }
        override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor {
            check(mode == "r") { "what it holds is found without opening the document for writing" }
            val found = uri.lastPathSegment!!.substringAfter('-')
            if (found == "unreadable") throw FileNotFoundException()
            val bytes = if (found == "fileThree") byteArrayOf(1, 2, 3) else ByteArray(0)
            return ParcelFileDescriptor.open(File(context!!.cacheDir, found).apply { writeBytes(bytes) }, ParcelFileDescriptor.MODE_READ_ONLY)
        }
        override fun getType(uri: Uri): String? = null
        override fun insert(uri: Uri, values: ContentValues?): Uri? = null
        override fun delete(uri: Uri, selection: String?, args: Array<out String>?) = 0
        override fun update(uri: Uri, values: ContentValues?, selection: String?, args: Array<out String>?) = 0
    }

    @Test fun onlyASizeAboveZeroIsBelievedAndOtherwiseTheFirstByteIsRead() {
        Robolectric.buildContentProvider(Sizes::class.java).create("org.fathom.test.sizes")
        val resolver = RuntimeEnvironment.getApplication().contentResolver
        fun holds(name: String) = documentHolds(resolver, Uri.parse("content://org.fathom.test.sizes/$name"))
        assertEquals(Holding.SOMETHING, holds("seven-unreadable"))
        for (said in listOf("zero", "unsaid", "negative", "refused")) {
            assertEquals(said, Holding.SOMETHING, holds("$said-fileThree"))
            assertEquals(said, Holding.EMPTY, holds("$said-fileNone"))
            // A document that cannot be read shows nothing: only the provider's own 0 is left to go by.
            assertEquals(said, if (said == "zero") Holding.SAID_EMPTY else Holding.UNKNOWN, holds("$said-unreadable"))
        }
    }

    /** Not through a provider: Robolectric makes its pipes out of files, which do have a length. */
    @Test fun aPipeThatJustEndsShowsNothing() {
        for (said in listOf(null, 0L, -1L)) {
            assertEquals(Holding.SOMETHING, holdingFrom(7, false, said))
            assertEquals(Holding.EMPTY, holdingFrom(-1, true, said))
            assertEquals(if (said == 0L) Holding.SAID_EMPTY else Holding.UNKNOWN, holdingFrom(-1, false, said))
        }
    }
}
