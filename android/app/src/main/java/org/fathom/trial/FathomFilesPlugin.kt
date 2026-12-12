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
import android.webkit.WebView
import androidx.activity.result.ActivityResult
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.WebViewListener
import com.getcapacitor.annotation.ActivityCallback
import com.getcapacitor.annotation.CapacitorPlugin
import org.json.JSONObject
import java.io.OutputStream
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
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

/** The one save in flight: `busy` from the start of the picker, `document` from the chosen place. */
internal class SaveSlot {
    val busy = AtomicBoolean(false)
    private var document: DocumentWrite? = null
    fun claim(): Boolean = busy.compareAndSet(false, true)
    fun release() { busy.set(false) }
    @Synchronized fun open(next: DocumentWrite) { document = next }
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

    /** A new page (a reload, renderer recovery) has no save in flight: close and delete the partly written document and free the slot. */
    override fun load() {
        bridge.addWebViewListener(object : WebViewListener() {
            override fun onPageStarted(webView: WebView) {
                try { executor.execute { slot.reset() } } catch (_: RejectedExecutionException) { /* destroyed: handleOnDestroy resets */ }
            }
        })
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
        if (call == null) { slot.release(); uri?.let { executor.execute { deleteQuietly(it) } }; return }
        if (uri == null) {
            slot.release(); call.resolve(JSObject().put("cancelled", true)); return
        }
        executor.execute {
            try {
                val size = integer(call, "size")
                val descriptor = context.contentResolver.openFileDescriptor(uri, "wt") ?: throw DocumentFailure("FileFailure")
                val ticket = UUID.randomUUID().toString()
                slot.open(DocumentWrite(ticket, size, ParcelFileDescriptor.AutoCloseOutputStream(descriptor)) { deleteQuietly(uri) })
                // Display metadata only: the URI remains native and all writes still use the opaque ticket.
                val name = readDocumentDisplayName {
                    context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
                        val column = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                        if (column >= 0 && cursor.moveToFirst()) cursor.getString(column) else null
                    }
                }
                call.resolve(JSObject().put("cancelled", false).put("ticket", ticket).put("name", name ?: JSONObject.NULL))
            } catch (error: Exception) { slot.release(); deleteQuietly(uri); reject(call, error) }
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
