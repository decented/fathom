package org.fathom.trial

import org.junit.Assert.assertTrue
import org.junit.Test
import org.w3c.dom.Element
import java.io.File
import javax.xml.parsers.DocumentBuilderFactory

/** The stored reminder list lives in the app's private files and must never reach a cloud backup or a device transfer (spec 14 §4; docs/m5-android-reminders.md). */
class BackupExclusionTest {
    private fun module(path: String): File = listOf(File("src/main/$path"), File("app/src/main/$path")).first { it.exists() }
    /** The domains a section excludes whole (path "."). */
    private fun excluded(file: File, section: String): Set<String> {
        val root = DocumentBuilderFactory.newInstance().newDocumentBuilder().parse(file).getElementsByTagName(section).item(0) as Element
        val nodes = root.getElementsByTagName("exclude")
        return (0 until nodes.length).map { nodes.item(it) as Element }.filter { it.getAttribute("path") == "." }.map { it.getAttribute("domain") }.toSet()
    }
    @Test fun appBackupIsOffAndEveryDomainIsExcluded() {
        val manifest = module("AndroidManifest.xml").readText()
        assertTrue(manifest.contains("android:allowBackup=\"false\""))
        val needed = setOf("file", "sharedpref", "root")
        for (section in listOf("cloud-backup", "device-transfer")) assertTrue("$section must exclude files and shared preferences", excluded(module("res/xml/data_extraction_rules.xml"), section).containsAll(needed))
        assertTrue(excluded(module("res/xml/backup_rules.xml"), "full-backup-content").containsAll(needed))
    }
    @Test fun theManifestAsksForWhatRemindersNeedAndNoMore() {
        val manifest = module("AndroidManifest.xml").readText().replace(Regex("<!--.*?-->", RegexOption.DOT_MATCHES_ALL), "")
        for (permission in listOf("POST_NOTIFICATIONS", "RECEIVE_BOOT_COMPLETED")) assertTrue(permission, manifest.contains("android.permission.$permission\""))
        assertTrue("Android 13 and later: reminders are a calendar's event notifications, so the permission is granted at install", Regex("<uses-permission android:name=\"android.permission.USE_EXACT_ALARM\"\\s*/>").containsMatchIn(manifest))
        assertTrue("only one of the two permissions on a device: the user-granted one stops at Android 12L (32)", Regex("<uses-permission android:name=\"android.permission.SCHEDULE_EXACT_ALARM\"\\s+android:maxSdkVersion=\"32\"\\s*/>").containsMatchIn(manifest))
        assertTrue("SCHEDULE_EXACT_ALARM must not be declared without the limit", Regex("android.permission.SCHEDULE_EXACT_ALARM\"\\s*/>").find(manifest) == null)
        assertTrue(manifest.contains("android:name=\".ReminderReceiver\" android:exported=\"false\""))
    }
}
