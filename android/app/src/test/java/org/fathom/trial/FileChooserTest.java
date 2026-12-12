package org.fathom.trial;

import static org.junit.Assert.*;

import android.content.Intent;
import android.webkit.WebChromeClient.FileChooserParams;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;

/** Actual Android Intent objects, with a simulated framework; no camera or device result is claimed. */
@RunWith(RobolectricTestRunner.class)
@Config(manifest = Config.NONE, sdk = {26, 28, 35})
public class FileChooserTest {
    private static FileChooserParams pick(String[] accept, boolean capture, int mode) {
        return new FileChooserParams() {
            public int getMode() { return mode; }
            public String[] getAcceptTypes() { return accept; }
            public boolean isCaptureEnabled() { return capture; }
            public CharSequence getTitle() { return "Choose a TEST file"; }
            public String getFilenameHint() { return "TEST file"; }
            public Intent createIntent() { return new Intent(Intent.ACTION_GET_CONTENT).setType(accept[0]); }
        };
    }

    @Test public void photoImportUsesOpenableDocumentsAndKeepsMultipleSelection() {
        FileChooserParams original = pick(new String[] {"image/*"}, false, FileChooserParams.MODE_OPEN_MULTIPLE);
        FileChooserParams prepared = FathomWebChromeClient.documentPickerParams(original);
        Intent intent = prepared.createIntent();
        assertEquals(Intent.ACTION_OPEN_DOCUMENT, intent.getAction());
        assertTrue(intent.hasCategory(Intent.CATEGORY_OPENABLE));
        assertEquals("image/*", intent.getType());
        assertArrayEquals(new String[] {"image/*"}, prepared.getAcceptTypes());
        // Capacitor reads this mode and adds EXTRA_ALLOW_MULTIPLE to the launched intent.
        assertEquals(FileChooserParams.MODE_OPEN_MULTIPLE, prepared.getMode());
        assertEquals(original.getTitle(), prepared.getTitle());
        assertEquals(original.getFilenameHint(), prepared.getFilenameHint());
        assertFalse(prepared.isCaptureEnabled());
        assertNull(intent.getComponent());
        assertNull(intent.getPackage());
        assertEquals(0, intent.getFlags());
        // Original WebView parameters are not changed.
        assertEquals(Intent.ACTION_GET_CONTENT, original.createIntent().getAction());
    }

    @Test public void encryptedBackupRestoreStillAcceptsProviderOctetStreamFiles() {
        FileChooserParams prepared = FathomWebChromeClient.documentPickerParams(
            pick(new String[] {".fathom"}, false, FileChooserParams.MODE_OPEN));
        assertEquals(Intent.ACTION_OPEN_DOCUMENT, prepared.createIntent().getAction());
        assertTrue(prepared.createIntent().hasCategory(Intent.CATEGORY_OPENABLE));
        assertEquals("*/*", prepared.createIntent().getType());
        assertArrayEquals(new String[] {"*/*"}, prepared.getAcceptTypes());
        assertEquals(FileChooserParams.MODE_OPEN, prepared.getMode());
    }

    @Test public void evidenceFileCheckAcceptsFilesWhateverTypeTheProviderGivesThem() {
        FileChooserParams prepared = FathomWebChromeClient.documentPickerParams(
            pick(new String[] {".fathom-proof", ".fathom-proof.json", ".json", "application/json"}, false, FileChooserParams.MODE_OPEN));
        assertEquals(Intent.ACTION_OPEN_DOCUMENT, prepared.createIntent().getAction());
        assertEquals("*/*", prepared.createIntent().getType());
        assertArrayEquals(new String[] {"*/*"}, prepared.getAcceptTypes());
    }

    @Test public void cameraAndOtherPickerRequestsRetainCapacitorHandling() {
        FileChooserParams camera = pick(new String[] {"image/*"}, true, FileChooserParams.MODE_OPEN);
        FileChooserParams clips = pick(new String[] {"audio/*", "video/*"}, false, FileChooserParams.MODE_OPEN_MULTIPLE);
        FileChooserParams arbitrary = pick(new String[] {"*/*"}, false, FileChooserParams.MODE_OPEN);
        for (FileChooserParams params : new FileChooserParams[] {camera, clips, arbitrary}) {
            assertSame(params, FathomWebChromeClient.documentPickerParams(params));
            assertEquals(Intent.ACTION_GET_CONTENT, params.createIntent().getAction());
        }
        assertTrue(camera.isCaptureEnabled());
    }
}
