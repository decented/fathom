package org.fathom.trial

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** The FathomScreen plugin takes exactly one boolean (docs/android-trial.md, "Recents and the screen"); anything else is refused, never read as true or false. */
class ScreenRulesTest {
    @Test fun aBooleanIsTakenAsIs() {
        assertEquals(true, ScreenRules.secureFrom(true))
        assertEquals(false, ScreenRules.secureFrom(false))
    }
    @Test fun anythingElseIsRefused() {
        for (value in listOf<Any?>(null, "true", "false", 1, 0, 1.0, org.json.JSONObject.NULL, listOf(true))) assertNull(value.toString(), ScreenRules.secureFrom(value))
    }
    @Test fun thePageOnlyAsksFromTheBundledOrigin() {
        assertEquals(true, ScreenRules.bundledOrigin("https://localhost/"))
        assertEquals(true, ScreenRules.bundledOrigin("https://localhost/settings"))
        for (url in listOf<String?>(null, "", "http://localhost/", "https://localhost.evil.example/", "https://evil.example/https://localhost/", "file:///")) assertEquals(url, false, ScreenRules.bundledOrigin(url))
    }
}
