package org.fathom.trial

import android.net.Uri
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.File

/** A photo taken in Fathom is written by the camera app in the clear (spec 05 §4, 14 §3 `Capture`): it goes to the app's private cache, never shared storage, and does not outlive the page's reading of it. */
@RunWith(RobolectricTestRunner::class)
@Config(manifest = Config.NONE, sdk = [26, 35])
class PhotoCaptureTest {
    @get:Rule val folder = TemporaryFolder()
    private lateinit var cache: File
    private lateinit var pictures: File
    private lateinit var photos: CameraPhotos
    private val host = Host()
    private lateinit var capture: PhotoCapture

    /** The activity's side: the permission, its question and the camera app. */
    private class Host : PhotoCapture.Host {
        var allowed = true
        var asked = 0
        var camera = true
        var file: File? = null
        override fun mayUseCamera() = allowed
        override fun askForCamera() { asked++ }
        override fun openCamera(file: File): Uri? = if (camera) { this.file = file; Uri.fromFile(file) } else null
    }
    /** WebView's callback: a second answer throws there. */
    private inner class Answer {
        val given = mutableListOf<Uri?>()
        var pickers = 0
        fun start() = capture.start({ given += it }, { pickers++ })
        val count get() = given.size + pickers
    }

    @Before fun setUp() {
        cache = folder.newFolder("cache"); pictures = folder.newFolder("Pictures")
        photos = CameraPhotos(cache) { pictures }
        capture = PhotoCapture(photos, host)
    }
    private fun left() = File(cache, "camera").listFiles().orEmpty().toList()

    @Test fun thePhotoIsWrittenInThePrivateCacheAndStaysUntilThePageHasReadIt() {
        val answer = Answer().apply { start() }
        val file = host.file!!
        assertEquals(File(cache, "camera"), file.parentFile)
        assertTrue("shared storage is not used", pictures.listFiles()!!.isEmpty())
        file.writeBytes(byteArrayOf(1, 2, 3))
        capture.cameraReturned(true)
        assertEquals(listOf<Uri?>(Uri.fromFile(file)), answer.given); assertTrue("the page still has to read it", file.exists())
        photos.clear()
        assertTrue(left().isEmpty())
    }

    @Test fun aCancelledOrEmptyCaptureIsDeletedAtOnceAndAnsweredWithNothing() {
        for (ok in listOf(false, true)) {
            val answer = Answer().apply { start() }
            if (!ok) host.file!!.writeBytes(byteArrayOf(1))
            capture.cameraReturned(ok)
            assertEquals(listOf<Uri?>(null), answer.given); assertEquals(0, answer.pickers)
            assertTrue("ok=$ok", left().isEmpty())
        }
    }

    @Test fun noCameraAppFallsBackToThePickerWhichAnswersInstead() {
        host.camera = false
        val answer = Answer().apply { start() }
        assertEquals(1, answer.pickers); assertTrue(answer.given.isEmpty()); assertTrue(left().isEmpty())
        host.camera = true
        assertEquals("the next capture may begin", 0, Answer().apply { start() }.count)
    }

    @Test fun thePermissionIsAskedForAndARefusalIsAnsweredWithNothing() {
        host.allowed = false
        val refused = Answer().apply { start() }
        assertEquals(1, host.asked); assertNull(host.file); assertEquals(0, refused.count)
        capture.permissionAnswered()
        assertEquals(listOf<Uri?>(null), refused.given); assertNull(host.file)
        val allowed = Answer().apply { start() }
        host.allowed = true
        capture.permissionAnswered()
        host.file!!.writeBytes(byteArrayOf(1))
        capture.cameraReturned(true)
        assertEquals(1, allowed.count); assertEquals(1, refused.count)
    }

    @Test fun aNewPageAnswersTheOldRequestOnceAndItsPhotoIsDeletedWhenTheCameraReturns() {
        val answer = Answer().apply { start() }
        val file = host.file!!
        capture.pageStarted(); photos.sweep()
        assertEquals(listOf<Uri?>(null), answer.given); assertTrue("the camera is still writing it", file.exists())
        file.writeBytes(byteArrayOf(1))
        capture.cameraReturned(true)
        assertEquals(1, answer.count); assertTrue(left().isEmpty())
        // The same while the permission is being asked for: the camera does not open for a page that has gone.
        host.allowed = false; host.file = null
        val asking = Answer().apply { start() }
        capture.pageStarted(); host.allowed = true; capture.permissionAnswered()
        assertEquals(listOf<Uri?>(null), asking.given); assertNull(host.file)
        assertEquals(0, Answer().apply { start() }.count)
    }

    @Test fun aSecondRequestWhileTheCameraIsOpenIsRefusedAndTheFirstGoesOn() {
        val first = Answer().apply { start() }
        host.file!!.writeBytes(byteArrayOf(1))
        val second = Answer().apply { start() }
        assertEquals(listOf<Uri?>(null), second.given)
        capture.cameraReturned(true)
        assertEquals(1, first.count); assertEquals(1, left().size)
    }

    @Test fun aPhotoThatReturnsToARestartedAppIsDeleted() {
        File(cache, "camera").mkdirs(); File(cache, "camera/photo-1.jpg").writeBytes(byteArrayOf(1))
        capture.cameraReturned(true)
        assertTrue(left().isEmpty())
    }

    @Test fun theSweepRemovesWhatEarlierVersionsLeftAndNothingElse() {
        val old = listOf("JPEG_20261114_101112_123.jpg", "JPEG_20261115_101112_456.jpg").map { File(pictures, it).apply { writeBytes(byteArrayOf(1)) } }
        val other = File(pictures, "holiday.jpg").apply { writeBytes(byteArrayOf(1)) }
        File(cache, "camera").mkdirs(); File(cache, "camera/photo-1.jpg").writeBytes(byteArrayOf(1))
        val cached = File(cache, "elsewhere").apply { writeBytes(byteArrayOf(1)) }
        photos.sweep()
        assertTrue(old.none { it.exists() }); assertTrue(left().isEmpty()); assertTrue(other.exists() && cached.exists())
        CameraPhotos(cache) { null }.sweep()
    }

    @Test fun clearingWhileTheCameraIsOpenLeavesItsFile() {
        Answer().start()
        photos.clear(); photos.sweep()
        assertEquals(listOf(host.file), left())
    }

    @Test fun onlyThatFolderCanBeHandedToAnotherApp() {
        val paths = listOf(File("src/main/res/xml/file_paths.xml"), File("app/src/main/res/xml/file_paths.xml")).first { it.exists() }.readText()
        assertEquals(listOf("""<cache-path name="camera" path="camera/" />"""), Regex("<[a-z-]+-path [^>]*>").findAll(paths).map { it.value }.toList())
        assertFalse(paths.contains("external"))
    }
}
