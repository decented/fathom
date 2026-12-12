package org.fathom.trial

import android.app.Activity
import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.os.Process
import android.os.SystemClock
import android.util.Base64
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.io.ByteArrayOutputStream
import java.util.UUID

/** A share stays in memory until a person chooses Review, closes the profile, or it expires. */
private object CalendarShareInbox {
    data class Share(val mime: String, val text: String?, val uri: Uri?)
    val slot = CalendarShareSlot<Share>(SystemClock::elapsedRealtime)
    private val handler = Handler(Looper.getMainLooper())
    private val expire = Runnable { slot.clear(); changed() }

    var onChange: (() -> Unit)? = null
    private fun changed() { onChange?.invoke() }

    @Suppress("DEPRECATION")
    fun receive(context: Context, intent: Intent): Uri? {
        val share = try {
            val mime = intent.type?.lowercase()
            val uri = intent.getParcelableExtra<Uri>(Intent.EXTRA_STREAM) ?: intent.clipData?.takeIf { it.itemCount == 1 }?.getItemAt(0)?.uri
            val calendarText = mime == "text/calendar" || mime == "application/ics"
            val text = if (uri == null && (mime == "text/plain" || calendarText)) {
                (intent.getCharSequenceExtra(Intent.EXTRA_TEXT) ?: intent.clipData?.takeIf { it.itemCount == 1 }?.getItemAt(0)?.text)
                    ?.takeIf { it.length in 1..(if (calendarText) 512 * 1024 else 100000) }?.toString()
            } else null
            val allowed = mime in setOf("text/plain", "text/calendar", "application/ics", "image/jpeg", "image/png", "image/webp")
            val readable = uri != null && uri.scheme == "content" && !uri.authority.isNullOrBlank() &&
                !uri.authority!!.contains('@') &&
                uri.authority != context.packageName + ".fileprovider" &&
                intent.flags and Intent.FLAG_GRANT_READ_URI_PERMISSION != 0 &&
                context.checkUriPermission(uri, Process.myPid(), Process.myUid(), Intent.FLAG_GRANT_READ_URI_PERMISSION) == PackageManager.PERMISSION_GRANTED
            if (allowed && (text != null || readable)) Share(mime!!, text, uri) else null
        } catch (_: RuntimeException) { null }
        if (share != null) slot.put(UUID.randomUUID().toString(), share) else slot.clear()
        handler.removeCallbacks(expire)
        if (share != null) handler.postDelayed(expire, 300000)
        changed()
        return share?.uri
    }
}

/** Only ACTION_SEND enters here. MainActivity receives no address, text or caller-controlled extras. */
class CalendarShareActivity : Activity() {
    override fun onCreate(state: android.os.Bundle?) {
        super.onCreate(state)
        if (state == null && intent.action == Intent.ACTION_SEND) {
            val uri = CalendarShareInbox.receive(this, intent)
            val open = Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            if (uri != null) {
                open.clipData = ClipData.newRawUri("calendar", uri)
                open.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            startActivity(open)
        }
        finish()
    }
}

@CapacitorPlugin(name = "FathomCapture")
class FathomCapturePlugin : Plugin() {
    override fun load() { CalendarShareInbox.onChange = { notifyListeners("changed", JSObject()) } }

    @PluginMethod
    fun open(call: PluginCall) {
        val token = call.getString("session") ?: return call.reject("Missing session")
        CalendarShareInbox.slot.open(token)
        call.resolve()
    }

    @PluginMethod
    fun close(call: PluginCall) {
        CalendarShareInbox.slot.close(call.getString("session"))
        call.resolve()
    }

    @PluginMethod
    fun pending(call: PluginCall) {
        val result = JSObject()
        CalendarShareInbox.slot.pending(call.getString("session"))?.let { result.put("id", it) }
        call.resolve(result)
    }

    @PluginMethod
    fun discard(call: PluginCall) {
        CalendarShareInbox.slot.take(call.getString("session"), call.getString("id"))
        call.resolve()
    }

    @PluginMethod
    fun take(call: PluginCall) {
        val share = CalendarShareInbox.slot.take(call.getString("session"), call.getString("id")) ?: return call.reject("Share expired")
        val result = JSObject().put("mime", share.mime)
        try {
            if (share.text != null) result.put("text", share.text)
            else {
                val limit = if (share.mime.startsWith("image/")) 8 * 1024 * 1024 else 512 * 1024
                val bytes = ByteArrayOutputStream()
                context.contentResolver.openInputStream(share.uri!!)?.use { input ->
                    val buffer = ByteArray(32768)
                    while (true) {
                        val count = input.read(buffer)
                        if (count < 0) break
                        if (count == 0 || bytes.size() + count > limit) throw IllegalArgumentException()
                        bytes.write(buffer, 0, count)
                    }
                } ?: throw IllegalArgumentException()
                result.put("bytes", Base64.encodeToString(bytes.toByteArray(), Base64.NO_WRAP))
            }
            call.resolve(result)
        } catch (_: Exception) { call.reject("Share unavailable") }
    }

    override fun handleOnDestroy() {
        CalendarShareInbox.onChange = null
        CalendarShareInbox.slot.clear()
    }
}
