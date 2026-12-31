package org.fathom.trial

import android.app.Activity
import android.content.ContentResolver
import android.content.Intent
import android.net.Uri
import android.provider.DocumentsContract
import android.provider.OpenableColumns
import android.os.ParcelFileDescriptor
import android.util.Base64
import android.util.Log
import androidx.activity.result.ActivityResult
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.ActivityCallback
import com.getcapacitor.annotation.CapacitorPlugin
import org.json.JSONObject
import java.io.OutputStream
import java.util.UUID
import java.util.concurrent.Callable
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

internal class DocumentFailure(val code: String) : Exception("File operation could not complete")
internal class DocumentWrite(val ticket: String, private val expected: Long, private val stream: OutputStream, private val discard: () -> Unit = {}) {
    private var offset = 0L
    private var closed = false
    var completed = false
        private set
    private var discarded = false
    fun append(at: Long, encoded: String) {
        if (closed || at != offset || encoded.length > 87384 || !Regex("[A-Za-z0-9+/]*={0,2}").matches(encoded)) throw DocumentFailure("InvalidInput")
        val bytes = Base64.decode(encoded, Base64.NO_WRAP)
        try {
            if (bytes.isEmpty() || bytes.size > 65536 || Base64.encodeToString(bytes, Base64.NO_WRAP) != encoded || bytes.size.toLong() > expected - offset) throw DocumentFailure("InvalidInput")
            stream.write(bytes); offset += bytes.size
        } finally { bytes.fill(0) }
    }
    fun finish() {
        if (closed || offset != expected) throw DocumentFailure("Incomplete")
        stream.flush(); close(); completed = true
    }
    fun close() { if (!closed) { closed = true; stream.close() } }
    /** A save that will not complete (abort, failure, page reload): close the stream, then delete what was written. Never deletes a completed save; deletes once. */
    fun abandon() {
        if (completed || discarded) return
        discarded = true
        try { close() } catch (_: Exception) { /* the first failure stays authoritative */ }
        discard()
    }
}

/** Best effort: a failed delete is logged (never the name), not thrown. */
internal fun deleteDocumentQuietly(resolver: ContentResolver, uri: Uri): Boolean {
    try {
        if (DocumentsContract.deleteDocument(resolver, uri)) return true
        Log.w("FathomFiles", "a partly written document was not removed")
    } catch (error: Exception) { Log.w("FathomFiles", "a partly written document was not removed: ${error.javaClass.simpleName}") }
    return false
}

/** What the document the picker gave back holds. EMPTY was seen by reading it; SAID_EMPTY is only the provider's word, for a document that cannot be read. */
internal enum class Holding { SOMETHING, EMPTY, SAID_EMPTY, UNKNOWN }

/** What the first byte read (-1 for none) shows. A pipe also ends when the provider fails before it sends anything, so its end tells only when it can carry the failure (the stream then throws). */
internal fun holdingFrom(first: Int, endTells: Boolean, said: Long?): Holding = when {
    first >= 0 -> Holding.SOMETHING
    endTells -> Holding.EMPTY
    said == 0L -> Holding.SAID_EMPTY
    else -> Holding.UNKNOWN
}

/** A provider may give no size, or say 0 for one it does not know yet, and may send a file through a pipe that has no length: so only a size above 0 is believed, and otherwise the document is opened
 * read only and its first byte asked for. Nothing here can change it. */
internal fun documentHolds(resolver: ContentResolver, uri: Uri): Holding {
    val said = try {
        resolver.query(uri, arrayOf(OpenableColumns.SIZE), null, null, null)?.use { cursor ->
            val column = cursor.getColumnIndex(OpenableColumns.SIZE)
            if (column >= 0 && cursor.moveToFirst() && !cursor.isNull(column)) cursor.getLong(column) else null
        }
    } catch (_: Exception) { null }
    if (said != null && said > 0) return Holding.SOMETHING
    return try {
        val file = resolver.openFileDescriptor(uri, "r") ?: throw DocumentFailure("FileFailure")
        val endTells = file.statSize >= 0 || file.canDetectErrors()
        holdingFrom(ParcelFileDescriptor.AutoCloseInputStream(file).use { it.read() }, endTells, said)
    } catch (_: Exception) { if (said == 0L) Holding.SAID_EMPTY else Holding.UNKNOWN }
}

private const val LOOK_LIMIT_MS = 20_000L

/** `look`, given up after `limitMs`: a provider that never answers must not hold up every later save. */
internal fun holdsWithin(limitMs: Long, look: () -> Holding): Holding {
    val worker = Executors.newSingleThreadExecutor()
    return try { worker.submit(Callable(look)).get(limitMs, TimeUnit.MILLISECONDS) } catch (_: Exception) { Holding.UNKNOWN } finally { worker.shutdownNow() }
}

/** The document the picker gave back. Usually it was made for this save and is empty, but the person may have picked a file that was there before: perhaps the family's only backup. Opening for
 * writing empties a document at once and a failed save deletes it, so one that holds something, or that nobody can say is empty, is refused before it is touched, and only one seen to be empty is ever
 * deleted. */
internal class ChosenDocument(look: () -> Holding, private val open: () -> OutputStream, private val delete: () -> Unit) {
    private val holds by lazy(look)
    fun openForWriting(): OutputStream {
        when (holds) {
            Holding.SOMETHING -> throw DocumentFailure("NameTaken")
            Holding.UNKNOWN -> throw DocumentFailure("PlaceUnknown")
            else -> Unit
        }
        return try { open() } catch (error: Exception) { discard(); throw error }
    }
    /** This save will not complete, or no page is left to write to it. */
    fun discard() { if (holds == Holding.EMPTY) delete() }
}

/** The one save in flight: `busy` from the start of the picker, `document` from the chosen place. */
internal class SaveSlot {
    val busy = AtomicBoolean(false)
    private var document: DocumentWrite? = null
    fun claim(): Boolean = busy.compareAndSet(false, true)
    fun release() { busy.set(false) }
    /** A document still here belongs to a save whose page has gone. */
    @Synchronized fun open(next: DocumentWrite) {
        document?.abandon()
        document = next
    }
    @Synchronized fun step(ticket: String?, ends: Boolean, body: (DocumentWrite) -> Unit) {
        val current = document
        if (current == null || ticket != current.ticket) throw DocumentFailure("NotSupported")
        try { body(current) } catch (error: Exception) { reset(); throw error }
        if (ends) { document = null; busy.set(false) }
    }
    @Synchronized fun reset() {
        val current = document; document = null
        try { current?.abandon() } finally { busy.set(false) }
    }
}

@CapacitorPlugin(name = "FathomFiles")
class FathomFilesPlugin : Plugin() {
    private val executor = Executors.newSingleThreadExecutor()
    private val slot = SaveSlot()

    /** A new page (a reload, renderer recovery) has no save in flight: close and delete the partly written document and free the slot. Called by FathomWebViewClient, because Capacitor
     * drops a page listener that a plugin adds while it loads. */
    fun pageStarted() {
        try { executor.execute { slot.reset() } } catch (_: RejectedExecutionException) { /* destroyed: handleOnDestroy resets */ }
    }
    private fun deleteQuietly(uri: Uri) { deleteDocumentQuietly(context.contentResolver, uri) }
    private fun integer(call: PluginCall, name: String): Long {
        val value = (call.data.get(name) as? Number)?.toDouble() ?: throw DocumentFailure("InvalidInput")
        if (!value.isFinite() || value < 0 || value > 9007199254740991.0 || value % 1.0 != 0.0) throw DocumentFailure("InvalidInput")
        return value.toLong()
    }
    private fun reject(call: PluginCall, error: Exception) {
        call.reject("File operation could not complete", (error as? DocumentFailure)?.code ?: "FileFailure")
    }
    @PluginMethod fun beginSave(call: PluginCall) {
        bridge.executeOnMainThread {
            if (bridge.webView.url?.startsWith("https://localhost/") != true || executor.isShutdown) {
                call.reject("File saving unavailable", "NotSupported")
                return@executeOnMainThread
            }
            try {
                val name = call.getString("name") ?: throw DocumentFailure("InvalidInput")
                val mime = call.getString("mime") ?: throw DocumentFailure("InvalidInput")
                integer(call, "size")
                if (!saveAllowed(name, mime)) throw DocumentFailure("InvalidInput")
                if (!slot.claim()) throw DocumentFailure("Busy")
                try {
                    val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                        .setType(mime).putExtra(Intent.EXTRA_TITLE, name)
                    startActivityForResult(call, intent, "saveSelected")
                } catch (error: Exception) { slot.release(); throw error }
            } catch (error: Exception) { reject(call, error) }
        }
    }
    @ActivityCallback private fun saveSelected(call: PluginCall?, result: ActivityResult) {
        val uri = if (result.resultCode == Activity.RESULT_OK) result.data?.data else null
        val chosen = uri?.let { picked ->
            ChosenDocument({ holdsWithin(LOOK_LIMIT_MS) { documentHolds(context.contentResolver, picked) } }, {
                ParcelFileDescriptor.AutoCloseOutputStream(context.contentResolver.openFileDescriptor(picked, "wt") ?: throw DocumentFailure("FileFailure"))
            }, { deleteQuietly(picked) })
        }
        // Android stopped the app while the picker was open: Capacitor restores the call, but the page that would write is gone, and the slot is not this call's to free.
        if (call == null || call.callbackId == PluginCall.CALLBACK_ID_DANGLING) {
            if (call == null) slot.release()
            if (chosen != null) executor.execute { chosen.discard() }
            return
        }
        if (uri == null || chosen == null) {
            slot.release(); call.resolve(JSObject().put("cancelled", true)); return
        }
        executor.execute {
            // A page that started while the picker was open freed the slot: this save has no page either.
            if (!slot.busy.get()) { chosen.discard(); reject(call, DocumentFailure("NotSupported")); return@execute }
            try {
                val size = integer(call, "size")
                val ticket = UUID.randomUUID().toString()
                slot.open(DocumentWrite(ticket, size, chosen.openForWriting()) { chosen.discard() })
                // Display metadata only: the URI remains native and all writes still use the opaque ticket.
                val name = readDocumentDisplayName {
                    context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
                        val column = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                        if (column >= 0 && cursor.moveToFirst()) cursor.getString(column) else null
                    }
                }
                call.resolve(JSObject().put("cancelled", false).put("ticket", ticket).put("name", name ?: JSONObject.NULL))
            } catch (error: Exception) { slot.reset(); reject(call, error) }
        }
    }
    private fun perform(call: PluginCall, ends: Boolean, body: (DocumentWrite) -> Unit) {
        executor.execute {
            try { slot.step(call.getString("ticket"), ends, body); call.resolve() }
            catch (error: Exception) { reject(call, error) }
        }
    }
    @PluginMethod fun write(call: PluginCall) = perform(call, false) { current ->
        current.append(integer(call, "offset"), call.getString("data") ?: throw DocumentFailure("InvalidInput"))
    }
    @PluginMethod fun finish(call: PluginCall) = perform(call, true) { current -> current.finish() }
    @PluginMethod fun abort(call: PluginCall) = perform(call, true) { current -> current.abandon() }
    override fun handleOnDestroy() {
        executor.execute { slot.reset() }
        executor.shutdown()
    }
}
