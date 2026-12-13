package org.fathom.trial

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.w3c.dom.Element
import java.io.File
import javax.xml.parsers.DocumentBuilderFactory

/** What the signer needs of the manifest and the build, read from the files (spec 14 §4; docs/m5-nip55.md). Merged-manifest behaviour on a phone is owed to the trial. */
class SignerManifestTest {
    private val android = "http://schemas.android.com/apk/res/android"
    private fun source(path: String): File = listOf(File("src/$path"), File("app/src/$path")).first { it.exists() }
    private fun manifest(variant: String): Element = DocumentBuilderFactory.newInstance().apply { isNamespaceAware = true }.newDocumentBuilder().parse(source("$variant/AndroidManifest.xml")).documentElement
    private fun Element.children(tag: String): List<Element> = (0 until childNodes.length).map { childNodes.item(it) }.filterIsInstance<Element>().filter { it.tagName == tag }
    private fun Element.name(): String = getAttributeNS(android, "name")
    private fun queried(variant: String): List<String> = manifest(variant).children("queries").flatMap { it.children("package") }.map { it.name() }
    private fun mainActivity(): Element = manifest("main").children("application").single().children("activity").single { it.name() == ".MainActivity" }
    private fun build(): String = listOf(File("build.gradle"), File("app/build.gradle")).first { it.exists() }.readText()

    @Test fun thePublishedSignerIsVisibleToTheAppAndNoOtherIs() {
        // Android 11 and later hide other packages: without this the signer reads as not installed.
        assertEquals(listOf(SignerPins.PACKAGE), queried("main"))
    }

    @Test fun theDebugSignerIsVisibleOnlyToDebugBuilds() {
        assertEquals(listOf("app.mysignet.debug"), queried("debug"))
        assertFalse(queried("main").contains("app.mysignet.debug"))
    }

    @Test fun theFixtureAddsOnlyItsExplicitPackageQueries() {
        assertEquals(listOf("app.mysignet.debug", "app.mysignet.fathomfixture"), queried("fathomFixture"))
        assertFalse(queried("main").contains("app.mysignet.fathomfixture"))
        assertFalse(queried("debug").contains("app.mysignet.fathomfixture"))
        val fixture = manifest("fathomFixture")
        val tags = (0 until fixture.childNodes.length).map { fixture.childNodes.item(it) }.filterIsInstance<Element>().map { it.tagName }
        assertEquals(listOf("queries"), tags)
        assertTrue(fixture.children("application").isEmpty())
    }

    @Test fun theFixtureHasOnlyItsOwnAppAndActivityLabels() {
        val resources = DocumentBuilderFactory.newInstance().newDocumentBuilder().parse(source("fathomFixture/res/values/strings.xml")).documentElement
        val labels = resources.children("string").associate { it.getAttribute("name") to it.textContent }
        assertEquals(mapOf("app_name" to "Fathom (Signet fixture)", "title_activity_main" to "Fathom (Signet fixture)"), labels)
        assertEquals(2, resources.children("string").size)
    }

    @Test fun theExplicitFixtureBuildCopiesDebugWithoutChangingReleaseOrAddingASourceSetRedirect() {
        val build = build()
        val fixture = build.substringAfter("fathomFixture {").substringBefore("}").lineSequence().map { it.trim() }.filter { it.isNotEmpty() }.toList()
        assertEquals(listOf("initWith debug", "applicationIdSuffix \".fathomfixture\"", "matchingFallbacks = ['debug']"), fixture)
        assertFalse(build.contains("sourceSets.fathomFixture"))
        assertFalse(build.contains("sourceSets['fathomFixture']"))
        assertFalse(build.contains("sourceSets[\"fathomFixture\"]"))
        assertFalse(build.substringAfter("release {").substringBefore("}").contains("fathomFixture"))
    }

    @Test fun theCompiledVariantKeepsItsOwnApplicationIdDebugStatusAndCanonicalPinFirst() {
        // This runs for every unit-test variant. It supplies compiled evidence only for the variant actually executed.
        val variants = mapOf("debug" to ("org.decented.fathom.debug" to true), "release" to ("org.decented.fathom" to false), "fathomFixture" to ("org.decented.fathom.fathomfixture" to true), "fathomRecovery" to ("org.decented.fathom.recoveryfixture" to true))
        val expected = variants[BuildConfig.BUILD_TYPE] ?: error("Unexpected build type: ${BuildConfig.BUILD_TYPE}")
        assertEquals(expected.first, BuildConfig.APPLICATION_ID)
        assertEquals(expected.second, BuildConfig.DEBUG)
        val pins = SignerPins.forBuild(BuildConfig.DEBUG, BuildConfig.FATHOM_DEBUG_SIGNER)
        assertEquals(SignerPins.PACKAGE to SignerPins.RELEASE_CERT_SHA256, pins.entries.first().let { it.key to it.value })
        val configured = Regex("^([a-z][a-z0-9_]*(?:\\.[a-z][a-z0-9_]*)+):([0-9a-f]{64})$").matchEntire(BuildConfig.FATHOM_DEBUG_SIGNER)
        val expectedPins = linkedMapOf(SignerPins.PACKAGE to SignerPins.RELEASE_CERT_SHA256)
        if (BuildConfig.DEBUG && configured != null) expectedPins.putIfAbsent(configured.groupValues[1], configured.groupValues[2])
        assertEquals(expectedPins, pins)
    }

    @Test fun fathomLinksOpenTheAppAndNothingElseIsClaimed() {
        val filters = mainActivity().children("intent-filter").filter { f -> f.children("data").isNotEmpty() }
        assertEquals("one filter with data: the fathom scheme", 1, filters.size)
        val filter = filters.single()
        assertEquals(listOf("fathom"), filter.children("data").map { it.getAttributeNS(android, "scheme") })
        assertEquals(listOf(""), filter.children("data").map { it.getAttributeNS(android, "host") })
        assertEquals(listOf("android.intent.action.VIEW"), filter.children("action").map { it.name() })
        assertEquals(setOf("android.intent.category.DEFAULT", "android.intent.category.BROWSABLE"), filter.children("category").map { it.name() }.toSet())
        // Fathom is a client: it registers no signer scheme of its own, and has no verified links.
        assertFalse(filter.hasAttributeNS(android, "autoVerify"))
    }

    @Test fun calendarSharesHaveTheirOwnMimeOnlyActivity() {
        val activity = manifest("main").children("application").single().children("activity").single { it.name() == ".CalendarShareActivity" }
        assertEquals("true", activity.getAttributeNS(android, "noHistory"))
        val filter = activity.children("intent-filter").single()
        assertEquals(listOf("android.intent.action.SEND"), filter.children("action").map { it.name() })
        assertEquals(listOf("android.intent.category.DEFAULT"), filter.children("category").map { it.name() })
        assertEquals(setOf("text/plain", "text/calendar", "application/ics", "image/jpeg", "image/png", "image/webp"),
            filter.children("data").map { it.getAttributeNS(android, "mimeType") }.toSet())
    }

    @Test fun aFathomLinkReturnsToTheOneRunningApp() {
        assertEquals("singleTask", mainActivity().getAttributeNS(android, "launchMode"))
        assertFalse("the page never reads a link: nothing from outside loads into the webview (14 §4)", source("main/java/org/fathom/trial/MainActivity.java").readText().contains("getIntent"))
    }

    @Test fun theDebugSignerSettingCannotReachARelease() {
        val build = build()
        val release = build.substringAfter("release {").substringBefore("}")
        assertTrue(release.contains("buildConfigField 'String', 'FATHOM_DEBUG_SIGNER', '\"\"'"))
        assertFalse(release.contains("fathomDebugSigner"))
        val debug = build.substringAfter("debug {").substringBefore("release {")
        assertTrue(debug.contains("fathomDebugSigner"))
    }

    @Test fun whatTheBuildGaveThisVariantMatchesItsType() {
        // Run with `-PfathomDebugSigner=...` on both variants: :app:testReleaseUnitTest proves a release build takes nothing whatever it is told.
        if (!BuildConfig.DEBUG) assertEquals("", BuildConfig.FATHOM_DEBUG_SIGNER)
        val pins = SignerPins.forBuild(BuildConfig.DEBUG, BuildConfig.FATHOM_DEBUG_SIGNER)
        if (!BuildConfig.DEBUG) assertEquals(mapOf(SignerPins.PACKAGE to SignerPins.RELEASE_CERT_SHA256), pins)
    }

    @Test fun thePluginKeepsNothingAtRest() {
        val plugin = source("main/java/org/fathom/trial/FathomSignerPlugin.kt").readText()
        val engine = source("main/java/org/fathom/trial/Nip55Engine.kt").readText()
        for (text in listOf(plugin, engine)) for (store in listOf("SharedPreferences", "openFileOutput", "getFilesDir", "filesDir", "File(", "SQLite", "saveCall", "setKeepAlive"))
            assertFalse(store, text.contains(store))
        // Capacitor writes a started call's options into the saved instance state, so a template or a plaintext would leave memory.
        assertFalse(plugin.contains("startActivityForResult(call"))
        assertFalse(plugin.contains("ActivityCallback"))
    }

    @Test fun thePluginIsRegistered() {
        assertTrue(source("main/java/org/fathom/trial/MainActivity.java").readText().contains("registerPlugin(FathomSignerPlugin.class)"))
    }
}
