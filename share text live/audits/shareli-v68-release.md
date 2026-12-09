# Shareli v68 — implementation assessment and next plan

Date: 9 December 2026. Scope: the local working tree, not a production deployment. This supersedes the implementation status in the earlier engineering audit; the earlier report remains a historical record of the defects reproduced before these changes.

## Professional assessment

Shareli has a useful, focused product: immediate sharing without accounts, private rooms, expiry, files, voice notes, code formatting and cross-device access. Its current single-process design is understandable and economical for a modest ephemeral service. The most valuable immediate improvements were correctness, unnecessary retransmission, abuse controls and trustworthy privacy behavior. A framework rewrite or cosmetic redesign would not by itself fix those problems.

This release materially improves those areas without removing sharing features. It is **not evidence that the app is the fastest, best, bot-proof, or ready for unrestricted scale**. Production traffic, device performance and provider billing have not been measured after deployment. No production changes were made.

## Implemented and verified

| Area | Before | v68 behavior |
|---|---|---|
| Expiry bandwidth | One short message expiry resent the entire retained room | Individual deletion events; retained file bodies are not resent |
| Sender echo | A sender downloaded a complete copy of its own encrypted upload | Protocol 2 receives a small acknowledgement and reuses local content |
| Reconnect | Every retained message/file was downloaded again | Client submits IDs/versions; server sends only missing or edited content, followed by an authoritative active-ID list |
| Retry reliability | Repeated client request IDs created duplicate messages | Room/sender-scoped deduplication; retries return the existing message or a removed-message response |
| Message reconciliation | An unrelated incoming message could consume a pending local send | Both author and client request ID must match |
| Async receive ordering | Slow decryption could finish after clear/delete and restore old content | Incoming events apply serially; stale socket/room results are discarded |
| Encryption failures | A crypto error could return plaintext | Private messages fail closed; crypto/auth failures surface to the user |
| Room-switch races | Async work could use the wrong room state | Key setup, retry, file send, draft previews and voice sends have room guards; room creation commits keys together |
| Large edits | A growing message could evict itself and emit a phantom update | Capacity reservations exclude the edited message and plan all evictions before modifying room state |
| Spam reconnection | Replacing the socket reset mute/counters | Bounded session/room state survives reconnection and multiple tabs |
| Abuse amplification | Oversized drafts and rapid edits could be broadcast repeatedly | 2 KiB typing payload cap, edit/action limits and raw ingress budgets |
| Slow viewers | Outgoing socket queues had no explicit bound | Slow connections are closed before exceeding the 64 MiB output queue cap |
| Room fan-out | Every room broadcast scanned all connections and repeatedly serialized payloads | Indexed room membership and shared serialized broadcast frames |
| File progress | Buffer drain could be reported as success before server acceptance | Attachment/batch/voice delivery uses server acknowledgement; failed batch items have explicit retry |
| Draft privacy | Text could be shared before Send without a clear choice | Live draft preview remains available, explicitly opt-in, with separate public/private preferences |
| OS share imports | Multiple imported files could immediately send to public | Review panel, explicit send and a public-room confirmation |
| Mobile UI | Room Options overflowed at 320px | Flexible header, compact phone branding and controls within the viewport |
| Accessibility | Modal focus escaped behind the overlay | Dialog semantics, keyboard focus containment/restoration, inert background/sidebar, visible focus and reduced-motion styles |
| Caching | Duplicate bundle URLs and repeated revalidation/downloads | Matching v68 assets cache immutably, ETag validation, smaller duplicate-free precache, room-independent shell cache key |
| Privileged cache isolation | Broad SW routing could cache privileged pages | Admin/API/probe routes bypass service-worker caching; offline informational pages remain available |
| Privacy copy | Public-room confidentiality and local-data claims were overstated | Public/private labels, updated factual privacy disclosures and corrected README |
| Operations | No aggregate per-event bandwidth breakdown | Authenticated `/admin/metrics` and an admin traffic card |

Text, code, file/image sharing, multi-file upload, voice notes, private/password rooms, QR tools, expiry choices, pinning, replies, editing/deletion, notifications, themes, PWA and offline information pages remain in the app. Live preview is now off by default; imported file batches require review. These are deliberate interaction changes.

## Evidence

- **29 automated acceptance tests pass** on Node.js 24.11.1. This includes the original 13 tests plus regressions for the fixes above. Run `npm test`; the recorded final run is [shareli-v68-tests.txt](shareli-v68-tests.txt).
- Expiry fixture: with a retained 1 MiB file, the previous full snapshot was **1,049,007 JSON bytes**. The corrected deletion event is **120 JSON bytes**. That is about **99.99% less payload for this event**, not a promise about the overall bill.
- Protocol test: a 1 MiB payload is delivered to a recipient; the sender acknowledgement contains no body and is under 1 KiB. Reconnecting with the correct version sends zero history bodies. An edited version is sent on the next sync.
- Browser: a generated **1,094,160-byte** file was uploaded in an encrypted private room, received in a second tab and downloaded intact. SHA-256: `61df7fd31103d01c119485634d6f1c63e6651d7dead3794e6070d0ff0b4ef357`.
- Browser: public text sending, private-room creation, history on reload, file acknowledgement/download, 320px/390px mobile layouts, 1440px desktop, dialog Tab/Shift+Tab/Escape and focus restoration were exercised. No browser warning/error logs appeared in these tested flows.
- This is not a production load test, an independent penetration test, a complete screen-reader audit, or real-device coverage of camera/microphone and OS share sheets. The shared-import change has code review coverage; native OS invocation still needs device acceptance testing.

Artifacts: [mobile 320px](shareli-v68-mobile.jpg), [mobile 390px](shareli-v68-mobile-390.jpg), [desktop](shareli-v68-desktop.jpg), [historical full audit](shareli-engineering-review.html).

## Why bandwidth can still be high

The biggest structural cost is the existing attachment format: binary file → base64 data URL inside JSON → encryption → base64 ciphertext. Ignoring small headers, this expands a binary file by roughly `4/3 × 4/3 = 1.78×`. A 5 MiB file therefore occupies about 8.9 MiB on the application wire. Each recipient receives its own copy, and newly joining clients still need retained history.

A useful approximation for current live fan-out is:

`outbound bytes ≈ encrypted upload size × receiving sockets + new-client history + changed reconnect history + control events + HTTP/CDN assets`

Sender echo, unchanged reconnect history and expiry snapshots have been removed for upgraded clients. Legacy clients still use the old initial-history/echo behavior. A fully reloaded page has no in-memory content and must download history again. Different tabs also represent receiving sockets even when they share an identity.

Actual savings require before/after provider data adjusted for file volume, room audience and new connections. Do not compare two daily totals without those controls.

## Remaining priorities and acceptance criteria

| Priority | Work | Why / completion criterion |
|---|---|---|
| P1 — bandwidth architecture | Introduce encrypted binary/chunked attachments with separate lightweight message metadata; retrieve file bodies on demand and retain the current download/preview experience | Eliminate nested base64 overhead; late join should load metadata first. Test interrupted transfer/resume, 15-file batches, expiry, private-room access and old-client compatibility before migration |
| P1 — abuse identity | Signed server-issued anonymous session credentials, identity-rotation resistance, graduated IP/subnet budgets, optional challenge after suspicious behavior | Current session IDs are supplied by the client; clearing storage or changing identity bypasses session-scoped mutes. Avoid penalizing legitimate users behind a shared college/office network |
| P1 — transport safety | Harden/replace the hand-written WebSocket parser; add protocol conformance/fuzz tests, RSS/external-memory and total output-queue budgets | The current queue bound is per socket and the emergency memory guard mostly checks heap. Prove bounded memory under slow readers, reconnect storms, fragmented malformed frames and many rooms |
| P1 — production evidence | Capture provider egress plus app counters and test realistic sustained room/file load on staging | Define and pass a realistic concurrent-room/client target. Measure p95 send-to-ack, event-loop delay, RSS, disconnects and bytes per delivered MiB; do not infer capacity from `MAX_TOTAL_CONNECTIONS` |
| P2 — browser runtime | Pin/self-host reviewed Markdown/sanitizer dependencies; move heavy file conversion/encryption/render work off the UI thread where measured useful | The page still references unversioned CDN packages. Establish a reproducible frontend dependency set; validate input latency with large code and files on a low-end phone |
| P2 — maintainability | Extract room protocol, crypto, transfer handling, rendering and moderation into focused modules; centralize build IDs | Preserve passing protocol tests during small extractions. Avoid a simultaneous framework and transport rewrite |
| P2 — scalability | If measured demand requires multiple instances, add shared TTL room coordination/pub-sub or deterministic routing | In-memory room state does not automatically synchronize across instances. Preserve the ephemeral retention model rather than adding permanent message storage by default |
| P2 — UX/privacy | Complete screen-reader/real-device tests, keyboard navigation of menus, OS share imports, permission-denial flows and site-wide marketing consistency | No inaccessible controls at 320px/200% zoom; all dialogs operable without a pointer; privacy claims match actual behavior throughout informational pages |

These are staged engineering requirements, not changes silently claimed as complete in v68. Spam protection is stronger but is not an “excellent” or comprehensive anti-bot system yet. Input size/rate controls, authentication, backpressure and monitoring are consistent with the [OWASP WebSocket guidance](https://cheatsheetseries.owasp.org/cheatsheets/WebSocket_Security_Cheat_Sheet.html); resistance to identity rotation remains a separate requirement.

## Rollout and measurement plan

1. Deploy this exact tested working tree to staging with a supported LTS runtime and the existing admin secret configuration. No credentials are included in this report. Node recommends supported LTS for production; see the [official release table](https://nodejs.org/en/about/previous-releases).
2. Ship backend, `/app.js?v=68`, `/styles.css?v=68` and service worker v68 together. The backend keeps legacy-client compatibility. Future releases must change all version locations together because matching core assets are immutable; see [MDN cache directives](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Cache-Control).
3. Run the acceptance suite and real-device smoke tests: public/private/password rooms, text/code, maximum-size file, 15-file batch, voice, QR, reconnect, expiry, pin/unpin, offline shell and OS share import. For local editing, use `NODE_ENV=development HOST=127.0.0.1 npm start` to disable static HTTP caching.
4. After admin login, inspect `/admin/metrics`. Record `traffic.outboundBytes`, `traffic.inboundBytes`, outbound `byType`, `resumedMessages`, `throttled`, `slowClients`, connections, rooms, heap and RSS. Counters reset on process restart and do not include all HTTP/CDN/TLS/provider-accounting costs.
5. For a comparable 24–48-hour window, track egress per uploaded MiB and per delivered recipient, history/newMessage/messageAck contribution, reconnect rate, upload failures, p95 acknowledgement latency and peak RSS. Compare these with provider billing categories to determine the remaining cost source.
6. Monitor initial production rollout. Keep the previous release deployable; remember that process restarts discard RAM-only room messages. This release has not been deployed by the implementation task.

## Limits of the current protections

- Deduplication is bounded to 5,000 creates per room and up to six hours; it is not a permanent exactly-once ledger.
- Abuse records expire after 15 minutes of inactivity and are bounded. Distributed bots, fresh identities and server restarts can evade session-specific history.
- Ingress limits are token buckets: 320 MiB/session/minute, 1 GiB/IP/minute, 512 MiB/room/minute, with an initial burst allowance; connection attempts have a 300/minute IP budget. Tune from legitimate traffic, especially shared networks.
- Service-worker shell caching deliberately stores the static app shell for offline use. Room links are not separate cache entries; admin/API/probe responses are excluded. Browser drafts, local preferences and downloaded files have lifetimes separate from server expiry.
- Private-room encryption protects content in the intended browser/server model. It does not hide room membership/metadata, remove downloaded copies, protect the public room, or defend against compromised frontend code/devices.
