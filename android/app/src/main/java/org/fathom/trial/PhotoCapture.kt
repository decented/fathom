package org.fathom.trial

import android.content.Context
import android.net.Uri
import android.os.Environment
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.io.File
import java.io.IOException
import java.util.concurrent.Executors

/** The originals the camera app writes for Fathom, in the clear and with their location: one folder in the app's private cache, the only one another app can be handed (res/xml/file_paths.xml).
 * The file the camera is writing now is never deleted here. `earlier`: where earlier versions left theirs. */
class CameraPhotos(cache: File, private val earlier: () -> File?) {
    private val folder = File(cache, "camera")
    private var taking: File? = null

    /** A new empty file for the camera to write. */
    @Synchronized fun begin(): File {
        folder.mkdirs()
        return File.createTempFile("photo-", ".jpg", folder).also { taking = it }
    }
    /** The camera has written `file`; the page reads it next. */
    @Synchronized fun taken(file: File) { if (file == taking) taking = null }
    @Synchronized fun discard(file: File) { if (file == taking) taking = null; file.delete() }
    @Synchronized fun clear() { folder.listFiles()?.forEach { if (it != taking) it.delete() } }
    fun sweep() {
        clear()
        earlier()?.listFiles { _, name -> name.startsWith("JPEG_") && name.endsWith(".jpg") }?.forEach { it.delete() }
    }

    companion object {
        fun of(context: Context) = CameraPhotos(context.cacheDir) { context.getExternalFilesDir(Environment.DIRECTORY_PICTURES) }
    }
}

/** One still photo at a time, from the page's request to its answer: the camera permission, the camera app, then the photo or nothing. WebView's callback must be answered exactly once on
 * every path (it throws on a second answer, and an unanswered one blocks the page's next request). Kept apart from the activity so the rules run in JVM tests (PhotoCaptureTest); main thread only. */
class PhotoCapture(private val photos: CameraPhotos, private val host: Host) {
    interface Host {
        fun mayUseCamera(): Boolean
        /** Answered by [permissionAnswered]. */
        fun askForCamera()
        /** Opens the camera app on `file`, answered by [cameraReturned], and gives the file's address; null when no camera app could be opened. */
        fun openCamera(file: File): Uri?
    }
    private class Request(val answer: (Uri?) -> Unit, val picker: () -> Unit) {
        var file: File? = null
        var uri: Uri? = null
        /** The page that asked has gone and has been answered. */
        var gone = false
    }
    private var request: Request? = null

    /** `picker` stands in when there is no camera app, and then answers the page itself. */
    fun start(answer: (Uri?) -> Unit, picker: () -> Unit) {
        if (request != null) { answer(null); return }
        val next = Request(answer, picker)
        request = next
        if (host.mayUseCamera()) open(next) else host.askForCamera()
    }

    fun permissionAnswered() {
        val current = request ?: return
        when {
            current.file != null -> return
            current.gone -> request = null
            host.mayUseCamera() -> open(current)
            else -> { request = null; current.answer(null) }
        }
    }

    private fun open(current: Request) {
        val file = try { photos.begin() } catch (_: IOException) { null }
        val uri = file?.let { host.openCamera(it) }
        if (file == null || uri == null) {
            file?.let { photos.discard(it) }
            request = null
            current.picker()
            return
        }
        current.file = file
        current.uri = uri
    }

    fun cameraReturned(ok: Boolean) {
        val current = request
        val file = current?.file
        // The app was restarted while the camera was open: no page is waiting for the photo.
        if (current == null || file == null) { photos.sweep(); return }
        request = null
        if (ok && !current.gone && file.length() > 0) {
            photos.taken(file)
            current.answer(current.uri)
        } else {
            photos.discard(file)
            if (!current.gone) current.answer(null)
        }
    }

    /** The page that asked is gone (a reload, a renderer that was stopped): answer it now, and delete the photo when the camera returns. */
    fun pageStarted() {
        val current = request ?: return
        if (current.gone) return
        current.gone = true
        current.answer(null)
    }
}

/** Deletes the camera's originals (spec 14 §3 `Capture`): when the app starts, when a page starts, and when the page says it has finished reading one. */
@CapacitorPlugin(name = "FathomCamera")
class FathomCameraPlugin : Plugin() {
    private val executor = Executors.newSingleThreadExecutor()
    lateinit var photos: CameraPhotos
        private set
    /** Set by FathomWebChromeClient. */
    var capture: PhotoCapture? = null

    override fun load() {
        photos = CameraPhotos.of(context)
        executor.execute { photos.sweep() }
    }
    /** Called by FathomWebViewClient, on the main thread. */
    fun pageStarted() {
        capture?.pageStarted()
        if (!executor.isShutdown) executor.execute { photos.sweep() }
    }
    /** Takes no path: it clears the one folder. */
    @PluginMethod fun clear(call: PluginCall) {
        photos.clear()
        call.resolve()
    }
    override fun handleOnDestroy() { executor.shutdown() }
}
