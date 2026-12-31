package org.fathom.trial

import android.os.CancellationSignal
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/** Reads a file another app shares, which may arrive slowly or never. The read has a thread of its own, so nothing else in Fathom waits for that app, and is given up after `limitMs`: the call is
 * answered first, then the stream is closed from the timer's thread, which frees a read that is waiting (cancelling alone does not). A thread still stuck in the other app is left behind and replaced. */
internal class SharedReader(private val limitMs: Long) {
    private var worker = Executors.newSingleThreadExecutor()
    private val timer = Executors.newSingleThreadScheduledExecutor()

    private class Job(private val done: (ByteArray?) -> Unit) {
        val signal = CancellationSignal()
        private val answered = AtomicBoolean(false)
        private var stream: InputStream? = null
        private var stopped = false
        /** False when it had its answer already. */
        fun answer(bytes: ByteArray?): Boolean = answered.compareAndSet(false, true).also { first -> if (first) done(bytes) }
        /** False when the limit passed while the file was being opened: the caller closes it. */
        @Synchronized fun hold(opened: InputStream): Boolean { if (!stopped) stream = opened; return !stopped }
        @Synchronized private fun stop(): InputStream? { stopped = true; return stream }
        /** False when the read had just ended: its thread is not stuck, and may be on the next one. */
        fun expire(): Boolean {
            if (!answer(null)) return false
            val open = stop()
            try { signal.cancel() } catch (_: Exception) { /* the provider's process has gone */ }
            try { open?.close() } catch (_: Exception) { /* nothing more to free */ }
            return true
        }
    }

    /** `done` is called once, off the caller's thread: the bytes, or null for a file that is missing, larger than `maximum`, unreadable or too slow. */
    @Synchronized fun read(maximum: Int, open: (CancellationSignal) -> InputStream?, done: (ByteArray?) -> Unit) {
        val job = Job(done)
        try {
            val expiry = timer.schedule({ if (job.expire()) replaceWorker() }, limitMs, TimeUnit.MILLISECONDS)
            worker.execute {
                val bytes = try { open(job.signal)?.use { if (job.hold(it)) readUpTo(it, maximum) else null } } catch (_: Exception) { null }
                expiry.cancel(false)
                job.answer(bytes)
            }
        } catch (_: RejectedExecutionException) { job.answer(null) }
    }
    private fun readUpTo(input: InputStream, maximum: Int): ByteArray? {
        val bytes = ByteArrayOutputStream()
        val buffer = ByteArray(32768)
        while (true) {
            val count = input.read(buffer)
            if (count < 0) return bytes.toByteArray()
            if (count == 0 || bytes.size() + count > maximum) return null
            bytes.write(buffer, 0, count)
        }
    }
    @Synchronized private fun replaceWorker() {
        val waiting = worker.shutdownNow()
        if (timer.isShutdown) return
        worker = Executors.newSingleThreadExecutor()
        waiting.forEach { worker.execute(it) }
    }
    @Synchronized fun close() { timer.shutdownNow(); worker.shutdownNow() }
}
