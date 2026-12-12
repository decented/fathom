package org.fathom.trial

import android.os.SystemClock
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/** Spec 14 §2 in the real WebView: the shell serves the sync Worker entry with its exact policy, and the page's start rule (same URL, no redirect,
 * status 200, a JavaScript type, the exact policy) passes, so the module Worker starts. The probe repeats the checks of startSyncWorker
 * (src/lib/platform/browser/sync-worker-start.ts) with the same request options. Other paths keep Capacitor's plain answer. */
@RunWith(AndroidJUnit4::class)
class SyncWorkerHeaderTest {
    private val policy = "default-src 'none'; script-src 'self'; connect-src https: wss:; worker-src 'none'; object-src 'none'; base-uri 'none'"

    private fun evaluate(scenario: ActivityScenario<MainActivity>, script: String): String? {
        val answer = CountDownLatch(1); var result: String? = null
        scenario.onActivity { activity -> activity.getBridge().webView.evaluateJavascript(script) { value -> result = value; answer.countDown() } }
        assertTrue(answer.await(5, TimeUnit.SECONDS))
        return result
    }
    private fun ready(scenario: ActivityScenario<MainActivity>) {
        val deadline = SystemClock.elapsedRealtime() + 30000
        while (SystemClock.elapsedRealtime() < deadline) {
            if (evaluate(scenario, "location.origin === 'https://localhost' && document.readyState === 'complete'") == "true") return
            SystemClock.sleep(50)
        }
        fail("Bundled app did not load")
    }
    private fun execute(scenario: ActivityScenario<MainActivity>, body: String): JSONObject {
        evaluate(scenario, "globalThis.__fathomWorkerProbe=null;(async()=>{try{globalThis.__fathomWorkerProbe={ok:true,result:await(async()=>{$body})()};}catch(error){globalThis.__fathomWorkerProbe={ok:false,message:String(error&&error.message)};}})();true")
        val deadline = SystemClock.elapsedRealtime() + 30000
        while (SystemClock.elapsedRealtime() < deadline) {
            val result = evaluate(scenario, "globalThis.__fathomWorkerProbe")
            if (result != null && result != "null") {
                val value = JSONObject(result)
                assertTrue(value.toString(), value.getBoolean("ok"))
                return value.getJSONObject("result")
            }
            SystemClock.sleep(50)
        }
        throw AssertionError("The probe did not finish within 30 seconds")
    }

    @Test fun syncWorkerEntryCarriesItsExactPolicyAndStarts() {
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            ready(scenario)
            val result = execute(scenario, """
                const {entry}=await (await fetch('/sync-worker-hosting.json',{cache:'no-cache'})).json();
                const url=new URL(entry,location.href).href;
                const response=await fetch(url,{method:'GET',credentials:'omit',cache:'no-cache',redirect:'error',mode:'same-origin'});
                await response.body?.cancel();
                const other=await fetch('/sync-worker-hosting.json',{cache:'no-cache'});
                const page=await fetch('/',{cache:'no-cache'});
                const worker=new Worker(url,{type:'module',credentials:'omit',name:'fathom-sync'});
                const started=await new Promise(done=>{worker.addEventListener('error',event=>done('error '+(event.message||'')));setTimeout(()=>done('running'),2000);});
                worker.terminate();
                return {entry,status:response.status,redirected:response.redirected,sameUrl:response.url===url,type:response.type,
                  contentType:response.headers.get('content-type'),policy:response.headers.get('content-security-policy'),
                  corp:response.headers.get('cross-origin-resource-policy'),nosniff:response.headers.get('x-content-type-options'),
                  otherPolicy:other.headers.get('content-security-policy'),pagePolicy:page.headers.get('content-security-policy'),started};
            """.trimIndent())
            assertTrue(result.toString(), Regex("^/_app/immutable/workers/sync-worker-entry-[\\w-]+\\.js$").matches(result.getString("entry")))
            assertEquals(200, result.getInt("status"))
            assertFalse(result.getBoolean("redirected"))
            assertTrue(result.getBoolean("sameUrl"))
            assertEquals("basic", result.getString("type"))
            assertTrue(result.getString("contentType"), Regex("^(?:text|application)/javascript(?:\\s*;\\s*charset\\s*=\\s*(?:utf-8|\"utf-8\"))?$", RegexOption.IGNORE_CASE).matches(result.getString("contentType")))
            assertEquals(policy, result.getString("policy"))
            assertEquals("same-origin", result.getString("corp"))
            assertEquals("nosniff", result.getString("nosniff"))
            assertTrue(result.isNull("otherPolicy"))
            assertTrue(result.isNull("pagePolicy"))
            assertEquals("running", result.getString("started"))
        }
    }
}
