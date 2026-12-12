package org.fathom.trial

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The NIP-55 client's rules on the JVM, with a fake phone (spec 01 §2, 14 §3 and §4; docs/m5-nip55.md). Local test with fakes: what My Signet does is taken from reading its source at main 49e30cc, and the Pixel trial is owed. */
class Nip55EngineTest {
    private val pkg = SignerPins.PACKAGE
    private val pin = SignerPins.RELEASE_CERT_SHA256
    private val key = "cd".repeat(32)
    private val peer = "ab".repeat(32)

    private inner class Phone : SignerHost {
        var signers: Map<String, List<String>> = mapOf(pkg to listOf(pin))
        var owner: (String) -> String? = { it.substringBeforeLast('.') }
        var isVisible = true
        var startFails = false
        var clock = 0L
        val queries = mutableListOf<Pair<SignerRequest, (ProviderAnswer) -> Unit>>()
        val intents = mutableListOf<SignerRequest>()
        val timers = mutableListOf<Pair<Long, () -> Unit>>()

        override fun signersOf(pkg: String) = signers[pkg]
        override fun providerOwner(authority: String) = owner(authority)
        override fun query(pkg: String, request: SignerRequest, done: (ProviderAnswer) -> Unit) { queries += request to done }
        override fun visible() = isVisible
        override fun startIntent(pkg: String, request: SignerRequest) { if (startFails) throw IllegalStateException("no"); intents += request }
        override fun after(ms: Long, work: () -> Unit): () -> Unit {
            val entry = (clock + ms) to work
            timers += entry
            return { timers.remove(entry) }
        }
        override fun now() = clock
        fun advance(ms: Long) {
            clock += ms
            for (entry in timers.filter { it.first <= clock }) if (timers.remove(entry)) entry.second()
        }
    }

    private val phone = Phone()
    private val engine = Nip55Engine(phone, SignerPins.forBuild(false, ""))
    private val outcomes = mutableMapOf<String, MutableList<SignerOutcome>>()

    private fun sign(id: String = "a1", asked: Boolean = false) = SignerRequest(id, "sign_event", "{}", null, key, null, asked)
    private fun publicKey(id: String = "b1") = SignerRequest(id, "get_public_key", null, null, null, "[]", true)
    private fun ask(request: SignerRequest) = engine.request(request) { outcomes.getOrPut(request.id) { mutableListOf() } += it }
    private fun only(id: String) = outcomes[id]!!.single()
    private fun code(id: String) = (only(id) as SignerOutcome.Failed).code
    private fun ok(id: String, result: String? = "sig", event: String? = "{}") = IntentResult(true, true, id, false, result, event, pkg)
    private fun refused(id: String) = IntentResult(false, true, id, true, null, null, null)
    private val killed = IntentResult(false, false, null, false, null, null, null)

    // ---- which signer is trusted

    @Test fun thePublishedSignerIsTrusted() {
        assertEquals(SignerTrust.OK to pkg, SignerPins.judge(SignerPins.forBuild(false, "")) { listOf(pin) })
        assertEquals(SignerTrust.OK, engine.status())
    }

    @Test fun thePinIsTheDigestMySignetPublishes() {
        // android/RELEASE_SIGNING.md, "Canonical release cert", in My Signet at main 49e30cc.
        assertEquals("7f9994a0cfc6057a3d98aa5e44c4bddbb053cff3c9c311fd4391886422ca3730", SignerPins.RELEASE_CERT_SHA256)
        assertEquals("app.mysignet", SignerPins.PACKAGE)
    }

    @Test fun certificateMismatchIsUntrustedAndGetsNothing() {
        phone.signers = mapOf(pkg to listOf("00".repeat(32)))
        assertEquals(SignerTrust.UNTRUSTED, engine.status())
        ask(sign()); ask(publicKey())
        assertEquals(Nip55Codes.UNAVAILABLE, code("a1"))
        assertEquals(Nip55Codes.UNAVAILABLE, code("b1"))
        assertTrue(phone.queries.isEmpty())
        assertTrue(phone.intents.isEmpty())
    }

    @Test fun aSignerWithSeveralCertificatesIsUntrustedEvenWithThePinAmongThem() {
        phone.signers = mapOf(pkg to listOf(pin, "00".repeat(32)))
        assertEquals(SignerTrust.UNTRUSTED, engine.status())
        phone.signers = mapOf(pkg to emptyList())
        assertEquals(SignerTrust.UNTRUSTED, engine.status())
    }

    @Test fun anUnknownSignerIsNoSigner() {
        phone.signers = mapOf("com.greenart7c3.nostrsigner" to listOf(pin))
        assertEquals(SignerTrust.ABSENT, engine.status())
        ask(sign())
        assertEquals(Nip55Codes.UNAVAILABLE, code("a1"))
        assertTrue(phone.queries.isEmpty())
        assertTrue(phone.intents.isEmpty())
    }

    @Test fun aDigestReadsInEitherCaseAndIsTheShaOfTheCertificate() {
        assertEquals(SignerTrust.OK, SignerPins.judge(SignerPins.forBuild(false, "")) { listOf(pin.uppercase()) }.first)
        assertEquals("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", SignerPins.digestOf("abc".toByteArray()))
    }

    // ---- the debug signer: a build-time setting a release build can't take

    private val debugSigner = "app.mysignet.debug:" + "11".repeat(32)

    @Test fun aReleaseBuildRefusesTheDebugSetting() {
        assertEquals(mapOf(pkg to pin), SignerPins.forBuild(false, debugSigner))
        val pins = SignerPins.forBuild(false, debugSigner)
        assertEquals(SignerTrust.ABSENT, SignerPins.judge(pins) { if (it == "app.mysignet.debug") listOf("11".repeat(32)) else null }.first)
    }

    @Test fun aDebugBuildTrustsTheNamedDebugSignerOnly() {
        val pins = SignerPins.forBuild(true, debugSigner)
        assertEquals(SignerTrust.OK to "app.mysignet.debug", SignerPins.judge(pins) { if (it == "app.mysignet.debug") listOf("11".repeat(32)) else null })
        assertEquals(SignerTrust.UNTRUSTED, SignerPins.judge(pins) { if (it == "app.mysignet.debug") listOf("22".repeat(32)) else null }.first)
        assertEquals(SignerTrust.OK to pkg, SignerPins.judge(pins) { listOf(pin) }.first to SignerPins.judge(pins) { if (it == pkg) listOf(pin) else null }.second)
    }

    @Test fun aDebugBuildCannotMoveTheReleasePin() {
        assertEquals(pin, SignerPins.forBuild(true, "$pkg:" + "11".repeat(32))[pkg])
    }

    @Test fun aBadDebugSettingAddsNothing() {
        for (bad in listOf("", "app.mysignet.debug", "app.mysignet.debug:xyz", "app.mysignet.debug:" + "AB".repeat(32), ":" + "11".repeat(32), "nodot:" + "11".repeat(32)))
            assertEquals(bad, mapOf(pkg to pin), SignerPins.forBuild(true, bad))
    }

    // ---- the request

    @Test fun aRequestIsExactlyOneWellFormedCall() {
        assertNotNull(SignerRequest.from("a1", "sign_event", "{}", null, key, null, null))
        assertNotNull(SignerRequest.from("a1", "nip44_encrypt", "x", peer, key, null, true))
        assertNotNull(SignerRequest.from("a1", "get_public_key", null, null, null, "[]", true))
        // Asking silently who is there, on connecting a stored link: with the key it hopes for, or with none.
        assertNotNull(SignerRequest.from("a1", "get_public_key", null, null, key, null, false))
        assertNotNull(SignerRequest.from("a1", "get_public_key", null, null, null, null, null))
        val bad = listOf<List<Any?>>(
            listOf(null, "sign_event", "{}", null, key, null, null),
            listOf("not hex", "sign_event", "{}", null, key, null, null),
            listOf(1, "sign_event", "{}", null, key, null, null),
            listOf("a1", "decrypt", "x", peer, key, null, null),
            listOf("a1", "ping", null, null, null, null, null),
            listOf("a1", 7, "x", peer, key, null, null),
            listOf("a1", "sign_event", null, null, key, null, null),
            listOf("a1", "sign_event", "", null, key, null, null),
            listOf("a1", "sign_event", "{}", null, null, null, null),
            listOf("a1", "sign_event", "{}", null, "CD".repeat(32), null, null),
            listOf("a1", "sign_event", "{}", peer, key, null, null),
            listOf("a1", "sign_event", "{}", null, key, "[]", null),
            listOf("a1", "sign_event", "x".repeat(SignerRequest.MAX_PAYLOAD + 1), null, key, null, null),
            listOf("a1", "sign_event", "{}", null, key, null, "true"),
            listOf("a1", "nip44_encrypt", "x", null, key, null, null),
            listOf("a1", "nip44_encrypt", "x", "short", key, null, null),
            listOf("a1", "nip44_decrypt", "", peer, key, null, null),
            listOf("a1", "get_public_key", null, null, null, null, true),
            listOf("a1", "get_public_key", null, null, key, "[]", true),
            listOf("a1", "get_public_key", "x", null, null, "[]", true),
            listOf("a1", "get_public_key", null, null, null, "[]", null),
            listOf("a1", "get_public_key", null, null, null, "[]", false),
            listOf("a1", "get_public_key", null, null, null, "x".repeat(5000), true),
            listOf("a1", "get_public_key", null, null, "short", null, false),
            listOf("a1", "get_public_key", null, peer, key, null, false),
            listOf("a1", "get_public_key", "x", null, key, null, false),
        )
        for (b in bad) assertNull(b.toString(), SignerRequest.from(b[0], b[1], b[2], b[3], b[4], b[5], b[6]))
    }

    @Test fun onlyNip55sFieldsGoOnTheWireSoNoPopIsInvented() {
        val sign = Nip55Outgoing.extras(sign())
        assertEquals(setOf("type", "id", "current_user"), sign.keys)
        assertEquals(mapOf("type" to "sign_event", "id" to "a1", "current_user" to key), sign)
        assertEquals(mapOf("type" to "nip44_decrypt", "id" to "c", "current_user" to key, "pubkey" to peer), Nip55Outgoing.extras(SignerRequest("c", "nip44_decrypt", "x", peer, key, null, false)))
        assertEquals(mapOf("type" to "get_public_key", "id" to "b1", "permissions" to "[]"), Nip55Outgoing.extras(publicKey()))
    }

    @Test fun theProviderCallIsWhatMySignetReads() {
        assertEquals("app.mysignet.SIGN_EVENT", Nip55Outgoing.authority(pkg, "sign_event"))
        assertEquals("app.mysignet.NIP44_DECRYPT", Nip55Outgoing.authority(pkg, "nip44_decrypt"))
        assertArrayEquals(arrayOf("x", peer, key), Nip55Outgoing.projection(SignerRequest("c", "nip44_encrypt", "x", peer, key, null, false)))
        assertArrayEquals(arrayOf("{}", "", key), Nip55Outgoing.projection(sign()))
    }

    /** My Signet's `percentDecoded`: decoded when every `%` is a valid escape, else kept as is. */
    private fun mySignetReads(data: String): String? {
        val raw = data.substringAfter(':')
        if (raw.isEmpty()) return null
        val out = java.io.ByteArrayOutputStream()
        var i = 0
        while (i < raw.length) {
            val c = raw[i]
            if (c == '%') {
                val hi = Character.digit(raw[i + 1], 16); val lo = Character.digit(raw[i + 2], 16)
                assertTrue(data, hi >= 0 && lo >= 0)
                out.write(hi * 16 + lo); i += 3
            } else { out.write(c.toString().toByteArray()); i++ }
        }
        return out.toString("UTF-8")
    }

    @Test fun thePayloadReachesTheSignerAsWritten() {
        val texts = listOf("{\"content\":\"50% off #1 ?a=b&c\",\"tags\":[[\"v\",\"1\"]]}", "%41", "%", "a+b c", "fünf 🦊", "'!()*~._-", "\n\t\"\\")
        for (text in texts) assertEquals(text, mySignetReads(Nip55Outgoing.data(SignerRequest("c", "sign_event", text, null, key, null, false))))
        assertNull(mySignetReads(Nip55Outgoing.data(publicKey())))
        assertEquals("nostrsigner:%7B%22a%22%3A1%7D", Nip55Outgoing.data(SignerRequest("c", "sign_event", "{\"a\":1}", null, key, null, false)))
    }

    // ---- provider first, for background calls

    @Test fun aBackgroundCallTriesTheProviderAndTheAnswerEndsIt() {
        ask(sign())
        assertEquals(1, phone.queries.size)
        assertTrue(phone.intents.isEmpty())
        phone.queries[0].second(ProviderAnswer.Answered("sig", "{}"))
        assertEquals(SignerOutcome.Answered("sig", "{}", "provider"), only("a1"))
        assertTrue("no timer left behind", phone.timers.isEmpty())
    }

    @Test fun aRejectedRowIsARefusalAndNoScreenFollows() {
        ask(sign())
        phone.queries[0].second(ProviderAnswer.Rejected)
        assertEquals(Nip55Codes.REJECTED, code("a1"))
        assertTrue(phone.intents.isEmpty())
    }

    @Test fun anEmptyRowIsARefusal() {
        ask(sign())
        phone.queries[0].second(ProviderAnswer.Answered(null, null))
        assertEquals(Nip55Codes.REJECTED, code("a1"))
    }

    @Test fun aProviderAnotherAppHoldsIsNotAsked() {
        phone.owner = { "com.example.other" }
        ask(sign())
        assertEquals(Nip55Codes.UNAVAILABLE, code("a1"))
        assertTrue(phone.queries.isEmpty())
        assertTrue(phone.intents.isEmpty())
        phone.owner = { null }
        ask(sign("a2"))
        assertEquals(Nip55Codes.UNAVAILABLE, code("a2"))
    }

    @Test fun aCallSomeoneAskedForGoesToTheScreenWhenTheProviderHasNoAnswer() {
        ask(sign(asked = true))
        phone.queries[0].second(ProviderAnswer.Deferred)
        assertEquals(listOf(sign(asked = true)), phone.intents)
        assertNull(outcomes["a1"])
        engine.onIntentResult(ok("a1"))
        assertEquals(SignerOutcome.Answered("sig", "{}", "intent"), only("a1"))
    }

    // The owner's ruling: a job nobody asked for never switches the phone to My Signet, even with Fathom on screen.
    @Test fun aCallNobodyAskedForOpensNothingEvenOnScreen() {
        assertTrue(phone.isVisible)
        ask(sign())
        phone.queries[0].second(ProviderAnswer.Deferred)
        assertEquals(Nip55Codes.DEFERRED, code("a1"))
        ask(sign("a2"))
        phone.queries[1].second(ProviderAnswer.Failed)
        assertEquals(Nip55Codes.DEFERRED, code("a2"))
        ask(sign("a3"))
        phone.advance(Nip55Engine.PROVIDER_CEILING_MS)
        assertEquals(Nip55Codes.DEFERRED, code("a3"))
        assertTrue(phone.intents.isEmpty())
    }

    @Test fun backingOutOfTheScreenLeavesNoAnswerAndNothingReopensIt() {
        ask(sign(asked = true))
        phone.queries[0].second(ProviderAnswer.Deferred)
        assertEquals(1, phone.intents.size)
        // Back on My Signet's screen: a cancel with no result intent.
        assertEquals(ResultFate.DELIVERED, engine.onIntentResult(killed))
        assertEquals(Nip55Codes.DEFERRED, code("a1"))
        // The next try of the same work, with no new tap.
        ask(sign("a2"))
        phone.queries[1].second(ProviderAnswer.Deferred)
        assertEquals(Nip55Codes.DEFERRED, code("a2"))
        assertEquals(1, phone.intents.size)
    }

    @Test fun denyingOnTheScreenIsARefusal() {
        ask(sign(asked = true))
        phone.queries[0].second(ProviderAnswer.Deferred)
        engine.onIntentResult(refused("a1"))
        assertEquals(Nip55Codes.REJECTED, code("a1"))
        assertEquals(1, phone.intents.size)
    }

    @Test fun aHiddenAppNeverPullsThePhoneOverToTheSignerEvenWhenAsked() {
        phone.isVisible = false
        ask(sign(asked = true))
        phone.queries[0].second(ProviderAnswer.Deferred)
        assertEquals(Nip55Codes.DEFERRED, code("a1"))
        ask(sign("a2", asked = true))
        phone.queries[1].second(ProviderAnswer.Failed)
        assertEquals(Nip55Codes.DEFERRED, code("a2"))
        ask(sign("a3", asked = true))
        phone.advance(Nip55Engine.PROVIDER_CEILING_MS)
        assertEquals(Nip55Codes.DEFERRED, code("a3"))
        assertTrue(phone.intents.isEmpty())
    }

    @Test fun aStuckProviderIsLeftAtItsCeilingAndItsLateAnswerGoesNowhere() {
        ask(sign(asked = true))
        phone.advance(Nip55Engine.PROVIDER_CEILING_MS - 1)
        assertTrue(phone.intents.isEmpty())
        phone.advance(1)
        assertEquals(1, phone.intents.size)
        phone.queries[0].second(ProviderAnswer.Answered("late", null))
        assertNull(outcomes["a1"])
        engine.onIntentResult(ok("a1", "from the screen", null))
        assertEquals(SignerOutcome.Answered("from the screen", null, "intent"), only("a1"))
    }

    // ---- the first approval, by intent

    @Test fun theFirstApprovalGoesStraightToTheScreen() {
        ask(publicKey())
        assertTrue(phone.queries.isEmpty())
        assertEquals(listOf(publicKey()), phone.intents)
        engine.onIntentResult(ok("b1", "npub1x", null))
        assertEquals(SignerOutcome.Answered("npub1x", null, "intent"), only("b1"))
    }

    @Test fun askingSilentlyWhoIsThereGoesToTheProviderAndNeverTheScreen() {
        val silent = SignerRequest("k1", "get_public_key", null, null, key, null, false)
        assertArrayEquals(arrayOf("", "", key), Nip55Outgoing.projection(silent))
        assertEquals("app.mysignet.GET_PUBLIC_KEY", Nip55Outgoing.authority(pkg, "get_public_key"))
        ask(silent)
        assertEquals(1, phone.queries.size)
        phone.queries[0].second(ProviderAnswer.Answered("npub1x", null))
        assertEquals(SignerOutcome.Answered("npub1x", null, "provider"), only("k1"))
        ask(silent.copy(id = "k2"))
        phone.queries[1].second(ProviderAnswer.Deferred)
        assertEquals(Nip55Codes.DEFERRED, code("k2"))
        ask(silent.copy(id = "k3"))
        phone.queries[2].second(ProviderAnswer.Rejected)
        assertEquals(Nip55Codes.REJECTED, code("k3"))
        assertTrue(phone.intents.isEmpty())
    }

    @Test fun aRefusalIsSignerRejected() {
        ask(publicKey())
        assertEquals(ResultFate.DELIVERED, engine.onIntentResult(refused("b1")))
        assertEquals(Nip55Codes.REJECTED, code("b1"))
    }

    @Test fun aScreenAnswerAfterTheDropSettlesNothingEvenIfTheTimerSlept() {
        // The activity result comes back before onResume, so nothing has run the drop yet.
        ask(publicKey("b1"))
        phone.clock += Nip55Engine.DROP_MS
        assertEquals(ResultFate.DROPPED, engine.onIntentResult(ok("b1", "late", null)))
        assertEquals(Nip55Codes.TIMEOUT, code("b1"))
    }

    @Test fun aProviderAnswerAfterTheDropSettlesNothingEvenIfTheTimerSlept() {
        ask(sign())
        phone.clock += Nip55Engine.DROP_MS
        phone.queries[0].second(ProviderAnswer.Answered("late", null))
        assertEquals(Nip55Codes.TIMEOUT, code("a1"))
    }

    @Test fun aScreenAnswerAtTheLastMomentStillCounts() {
        ask(publicKey("b1"))
        phone.clock += Nip55Engine.DROP_MS - 1
        assertEquals(ResultFate.DELIVERED, engine.onIntentResult(ok("b1", "just in time", null)))
        assertEquals(SignerOutcome.Answered("just in time", null, "intent"), only("b1"))
    }

    @Test fun aSignerKilledUnderTheCallIsNoAnswerNotARefusal() {
        ask(publicKey())
        assertEquals(ResultFate.DELIVERED, engine.onIntentResult(killed))
        assertEquals(Nip55Codes.DEFERRED, code("b1"))
    }

    @Test fun anAnswerThatDoesNotProveItself() {
        ask(publicKey("c1"))
        engine.onIntentResult(ok("c1").copy(signerPackage = "com.example.other"))
        assertEquals(Nip55Codes.REJECTED, code("c1"))
        ask(publicKey("c2"))
        engine.onIntentResult(ok("c2").copy(signerPackage = null))
        assertEquals(Nip55Codes.REJECTED, code("c2"))
        ask(publicKey("c3"))
        engine.onIntentResult(ok("c3", "", ""))
        assertEquals(Nip55Codes.REJECTED, code("c3"))
        ask(publicKey("c4"))
        engine.onIntentResult(ok("c4").copy(id = null))
        assertEquals(Nip55Codes.UNAVAILABLE, code("c4"))
    }

    @Test fun anIntentThatCannotStartIsUnavailable() {
        phone.startFails = true
        ask(publicKey())
        assertEquals(Nip55Codes.UNAVAILABLE, code("b1"))
        phone.startFails = false
        ask(publicKey("b2"))
        assertEquals(1, phone.intents.size)
    }

    // ---- the 5-minute drop

    @Test fun nothingWaitsPastFiveMinutes() {
        ask(publicKey())
        phone.advance(Nip55Engine.DROP_MS - 1)
        assertNull(outcomes["b1"])
        phone.advance(1)
        assertEquals(Nip55Codes.TIMEOUT, code("b1"))
    }

    @Test fun anAnswerAfterTheDropGoesNowhereAndIsNotGivenToTheNextCall() {
        ask(publicKey("b1"))
        phone.advance(Nip55Engine.DROP_MS)
        ask(publicKey("b2"))
        assertEquals(ResultFate.DROPPED, engine.onIntentResult(ok("b1", "late", null)))
        assertEquals(Nip55Codes.TIMEOUT, code("b1"))
        assertNull(outcomes["b2"])
        assertEquals(ResultFate.DELIVERED, engine.onIntentResult(ok("b2", "on time", null)))
        assertEquals(SignerOutcome.Answered("on time", null, "intent"), only("b2"))
    }

    @Test fun aPhoneThatSleptThroughTheTimerStillDrops() {
        ask(publicKey("b1"))
        phone.clock += Nip55Engine.DROP_MS
        engine.expireOverdue()
        assertEquals(Nip55Codes.TIMEOUT, code("b1"))
    }

    @Test fun theNextCallsTurnComesAtTheDrop() {
        ask(publicKey("b1")); ask(publicKey("b2"))
        phone.advance(Nip55Engine.DROP_MS)
        assertEquals(Nip55Codes.TIMEOUT, code("b1"))
        assertEquals(Nip55Codes.TIMEOUT, code("b2"))
        ask(publicKey("b3"))
        assertEquals(listOf("b1", "b3"), phone.intents.map { it.id })
    }

    @Test fun aQueuedCallKeepsItsOwnFiveMinutes() {
        ask(publicKey("b1"))
        phone.advance(4 * 60_000L)
        ask(publicKey("b2"))
        phone.advance(60_000L)
        assertEquals(Nip55Codes.TIMEOUT, code("b1"))
        assertNull(outcomes["b2"])
        assertEquals(listOf("b1", "b2"), phone.intents.map { it.id })
        phone.advance(4 * 60_000L)
        assertEquals(Nip55Codes.TIMEOUT, code("b2"))
    }

    // ---- a killed activity's result

    @Test fun aResultWithNoCallBehindItIsDroppedAndHarmlessToANewEngine() {
        // The process died while My Signet was up: a new engine, the page gone, and the answer arrives.
        val fresh = Nip55Engine(phone, SignerPins.forBuild(false, ""))
        assertEquals(ResultFate.DROPPED, fresh.onIntentResult(ok("a1")))
        assertEquals(ResultFate.DROPPED, fresh.onIntentResult(killed))
        fresh.request(publicKey("b9")) { outcomes.getOrPut("b9") { mutableListOf() } += it }
        assertEquals(listOf("b9"), phone.intents.map { it.id })
        assertEquals(ResultFate.DELIVERED, fresh.onIntentResult(ok("b9", "npub1x", null)))
        assertEquals(SignerOutcome.Answered("npub1x", null, "intent"), only("b9"))
    }

    @Test fun anotherCallsResultNeverLandsOnTheOneOut() {
        ask(publicKey("b1"))
        assertEquals(ResultFate.DROPPED, engine.onIntentResult(ok("zz")))
        assertNull(outcomes["b1"])
        assertEquals(ResultFate.DELIVERED, engine.onIntentResult(ok("b1")))
    }

    @Test fun aNewPageClearsWhatTheOldOneLeft() {
        ask(publicKey("b1")); ask(publicKey("b2")); ask(sign("a1"))
        engine.reset()
        assertEquals(Nip55Codes.ABORT, code("b1"))
        assertEquals(Nip55Codes.ABORT, code("b2"))
        assertEquals(Nip55Codes.ABORT, code("a1"))
        assertEquals(listOf("b1"), phone.intents.map { it.id })
        assertTrue(phone.timers.isEmpty())
        ask(publicKey("b3"))
        assertEquals(listOf("b1", "b3"), phone.intents.map { it.id })
        phone.queries[0].second(ProviderAnswer.Answered("late", null))
        assertEquals(1, outcomes["a1"]!!.size)
    }

    @Test fun aPageResetIgnoresOldProviderAndScreenResultsWhileNewWorkCompletes() {
        ask(publicKey("b1"))
        ask(sign("a1"))
        ask(publicKey("b2"))
        val oldProvider = phone.queries.single().second
        engine.reset()
        for (id in listOf("b1", "a1", "b2")) assertEquals(Nip55Codes.ABORT, code(id))
        assertTrue(phone.timers.isEmpty())

        // A new page can reuse a finished provider id. The old callback must not
        // answer the replacement call, even though their public ids match.
        val replacement = mutableListOf<SignerOutcome>()
        engine.request(sign("a1")) { replacement += it }
        ask(publicKey("b3"))
        oldProvider(ProviderAnswer.Answered("old page", null))
        assertTrue(replacement.isEmpty())
        assertEquals(1, outcomes["a1"]!!.size)
        // The old screen's id-less cancellation is not b3's cancellation.
        assertEquals(ResultFate.DROPPED, engine.onIntentResult(killed))
        assertNull(outcomes["b3"])
        phone.queries[1].second(ProviderAnswer.Answered("new page", null))
        assertEquals(listOf(SignerOutcome.Answered("new page", null, "provider")), replacement)
        assertEquals(ResultFate.DELIVERED, engine.onIntentResult(ok("b3", "new identity", null)))
        assertEquals(SignerOutcome.Answered("new identity", null, "intent"), only("b3"))
        phone.advance(Nip55Engine.DROP_MS)
        assertEquals(1, replacement.size)
        assertTrue(phone.timers.isEmpty())
        assertEquals(listOf("b1", "b3"), phone.intents.map { it.id })
    }

    @Test fun wakingAtAQueuedDeadlineExpiresBothOldCallsBeforeOpeningOnlyTheFreshOne() {
        ask(publicKey("b1"))
        phone.clock += 60_000L
        ask(publicKey("b2"))
        phone.clock += 60_000L
        ask(publicKey("b3"))
        // No timer callbacks while asleep. b1 is overdue and b2 is exactly at
        // its deadline when the first screen returns, before onResume runs.
        phone.clock = Nip55Engine.DROP_MS + 60_000L
        assertEquals(ResultFate.DROPPED, engine.onIntentResult(ok("b1", "too late", null)))
        assertEquals(Nip55Codes.TIMEOUT, code("b1"))
        assertEquals(Nip55Codes.TIMEOUT, code("b2"))
        assertNull(outcomes["b3"])
        assertEquals(listOf("b1", "b3"), phone.intents.map { it.id })
        assertEquals(ResultFate.DELIVERED, engine.onIntentResult(ok("b3", "on time", null)))
        assertEquals(SignerOutcome.Answered("on time", null, "intent"), only("b3"))
        phone.advance(Nip55Engine.DROP_MS)
        assertTrue(phone.timers.isEmpty())
        for (id in listOf("b1", "b2", "b3")) assertEquals(1, outcomes[id]!!.size)
    }

    // ---- two calls at once

    @Test fun twoProviderCallsAnswerEachOtherNever() {
        ask(sign("a1")); ask(sign("a2"))
        assertEquals(2, phone.queries.size)
        phone.queries[1].second(ProviderAnswer.Answered("two", null))
        assertEquals(SignerOutcome.Answered("two", null, "provider"), only("a2"))
        assertNull(outcomes["a1"])
        phone.queries[0].second(ProviderAnswer.Answered("one", null))
        assertEquals(SignerOutcome.Answered("one", null, "provider"), only("a1"))
    }

    @Test fun oneIntentIsOutAtATimeAndTheNextGoesWhenItEnds() {
        ask(publicKey("b1")); ask(sign("a1", asked = true))
        phone.queries[0].second(ProviderAnswer.Deferred)
        assertEquals(listOf("b1"), phone.intents.map { it.id })
        // A result naming the one still queued isn't its answer: it was never sent.
        assertEquals(ResultFate.DROPPED, engine.onIntentResult(ok("a1")))
        assertNull(outcomes["a1"])
        engine.onIntentResult(ok("b1", "npub1x", null))
        assertEquals(listOf("b1", "a1"), phone.intents.map { it.id })
        engine.onIntentResult(refused("a1"))
        assertEquals(SignerOutcome.Answered("npub1x", null, "intent"), only("b1"))
        assertEquals(Nip55Codes.REJECTED, code("a1"))
    }

    @Test fun aQueuedCallIsCutOffIfTheSignerChangedWhileItWaited() {
        ask(publicKey("b1")); ask(publicKey("b2"))
        phone.signers = mapOf(pkg to listOf("00".repeat(32)))
        engine.onIntentResult(ok("b1", "npub1x", null))
        assertEquals(Nip55Codes.UNAVAILABLE, code("b2"))
        assertEquals(listOf("b1"), phone.intents.map { it.id })
    }

    @Test fun aQueuedCallFindingTheAppHiddenDoesNotStart() {
        ask(publicKey("b1")); ask(publicKey("b2"))
        phone.isVisible = false
        engine.onIntentResult(ok("b1", "npub1x", null))
        assertEquals(Nip55Codes.DEFERRED, code("b2"))
        assertEquals(listOf("b1"), phone.intents.map { it.id })
    }

    @Test fun cancellingTheOneOutLetsTheNextGoAndItsResultGoesNowhere() {
        ask(publicKey("b1")); ask(publicKey("b2"))
        engine.cancel("b1")
        assertEquals(Nip55Codes.ABORT, code("b1"))
        assertEquals(listOf("b1", "b2"), phone.intents.map { it.id })
        assertEquals(ResultFate.DROPPED, engine.onIntentResult(ok("b1")))
        assertNull(outcomes["b2"])
    }

    // A cancel with no result intent names no call. My Signet's activity has the standard launch mode (its manifest, read at main 49e30cc), so each intent reports once, whenever its screen ends.
    @Test fun aLateCancelFromAnIntentWhoseCallEndedDoesNotLandOnTheNextCall() {
        ask(publicKey("b1")); ask(publicKey("b2"))
        engine.cancel("b1")
        assertEquals(listOf("b1", "b2"), phone.intents.map { it.id })
        assertEquals(ResultFate.DROPPED, engine.onIntentResult(killed))
        assertNull(outcomes["b2"])
        assertEquals(ResultFate.DELIVERED, engine.onIntentResult(ok("b2", "npub1x", null)))
        assertEquals(SignerOutcome.Answered("npub1x", null, "intent"), only("b2"))
    }

    @Test fun theNextCallsOwnCancelStillCountsOnceTheLateOneHasCome() {
        ask(publicKey("b1")); ask(publicKey("b2"))
        engine.cancel("b1")
        assertEquals(ResultFate.DROPPED, engine.onIntentResult(killed))
        assertEquals(ResultFate.DELIVERED, engine.onIntentResult(killed))
        assertEquals(Nip55Codes.DEFERRED, code("b2"))
    }

    @Test fun aLateResultNamingItsCallAlsoAccountsForThatIntent() {
        ask(publicKey("b1")); ask(publicKey("b2"))
        engine.cancel("b1")
        assertEquals(ResultFate.DROPPED, engine.onIntentResult(ok("b1")))
        assertEquals(ResultFate.DELIVERED, engine.onIntentResult(killed))
        assertEquals(Nip55Codes.DEFERRED, code("b2"))
    }

    @Test fun aCallDroppedAtFiveMinutesLeavesItsIntentOutToo() {
        ask(publicKey("b1"))
        phone.advance(4 * 60_000L)
        ask(publicKey("b2"))
        phone.advance(60_000L)
        assertEquals(Nip55Codes.TIMEOUT, code("b1"))
        assertEquals(listOf("b1", "b2"), phone.intents.map { it.id })
        assertEquals(ResultFate.DROPPED, engine.onIntentResult(killed))
        assertNull(outcomes["b2"])
    }

    @Test fun anIntentThatNeverReportsCostsTheNextCallAtMostItsOwnFiveMinutes() {
        ask(publicKey("b1")); ask(publicKey("b2"))
        engine.cancel("b1")
        // b1's activity never reports, so b2's own cancel reads as b1's. b2 still ends, at its own drop.
        assertEquals(ResultFate.DROPPED, engine.onIntentResult(killed))
        phone.advance(Nip55Engine.DROP_MS)
        assertEquals(Nip55Codes.TIMEOUT, code("b2"))
    }

    @Test fun comingBackSaysNothingIsLeftToReport() {
        ask(publicKey("b1"))
        engine.cancel("b1")
        // An activity result arrives before onResume, so once Fathom is back no old screen will report.
        engine.cameBack()
        ask(publicKey("b2"))
        assertEquals(ResultFate.DELIVERED, engine.onIntentResult(killed))
        assertEquals(Nip55Codes.DEFERRED, code("b2"))
    }

    @Test fun comingBackAfterSleepingThroughTheDropLeavesTheNextScreenFreeToCancel() {
        ask(publicKey("b1"))
        phone.clock += Nip55Engine.DROP_MS - 1_000
        ask(publicKey("b2"))
        phone.clock += 1_000
        engine.cameBack()
        assertEquals(Nip55Codes.TIMEOUT, code("b1"))
        assertEquals(listOf("b1", "b2"), phone.intents.map { it.id })
        assertEquals(ResultFate.DELIVERED, engine.onIntentResult(killed))
        assertEquals(Nip55Codes.DEFERRED, code("b2"))
    }

    @Test fun cancellingAQueuedCallNeverStartsIt() {
        ask(publicKey("b1")); ask(publicKey("b2"))
        engine.cancel("b2")
        assertEquals(Nip55Codes.ABORT, code("b2"))
        engine.onIntentResult(ok("b1", "x", null))
        assertEquals(listOf("b1"), phone.intents.map { it.id })
    }

    @Test fun anIdAlreadyOutIsRefusedAndTheFirstKeepsGoing() {
        ask(publicKey("b1"))
        engine.request(publicKey("b1")) { outcomes.getOrPut("again") { mutableListOf() } += it }
        assertEquals(Nip55Codes.INVALID, (only("again") as SignerOutcome.Failed).code)
        assertEquals(1, phone.intents.size)
        assertEquals(ResultFate.DELIVERED, engine.onIntentResult(ok("b1", "x", null)))
    }

    @Test fun cancellingAnUnknownIdIsHarmless() {
        engine.cancel("nothing")
        assertFalse(outcomes.containsKey("nothing"))
    }

    @Test fun everyCallAnswersOnce() {
        ask(sign("a1"))
        phone.queries[0].second(ProviderAnswer.Answered("x", null))
        phone.queries[0].second(ProviderAnswer.Answered("y", null))
        engine.cancel("a1")
        phone.advance(Nip55Engine.DROP_MS)
        assertEquals(1, outcomes["a1"]!!.size)
    }
}
