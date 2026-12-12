package org.fathom.trial

import android.content.Intent
import com.getcapacitor.JSObject
import com.getcapacitor.PluginCall
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

/** Exercise Android's activity and the Capacitor entry points with a simulated framework. */
@RunWith(RobolectricTestRunner::class)
@Config(manifest = Config.NONE, sdk = [35])
class CalendarShareActivityTest {
    private class Call(method: String, arguments: JSObject) :
        PluginCall(null, "FathomCapture", "test", method, arguments) {
        var response: JSObject? = null
        var failure: String? = null
        override fun resolve() { response = JSObject() }
        override fun resolve(data: JSObject) { response = data }
        override fun reject(message: String) { failure = message }
    }

    private fun readSharedText(mime: String, original: String) {
        val incoming = Intent(Intent.ACTION_SEND)
            .setType(mime)
            .putExtra(Intent.EXTRA_TEXT, original)
        val controller = Robolectric.buildActivity(CalendarShareActivity::class.java, incoming).create()
        val activity = controller.get()
        val opened = shadowOf(activity).nextStartedActivity
        assertTrue(activity.isFinishing)
        assertEquals(MainActivity::class.java.name, opened.component?.className)
        assertNull(opened.action)
        assertNull(opened.data)
        assertNull(opened.extras)
        controller.destroy()

        val plugin = FathomCapturePlugin()
        val session = JSObject().put("session", "reviewer")
        plugin.open(Call("open", session))
        val offer = Call("pending", session)
        plugin.pending(offer)
        val id = offer.response?.getString("id")
        assertNotNull(id)
        assertFalse(offer.response!!.has("text"))
        val args = JSObject().put("session", "reviewer").put("id", id)
        val review = Call("take", args)
        plugin.take(review)
        assertEquals(mime, review.response?.getString("mime"))
        assertEquals(original, review.response?.getString("text"))
        val again = Call("take", args)
        plugin.take(again)
        assertNotNull(again.failure)
        plugin.close(Call("close", session))
    }

    @Test fun aSharedPostOpensFathomAndIsReadOnceFromTheReviewingSession() {
        readSharedText("text/plain", "Art club on Friday at 3pm")
    }

    @Test fun aCalendarSharedAsTextReachesTheCalendarReader() {
        readSharedText("text/calendar", "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR")
    }
}
