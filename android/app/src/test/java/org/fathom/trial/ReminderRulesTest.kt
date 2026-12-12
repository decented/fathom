package org.fathom.trial

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class ReminderRulesTest {
    /** Only Android 12 and 12L (API 31 and 32) have a system page for the app's exact-alarm permission. Before, nothing is needed; from 33 the permission is granted at install and cannot be changed. */
    @Test fun theAlarmsAndRemindersPageExistsForTheAppOnlyOnApi31And32() {
        assertEquals(listOf(false, false, true, true, false, false, false), listOf(26, 30, 31, 32, 33, 34, 36).map { ReminderRules.exactAlarmSettingApplies(it) })
    }

    /** A reminder's own notification starts the app with ACTION_MAIN. A `fathom://` link, which any web page can send with an `intent:` address, is ACTION_VIEW and carries extras of the sender's choosing: it may bring the app back and nothing more (14 §4; docs/m5-nip55.md). */
    @Test fun onlyTheAppsOwnStartMayNameAScreenToOpen() {
        assertEquals("/calendar", ReminderRules.openPathOf("android.intent.action.MAIN", "/calendar"))
        assertNull(ReminderRules.openPathOf("android.intent.action.MAIN", null))
        assertNull(ReminderRules.openPathOf("android.intent.action.VIEW", "/settings"))
        assertNull(ReminderRules.openPathOf(null, "/settings"))
        assertNull(ReminderRules.openPathOf("android.intent.action.SEND", "/settings"))
    }

    @Test fun bothWaysInToThePluginGoThroughThatRule() {
        val plugin = listOf(File("src/main/java/org/fathom/trial/FathomRemindersPlugin.kt"), File("app/src/main/java/org/fathom/trial/FathomRemindersPlugin.kt")).first { it.exists() }.readText()
        assertEquals("at start and on a new intent", 2, Regex("ReminderRules\\.openPathOf\\(").findAll(plugin).count())
        assertTrue(plugin.contains("handleOnNewIntent"))
        assertFalse("nothing offers the extra as it came", Regex("open\\.offer\\((activity|intent)").containsMatchIn(plugin))
    }
}
