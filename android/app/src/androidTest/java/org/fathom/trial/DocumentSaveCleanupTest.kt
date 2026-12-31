package org.fathom.trial

import android.app.Activity
import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ContentResolver
import android.net.Uri
import android.provider.DocumentsContract
import android.util.Base64
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.io.FileNotFoundException
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/** R7-04: the plugin's own sequence for a save (create the document, open it "wt", write 64 KiB chunks) against a real DocumentsProvider, and what the plugin does on abort and on a page reload.
 * The provider stands in for the picker's; the delete is the plugin's own `deleteDocumentQuietly`. */
@RunWith(AndroidJUnit4::class)
class DocumentSaveCleanupTest {
    private val resolver: ContentResolver = InstrumentationRegistry.getInstrumentation().targetContext.contentResolver
    private val root: Uri = DocumentsContract.buildDocumentUriUsingTree(
        DocumentsContract.buildTreeDocumentUri("org.fathom.trial.test.documents", "root"), "root")
    private val made = mutableListOf<Uri>()

    private fun begin(expected: Long, name: String = "Fathom-${UUID.randomUUID()}.fathom"): Triple<SaveSlot, Uri, String> {
        val uri = DocumentsContract.createDocument(resolver, root, "application/octet-stream", name)!!
        made += uri
        val slot = SaveSlot(); assertTrue(slot.claim())
        val descriptor = resolver.openFileDescriptor(uri, "wt")!!
        val ticket = UUID.randomUUID().toString()
        slot.open(DocumentWrite(ticket, expected, android.os.ParcelFileDescriptor.AutoCloseOutputStream(descriptor)) { deleteDocumentQuietly(resolver, uri) })
        return Triple(slot, uri, ticket)
    }
    private fun chunk(at: Int, size: Int) = Base64.encodeToString(ByteArray(size) { ((at + it) % 251).toByte() }, Base64.NO_WRAP)
    private fun exists(uri: Uri): Boolean = try { resolver.query(uri, arrayOf(DocumentsContract.Document.COLUMN_SIZE), null, null, null)?.use { it.moveToFirst() } ?: false } catch (_: FileNotFoundException) { false } catch (_: IllegalArgumentException) { false }
    private fun size(uri: Uri): Long = resolver.query(uri, arrayOf(DocumentsContract.Document.COLUMN_SIZE), null, null, null)!!.use { it.moveToFirst(); it.getLong(0) }

    // Ask the provider's own process for a scoped URI grant, as a picker does.
    // Some phones' shell UID lacks MANAGE_DOCUMENTS, so adopting it is insufficient.
    private fun permission(action: String) {
        val context = InstrumentationRegistry.getInstrumentation().context
        val done = CountDownLatch(1)
        var result = Activity.RESULT_CANCELED
        context.sendOrderedBroadcast(Intent("org.fathom.trial.test.$action").apply {
            component = ComponentName(context.packageName, "org.fathom.trial.TestDocumentsGrantReceiver")
        }, null, object : BroadcastReceiver() {
            override fun onReceive(context: Context, intent: Intent) {
                result = resultCode
                done.countDown()
            }
        }, null, Activity.RESULT_CANCELED, null, null)
        assertTrue("Provider grant receiver did not answer", done.await(10, TimeUnit.SECONDS))
        assertEquals("Provider grant failed", Activity.RESULT_OK, result)
    }

    @Before fun clean() {
        permission("GRANT")
        File(InstrumentationRegistry.getInstrumentation().context.cacheDir, "r704-documents").deleteRecursively()
    }
    @After fun tidy() {
        try { made.forEach { deleteDocumentQuietly(resolver, it) } } finally { permission("REVOKE") }
    }

    @Test fun aRevokedTreeGrantRefusesTheTarget() {
        permission("REVOKE")
        try {
            try {
                DocumentsContract.createDocument(resolver, root, "application/octet-stream", "must-not-exist")
                fail("The provider must refuse creation without a URI grant")
            } catch (_: SecurityException) { }
        } finally { permission("GRANT") }
    }

    @Test fun anAbortAfterAChunkLeavesNoDocument() {
        val (slot, uri, ticket) = begin(131072)
        slot.step(ticket, false) { it.append(0, chunk(0, 65536)) }
        assertTrue("the chunk is on disk while the save runs", exists(uri) && size(uri) == 65536L)
        slot.step(ticket, true) { it.abandon() }
        assertFalse("the document is gone", exists(uri)); assertFalse(slot.busy.get())
    }

    @Test fun aReloadMidSaveLeavesNoDocumentAndTheNextSaveBegins() {
        val (slot, uri, ticket) = begin(131072)
        slot.step(ticket, false) { it.append(0, chunk(0, 65536)) }
        slot.reset()
        assertFalse(exists(uri)); assertFalse(slot.busy.get()); assertTrue(slot.claim())
    }

    @Test fun aFailedWriteLeavesNoDocument() {
        val (slot, uri, ticket) = begin(65536)
        slot.step(ticket, false) { it.append(0, chunk(0, 1024)) }
        try { slot.step(ticket, false) { it.append(7, chunk(7, 1024)) }; fail("Expected refusal of an out-of-order chunk") } catch (_: DocumentFailure) { }
        assertFalse(exists(uri)); assertFalse(slot.busy.get())
    }

    @Test fun aCompletedSaveStaysAfterALaterReset() {
        val (slot, uri, ticket) = begin(65536)
        slot.step(ticket, false) { it.append(0, chunk(0, 65536)) }
        slot.step(ticket, true) { it.finish() }
        slot.reset()
        assertTrue(exists(uri)); assertEquals(65536L, size(uri))
    }

    private fun chosen(uri: Uri, open: () -> java.io.OutputStream) = ChosenDocument({ documentHolds(resolver, uri) }, open, { deleteDocumentQuietly(resolver, uri) })
    private fun create(vararg bytes: Byte): Uri {
        val uri = DocumentsContract.createDocument(resolver, root, "application/octet-stream", "Fathom-${UUID.randomUUID()}.fathom")!!
        made += uri
        if (bytes.isNotEmpty()) resolver.openOutputStream(uri, "wt")!!.use { it.write(bytes) }
        return uri
    }

    @Test fun anEarlierFileIsUnchangedAfterARefusedSaveAndAfterARestoredOne() {
        val uri = create(1, 2, 3)
        val document = chosen(uri) { resolver.openOutputStream(uri, "wt")!! }
        try { document.openForWriting(); fail("Expected NameTaken") } catch (error: DocumentFailure) { assertEquals("NameTaken", error.code) }
        document.discard()
        assertArrayEquals(byteArrayOf(1, 2, 3), resolver.openInputStream(uri)!!.use { it.readBytes() })
    }

    @Test fun aFailedOpenRemovesTheEmptyDocumentThePickerMade() {
        val uri = create()
        try { chosen(uri) { throw java.io.IOException("offline") }.openForWriting(); fail("Expected the failure") } catch (_: java.io.IOException) { }
        assertFalse(exists(uri))
    }
}
