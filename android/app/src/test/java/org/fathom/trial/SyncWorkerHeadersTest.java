package org.fathom.trial;

import static org.junit.Assert.*;

import org.junit.Test;

public class SyncWorkerHeadersTest {
    private static final String ENTRY = "/_app/immutable/workers/sync-worker-entry-DC8sRdxK.js";
    private static final String POLICY = "default-src 'none'; script-src 'self'; connect-src https: wss:; worker-src 'none'; object-src 'none'; base-uri 'none'";
    private static final String STANZA = ENTRY + "\n  Content-Security-Policy: " + POLICY + "\n  Cross-Origin-Resource-Policy: same-origin\n  X-Content-Type-Options: nosniff\n";

    @Test public void readsTheGeneratedStanzaExactly() {
        SyncWorkerHeaders rule = SyncWorkerHeaders.parse("/\n  X-Frame-Options: DENY\n\n" + STANZA);
        assertNotNull(rule);
        assertEquals(ENTRY, rule.path);
        assertEquals(POLICY, rule.headers.get("Content-Security-Policy"));
        assertEquals("same-origin", rule.headers.get("Cross-Origin-Resource-Policy"));
        assertEquals("nosniff", rule.headers.get("X-Content-Type-Options"));
        assertEquals(3, rule.headers.size());
        assertNotNull(SyncWorkerHeaders.parse(STANZA.replace("\n", "\r\n")));
    }

    @Test public void refusesMissingDuplicateOrAlteredRules() {
        assertNull(SyncWorkerHeaders.parse(""));
        assertNull(SyncWorkerHeaders.parse("/\n  X-Frame-Options: DENY\n"));
        assertNull(SyncWorkerHeaders.parse(STANZA + "\n" + STANZA.replace("DC8sRdxK", "other")));
        assertNull(SyncWorkerHeaders.parse(ENTRY + "\n  X-Content-Type-Options: nosniff\n"));
        assertNull(SyncWorkerHeaders.parse(STANZA + "  Content-Security-Policy: default-src *\n"));
        assertNull(SyncWorkerHeaders.parse(STANZA + "  ! Content-Security-Policy\n"));
        assertNull(SyncWorkerHeaders.parse(STANZA + "  not a header\n"));
        assertNull(SyncWorkerHeaders.parse("/_app/immutable/workers/*\n  Content-Security-Policy: " + POLICY + "\n"));
    }

    @Test public void aBrokenSecondStanzaNamingTheEntryRefusesEverything() {
        String other = "/_app/immutable/workers/sync-worker-entry-other.js";
        assertNull(SyncWorkerHeaders.parse(STANZA + "\n" + other + "\n  not a header\n"));
        assertNull(SyncWorkerHeaders.parse(other + "\n  ! Content-Security-Policy\n\n" + STANZA));
        assertNull(SyncWorkerHeaders.parse(STANZA + "\n" + other + "\n"));
        assertNull(SyncWorkerHeaders.parse(STANZA + "\n" + ENTRY + "\n  X-Content-Type-Options: nosniff\n"));
    }

    @Test public void aBrokenSingleStanzaRefuses() {
        assertNull(SyncWorkerHeaders.parse(STANZA + "  not a header\n"));
        assertNull(SyncWorkerHeaders.parse(STANZA + "  X-Empty:\n"));
    }

    @Test public void wildcardAndAbsoluteUrlRulesAreIgnored() {
        String wildcard = "/_app/immutable/workers/*\n  Content-Security-Policy: default-src *\n  not a header\n\n";
        String absolute = "https://example.com" + ENTRY + "\n  Content-Security-Policy: default-src *\n\n";
        SyncWorkerHeaders rule = SyncWorkerHeaders.parse(wildcard + absolute + STANZA);
        assertNotNull(rule);
        assertEquals(ENTRY, rule.path);
        assertEquals(POLICY, rule.headers.get("Content-Security-Policy"));
        assertEquals(3, rule.headers.size());
    }

    @Test public void refusesValuesWithLineBreaksOrNul() {
        assertNull(SyncWorkerHeaders.parse(STANZA.replace("nosniff", "no\rsniff")));
        assertNull(SyncWorkerHeaders.parse(STANZA.replace("nosniff", "no\0sniff")));
        assertNull(SyncWorkerHeaders.parse(STANZA.replace("nosniff\n", "nosniff\0\n")));
        assertNull(SyncWorkerHeaders.parse(STANZA.replace("nosniff\n", "nosniff\r")));
        assertNull(SyncWorkerHeaders.parse(STANZA.replace("same-origin", "same-origin\rX-Injected: 1")));
        assertNull(SyncWorkerHeaders.parse(STANZA.replace("nosniff", "no\u0000sniff")));
    }

    @Test public void acceptsOnlyTokenCharactersInNames() {
        assertNotNull(SyncWorkerHeaders.parse(STANZA + "  X-Custom_1.a~b: v\n"));
        assertNull(SyncWorkerHeaders.parse(STANZA + "  Bad Name: v\n"));
        assertNull(SyncWorkerHeaders.parse(STANZA + "  Bad(Name): v\n"));
        assertNull(SyncWorkerHeaders.parse(STANZA + "  Bad\"Name: v\n"));
        assertNull(SyncWorkerHeaders.parse(STANZA + "  B\u00e4d: v\n"));
        assertNull(SyncWorkerHeaders.parse(STANZA + "  Bad/Name: v\n"));
        assertNull(SyncWorkerHeaders.parse(STANZA + "  Bad\0Name: v\n"));
    }

    @Test public void theGateOpensOnlyForTheExactEntryRequestWithStatus200() {
        assertTrue(gate("https", "localhost", -1, ENTRY, 200));
        assertTrue(gate("https", "LocalHost", -1, ENTRY, 200));
        assertFalse(gate("https", "localhost", -1, ENTRY + "?v=1", 200));
        assertFalse(gate("https", "localhost", -1, ENTRY + "#x", 200));
        assertFalse(gate("https", "localhost", -1, ENTRY.toUpperCase(), 200));
        assertFalse(gate("https", "localhost", -1, ENTRY.replace("DC8sRdxK", "dc8srdxk"), 200));
        assertFalse(gate("https", "localhost", -1, ENTRY.replace("/_app/", "%2F_app%2F"), 200));
        assertFalse(gate("https", "localhost", -1, ENTRY.replace("/workers/", "%2Fworkers%2F"), 200));
        assertFalse(gate("https", "localhost", -1, ENTRY.replace("sync-worker", "sync%2Dworker"), 200));
        assertFalse(gate("https", "localhost", -1, ENTRY + "/", 200));
        assertFalse(gate("https", "localhost", -1, null, 200));
        assertFalse(gate("https", "example.com", -1, ENTRY, 200));
        assertFalse(gate("https", null, -1, ENTRY, 200));
        assertFalse(gate("https", "localhost", 8443, ENTRY, 200));
        assertFalse(gate("https", "localhost", 443, ENTRY, 200));
        assertFalse(gate("http", "localhost", -1, ENTRY, 200));
        assertFalse(gate(null, "localhost", -1, ENTRY, 200));
        assertFalse(gate("https", "localhost", -1, ENTRY, 404));
        assertFalse(gate("https", "localhost", -1, ENTRY, 206));
        assertFalse(gate("https", "localhost", -1, ENTRY, 304));
        assertFalse(SyncWorkerHeaders.applies(null, "localhost", "https", "localhost", -1, ENTRY, 200));
    }

    private static boolean gate(String scheme, String host, int port, String encodedPath, int status) {
        return SyncWorkerHeaders.applies(ENTRY, "localhost", scheme, host, port, encodedPath, status);
    }
}
