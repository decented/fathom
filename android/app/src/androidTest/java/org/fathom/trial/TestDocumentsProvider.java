package org.fathom.trial;

import android.database.Cursor;
import android.database.MatrixCursor;
import android.os.CancellationSignal;
import android.os.ParcelFileDescriptor;
import android.provider.DocumentsContract.Document;
import android.provider.DocumentsContract.Root;
import android.provider.DocumentsProvider;

import java.io.File;
import java.io.FileNotFoundException;

/**
 * A flat documents provider over the test app's cache, so a test can do what the picker's provider does for a save: create a document, open it for writing, delete it.
 * Plain Java on purpose: the manifest declares it in the test APK, so it runs in the test package's own process, which carries neither the app's classes nor the Kotlin runtime.
 */
public class TestDocumentsProvider extends DocumentsProvider {
    private static final String[] DEFAULT = {Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME, Document.COLUMN_MIME_TYPE, Document.COLUMN_FLAGS, Document.COLUMN_SIZE, Document.COLUMN_LAST_MODIFIED};
    private static final String[] DEFAULT_ROOT = {Root.COLUMN_ROOT_ID, Root.COLUMN_DOCUMENT_ID, Root.COLUMN_FLAGS, Root.COLUMN_TITLE, Root.COLUMN_ICON};

    private File dir() {
        File d = new File(getContext().getCacheDir(), "r704-documents");
        d.mkdirs();
        return d;
    }

    private File file(String id) throws FileNotFoundException {
        if (id.equals("root")) return dir();
        File f = new File(dir(), id);
        if (id.isEmpty() || id.equals(".") || id.equals("..") || id.indexOf('/') >= 0 || !f.exists()) throw new FileNotFoundException(id);
        return f;
    }

    private void row(MatrixCursor cursor, String id) throws FileNotFoundException {
        File f = file(id);
        boolean isRoot = id.equals("root");
        cursor.newRow().add(Document.COLUMN_DOCUMENT_ID, id).add(Document.COLUMN_DISPLAY_NAME, isRoot ? "root" : f.getName())
                .add(Document.COLUMN_MIME_TYPE, isRoot ? Document.MIME_TYPE_DIR : "application/octet-stream")
                .add(Document.COLUMN_FLAGS, isRoot ? Document.FLAG_DIR_SUPPORTS_CREATE : (Document.FLAG_SUPPORTS_DELETE | Document.FLAG_SUPPORTS_WRITE))
                .add(Document.COLUMN_SIZE, isRoot ? 0L : f.length()).add(Document.COLUMN_LAST_MODIFIED, f.lastModified());
    }

    @Override
    public boolean isChildDocument(String parentDocumentId, String documentId) {
        if (!"root".equals(parentDocumentId) || "root".equals(documentId)) return false;
        // Membership is a path property even after deletion. queryDocument then
        // reports FileNotFoundException, rather than mistaking deletion for an escape.
        return !documentId.isEmpty() && !documentId.equals(".") && !documentId.equals("..") && documentId.indexOf('/') < 0;
    }

    @Override
    public boolean onCreate() {
        return true;
    }

    @Override
    public Cursor queryRoots(String[] projection) {
        MatrixCursor c = new MatrixCursor(projection != null ? projection : DEFAULT_ROOT);
        c.newRow().add(Root.COLUMN_ROOT_ID, "root").add(Root.COLUMN_DOCUMENT_ID, "root").add(Root.COLUMN_FLAGS, Root.FLAG_SUPPORTS_CREATE)
                .add(Root.COLUMN_TITLE, "R7-04").add(Root.COLUMN_ICON, android.R.drawable.ic_menu_save);
        return c;
    }

    @Override
    public Cursor queryDocument(String documentId, String[] projection) throws FileNotFoundException {
        MatrixCursor c = new MatrixCursor(projection != null ? projection : DEFAULT);
        row(c, documentId);
        return c;
    }

    @Override
    public Cursor queryChildDocuments(String parentDocumentId, String[] projection, String sortOrder) throws FileNotFoundException {
        MatrixCursor c = new MatrixCursor(projection != null ? projection : DEFAULT);
        String[] names = dir().list();
        if (names != null) for (String name : names) row(c, name);
        return c;
    }

    @Override
    public ParcelFileDescriptor openDocument(String documentId, String mode, CancellationSignal signal) throws FileNotFoundException {
        return ParcelFileDescriptor.open(file(documentId), ParcelFileDescriptor.parseMode(mode));
    }

    @Override
    public String createDocument(String parentDocumentId, String mimeType, String displayName) throws FileNotFoundException {
        if (!parentDocumentId.equals("root") || displayName.isEmpty() || displayName.equals(".") || displayName.equals("..") || displayName.indexOf('/') >= 0) throw new IllegalArgumentException(displayName);
        try {
            new File(dir(), displayName).createNewFile();
        } catch (java.io.IOException e) {
            throw new FileNotFoundException(displayName);
        }
        return displayName;
    }

    @Override
    public void deleteDocument(String documentId) throws FileNotFoundException {
        if (!file(documentId).delete()) throw new FileNotFoundException(documentId);
    }
}
