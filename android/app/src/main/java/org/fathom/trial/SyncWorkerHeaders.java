package org.fathom.trial;

import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.regex.Pattern;

/** The response headers of the sync Worker entry, read from the web build's own `_headers` file (spec 14 §2). The build writes one stanza for the entry
 * (scripts/sync-worker-build.mjs): the exact policy, CORP and nosniff. Nothing here knows the policy text, so the shell cannot drift from the build.
 * Anything unexpected yields no rule, the entry is then served without the policy, and the page's own check refuses to start the Worker.
 *
 * Only a stanza whose pattern is the plain entry path counts. Wildcard patterns (`/_app/immutable/workers/*`) and absolute-URL patterns
 * (`https://host/_app/...`) are ignored here on purpose: they add nothing and can never make a rule. The build's own check (check:sync-worker) is what
 * rejects a wildcard or absolute rule that would conflict with the entry's policy. A stanza that names the entry path counts even when it is broken: a
 * second one, or a malformed one, means no rule at all. */
public final class SyncWorkerHeaders {
    private static final Pattern ENTRY = Pattern.compile("^/_app/immutable/workers/sync-worker-entry-[\\w-]+\\.js$");
    /** RFC 7230 token characters: what a header field name may be made of. */
    private static final Pattern TOKEN = Pattern.compile("^[!#$%&'*+.^_`|~0-9A-Za-z-]+$");

    public final String path;
    public final Map<String, String> headers;

    private SyncWorkerHeaders(String path, Map<String, String> headers) {
        this.path = path;
        this.headers = Collections.unmodifiableMap(headers);
    }

    /** One stanza that names an entry path; `broken` once any of its lines is not a plain `Name: value` header. */
    private static final class Stanza {
        final String pattern;
        final Map<String, String> headers = new LinkedHashMap<>();
        boolean broken;
        Stanza(String pattern) { this.pattern = pattern; }
    }

    /** Cloudflare-style `_headers`: an unindented line is a path pattern, the indented `Name: value` lines under it are its headers; `#` lines are comments.
     * Returns the one rule whose pattern is a sync Worker entry path, or null when there is none, more than one (broken ones included), or the rule is
     * broken or is not one plain policy. */
    public static SyncWorkerHeaders parse(String text) {
        List<Stanza> stanzas = new ArrayList<>();
        Stanza current = null;
        for (String raw : text.replace("\r\n", "\n").split("\n", -1)) {
            String line = raw.trim();
            if (line.isEmpty() || line.startsWith("#")) continue;
            boolean indented = raw.startsWith(" ") || raw.startsWith("\t");
            if (!indented) {
                current = ENTRY.matcher(line).matches() ? new Stanza(line) : null;
                if (current != null) {
                    stanzas.add(current);
                    if (hasControl(raw)) current.broken = true;
                }
                continue;
            }
            if (current == null) continue;
            if (hasControl(raw)) { current.broken = true; continue; }
            int colon = line.indexOf(':');
            if (colon <= 0) { current.broken = true; continue; }
            String name = line.substring(0, colon).trim(), value = line.substring(colon + 1).trim();
            if (!TOKEN.matcher(name).matches() || name.startsWith("!") || value.isEmpty()) current.broken = true;
            for (String existing : current.headers.keySet()) if (existing.equalsIgnoreCase(name)) current.broken = true;
            current.headers.put(name, value);
        }
        if (stanzas.size() != 1 || stanzas.get(0).broken) return null;
        Stanza stanza = stanzas.get(0);
        int policies = 0;
        for (String name : stanza.headers.keySet()) if (name.equalsIgnoreCase("Content-Security-Policy")) policies++;
        return policies == 1 ? new SyncWorkerHeaders(stanza.pattern, stanza.headers) : null;
    }

    /** A line that still holds a CR, LF or NUL after line splitting would smuggle a second header or truncate a value. Checked on the raw line, because
     * String.trim() would strip a trailing one. */
    private static boolean hasControl(String raw) {
        return raw.indexOf('\r') >= 0 || raw.indexOf('\n') >= 0 || raw.indexOf('\0') >= 0;
    }

    /** Whether a response for this request gets the Worker entry's headers: https, the app's own host on the default port, the entry path byte-exactly as
     * the request carries it (`Uri.getEncodedPath()`: no query, no case folding, no percent-decoding), and status 200. */
    public static boolean applies(String entryPath, String appHost, String scheme, String host, int port, String encodedPath, int status) {
        return entryPath != null && appHost != null && "https".equals(scheme) && appHost.equalsIgnoreCase(host) && port == -1
            && entryPath.equals(encodedPath) && status == 200;
    }
}
