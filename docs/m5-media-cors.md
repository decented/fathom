# CORS on the suggested media servers (M5 task 10a part 3)

cdn.hzrd149.com removed 9 December 2026: uploads refused (401) on two probes, 8 and 9 December 2026; the probe output is not kept in this repository. The result below is the 2 November record and still lists it.

blossom.yakihonne.com replaced by nostr.download 31 December 2026: it now refuses encrypted uploads (415, "Only image, audio and video files are accepted"). The record below still lists it. On 31 December 2026 `blossom.ditto.pub` and `nostr.download` each answered the preflight for `PUT /upload` from `https://localhost` (`Authorization`, `Content-Type`, `X-SHA-256`) with `*`, stored 1 KB of random bytes as `application/octet-stream`, gave the same bytes back, and deleted them for the uploader. The other three origins were not repeated.

Run on 2 November 2026 between 22:25:19Z and 22:25:28Z from one Linux host, with `curl`. Spec 14 §10 asks self-hosters for media servers that accept the host's origin in CORS, and the shipped list should pass for the origins the apps send.

**Method.** One `GET /` to each of the three servers in `src/lib/app/suggested-endpoints.json`, once for each of the four app origins, with `Origin` set to that origin: 12 requests. No other host was contacted, nothing was uploaded, no `Authorization` was sent, and the response bodies were discarded. The raw response headers for each request were kept outside the repository; the table is the result.

| App origin | Where it comes from |
|---|---|
| `https://fathom.example` | The web build, served over `https://`. A placeholder: a real host's own origin is the one that counts, and the result is the same for any origin with a server that answers `*` |
| `https://localhost` | The Android app (Capacitor's origin) |
| `fathom://localhost` | The desktop app on Linux and macOS (`docs/m5-desktop-webview-spike.md`) |
| `https://fathom.localhost` | The desktop app on Windows |

**Result.** Every request answered `200`. Every one carried `Access-Control-Allow-Origin: *`, whatever the `Origin`.

| Server | `https://fathom.example` | `https://localhost` | `fathom://localhost` | `https://fathom.localhost` | Other CORS headers seen |
|---|---|---|---|---|---|
| `https://cdn.hzrd149.com` | `*` | `*` | `*` | `*` | `Access-Control-Expose-Headers: X-Reason,Content-Range` |
| `https://blossom.ditto.pub` | `*` | `*` | `*` | `*` | `Access-Control-Expose-Headers: X-Reason, Content-Length, Content-Range, Content-Encoding, ETag` |
| `https://blossom.yakihonne.com` | `*` | `*` | `*` | `*` | `Access-Control-Expose-Headers: X-Reason,Content-Range` |

No server failed, so no server leaves the list. None echoed the origin, so none is an allow-list that would need `fathom://localhost` added.

**What this does not show.** A plain `GET /` is not a preflight. The uploads and deletes Fathom makes send `Authorization` and `Content-Type` and use `PUT` and `DELETE`, which the browser clears with an `OPTIONS` first. The 31 October 2026 relay survey (its output is not kept in this repository) saw each of these three answer that preflight (`PUT`, `DELETE`, `Authorization`, `Content-Type`) with `Access-Control-Allow-Origin: *` for one made-up origin (`https://fathom-test.example`); this run did not repeat that with the four origins, because the task allowed one plain request each. A server could in principle treat origins differently on a preflight, so the full path is not proved for the four origins until a real upload from each app. The desktop path has run against a fixture server with `fathom://localhost` (`docs/m5-desktop-webview-spike.md`), not against these servers. `*` also does not allow credentialed requests (cookies); Fathom sends none.
