package org.fathom.trial

import android.os.SystemClock
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/** Runs the actual bundled JS and real bridge in a non-debuggable release too.
 * Result polling belongs only to the separate instrumentation APK.
 *
 * Precondition: a fresh install, or one whose app data was cleared. The test needs the bundled Welcome page, which the app shows only
 * while it holds no profile; on a phone that already has one it opens on that profile and `ready` fails with the message below.
 * The factory is built as the app builds it (src/lib/ui/shell/root.ts): with `biometricWords`, the strings the biometric prompt shows. This test never opens
 * that prompt. */
@RunWith(AndroidJUnit4::class)
class NativeWebViewTest {
    private fun ready(scenario: ActivityScenario<MainActivity>) {
        val deadline = SystemClock.elapsedRealtime() + 30000
        while (SystemClock.elapsedRealtime() < deadline) {
            val answer = CountDownLatch(1); var ready = false
            scenario.onActivity { activity ->
                activity.getBridge().webView.evaluateJavascript("location.origin === 'https://localhost' && document.querySelector('h1')?.textContent === 'Welcome to Fathom'") { value -> ready = value == "true"; answer.countDown() }
            }
            assertTrue(answer.await(5, TimeUnit.SECONDS))
            if (ready) return
            SystemClock.sleep(50)
        }
        fail("Bundled welcome did not become ready: this test needs a fresh install (clear the app's data first) because the app opens on a profile when one exists")
    }
    private fun execute(scenario: ActivityScenario<MainActivity>, body: String): JSONObject {
        scenario.onActivity { activity ->
            activity.getBridge().webView.evaluateJavascript("globalThis.__fathomNativeTestResult=null;(async()=>{try{const result=await(async()=>{$body})();globalThis.__fathomNativeTestResult={ok:true,result};}catch(error){globalThis.__fathomNativeTestResult={ok:false,name:error.name,message:error.message,stack:error.stack};}})();true", null)
        }
        val deadline = SystemClock.elapsedRealtime() + 30000
        while (SystemClock.elapsedRealtime() < deadline) {
            val answer = CountDownLatch(1); var result: String? = null
            scenario.onActivity { activity ->
                activity.getBridge().webView.evaluateJavascript("globalThis.__fathomNativeTestResult") { value -> result = value; answer.countDown() }
            }
            assertTrue(answer.await(5, TimeUnit.SECONDS))
            if (result != null && result != "null") {
                val value = JSONObject(result!!)
                assertTrue(value.toString(), value.getBoolean("ok"))
                return value.getJSONObject("result")
            }
            SystemClock.sleep(50)
        }
        throw AssertionError("Actual native JS did not finish within 30 seconds")
    }
    @Test fun bundledWebViewReopensProtectedValuesAfterRecreationOrSignedUpdate() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val assets = instrumentation.targetContext.assets
        val module = assets.list("public/_app/immutable/chunks")!!.single { name ->
            name.endsWith(".js") && assets.open("public/_app/immutable/chunks/$name").bufferedReader().use { it.readText().contains("FathomVault") }
        }
        val supplied = InstrumentationRegistry.getArguments().getString("profile")
        val profile = supplied ?: "android_recreate_" + UUID.randomUUID().toString().replace("-", "")
        assertTrue(Regex("[A-Za-z0-9_-]{1,64}").matches(profile))
        val prelude = """
            const {androidKeyStoreFactory}=await import('https://localhost/_app/immutable/chunks/$module');
            const locks={withLock:(name,body)=>navigator.locks.request(name,body),tryHold:name=>new Promise((resolve,reject)=>{let release;const held=new Promise(done=>release=done);navigator.locks.request(name,{ifAvailable:true},async lock=>{if(!lock){resolve(null);return;}resolve({release});await held;}).catch(reject);})};
            const key=androidKeyStoreFactory({biometricWords:()=>({title:"Confirm it's you",cancel:'Cancel'})})({profileId:'$profile',idb:indexedDB,locks});
        """.trimIndent()
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            ready(scenario)
            if (supplied == null) {
                execute(scenario, prelude + "if(!await key.unlockGrace())throw Error('Grace refused');await key.put('device',new Uint8Array([7,6,5]));await key.setPin('123456','pin');key.lock();return {created:true};")
                scenario.recreate(); ready(scenario)
            }
            val result = execute(scenario, prelude + """
                const protectedState=await key.keyState();
                const noGrace=!await key.unlockGrace(),wrongPin=!await key.unlockPin('654321'),opened=await key.unlockPin('123456');
                const bytes=Array.from(await key.get('device'));
                const workers=(await navigator.serviceWorker.getRegistrations()).length;
                await key.destroy();return {protectedState,noGrace,wrongPin,opened,bytes,workers};
            """.trimIndent())
            assertEquals("protected", result.getString("protectedState"))
            assertTrue(result.getBoolean("noGrace")); assertTrue(result.getBoolean("wrongPin")); assertTrue(result.getBoolean("opened"))
            assertEquals("[7,6,5]", result.getJSONArray("bytes").toString()); assertEquals(0, result.getInt("workers"))
        }
    }
}
