package org.fathom.trial

import android.content.Intent
import android.net.Uri
import android.util.Base64
import com.getcapacitor.JSObject
import com.getcapacitor.PluginCall
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.InputStream
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

/** Capacitor runs every plugin's methods on one thread, so an app that shares a file and then never sends it must not hold that thread: the key store, the signer and saving all wait behind it. */
@RunWith(RobolectricTestRunner::class)
@Config(manifest = Config.NONE, sdk = [35])
class SharedFileReadTest {
    private class Call(method: String, arguments: JSObject) : PluginCall(null, "FathomCapture", "test", method, arguments) {
        val answered = CountDownLatch(1)
        @Volatile var response: JSObject? = null
        @Volatile var failure: String? = null
        @Volatile var answers = 0
        override fun resolve() { response = JSObject(); answers++; answered.countDown() }
        override fun resolve(data: JSObject) { response = data; answers++; answered.countDown() }
        override fun reject(message: String) { failure = message; answers++; answered.countDown() }
        fun waited(): Boolean = answered.await(5, TimeUnit.SECONDS)
    }
    /** A stream whose app sends nothing until it is closed. */
    private class Silent : InputStream() {
        val closed = CountDownLatch(1)
        override fun read(): Int { closed.await(); throw java.io.IOException("closed") }
        override fun close() { closed.countDown() }
    }
    private val session = JSObject().put("session", "reviewer")
    private val plugin = FathomCapturePlugin().apply { reader = SharedReader(200) }

    @After fun tidy() { plugin.close(Call("close", session)); plugin.reader.close() }

    private fun shared(open: () -> InputStream?): Call {
        val incoming = Intent(Intent.ACTION_SEND).setType("image/png").addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            .putExtra(Intent.EXTRA_STREAM, Uri.parse("content://org.example.slow/poster.png"))
        Robolectric.buildActivity(CalendarShareActivity::class.java, incoming).create().destroy()
        plugin.open(Call("open", session))
        plugin.openShared = { _, _ -> open() }
        val offer = Call("pending", session).also { plugin.pending(it) }
        val id = offer.response?.getString("id")
        assertNotNull("the share is waiting", id)
        return Call("take", JSObject().put("session", "reviewer").put("id", id))
    }
    /** Calls `take` as Capacitor's thread would, and says whether that thread was free again at once. */
    private fun takeReturns(call: Call): Boolean {
        val back = CountDownLatch(1)
        thread(isDaemon = true) { plugin.take(call); back.countDown() }
        return back.await(2, TimeUnit.SECONDS)
    }

    @Test fun aSilentFileFreesTheCallerAtOnceAndIsGivenUpAtTheLimit() {
        val stream = Silent()
        val call = shared { stream }
        try {
            assertTrue("take must not wait for the other app", takeReturns(call))
            assertTrue("the call is answered at the limit", call.waited())
            assertEquals("Share unavailable", call.failure); assertNull(call.response)
            assertTrue("the stream is closed", stream.closed.await(5, TimeUnit.SECONDS))
        } finally { stream.close() }
        Thread.sleep(50)
        assertEquals("answered once", 1, call.answers)
    }

    @Test fun anAppThatNeverOpensItsFileDoesNotHoldUpTheNextShare() {
        val stuck = CountDownLatch(1)
        try {
            val first = shared { stuck.await(); null }
            assertTrue(takeReturns(first)); assertTrue(first.waited())
            assertEquals("Share unavailable", first.failure)
            val next = shared { byteArrayOf(1, 2, 3).inputStream() }
            assertTrue(takeReturns(next)); assertTrue(next.waited())
            assertEquals(Base64.encodeToString(byteArrayOf(1, 2, 3), Base64.NO_WRAP), next.response?.getString("bytes"))
        } finally { stuck.countDown() }
    }

    @Test fun aFileOverTheLimitOrMissingIsRefused() {
        for (open in listOf<() -> InputStream?>({ ByteArray(8 * 1024 * 1024 + 1).inputStream() }, { null }, { throw java.io.FileNotFoundException() })) {
            val call = shared(open)
            assertTrue(takeReturns(call)); assertTrue(call.waited())
            assertEquals("Share unavailable", call.failure)
        }
    }
}
