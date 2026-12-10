# Shareli v70 release assessment

Verified locally on 10 December 2026. This is a local implementation, not confirmation of a production deployment. Existing v68/v69 improvements and the restored mobile SHARELI header are retained.

## Delivered

| Area | Result |
|---|---|
| Attachment bandwidth | Protocol 3 receives metadata on arrival and history sync; encrypted contents load only on request. A bounded fetch rate/byte budget and room/version checks protect retrieval. |
| Binary transport | Encrypted attachment upload and download remove the outer base64 layer. The test fixture is under 76% of the equivalent JSON wire size. This is approximately 25% encoding savings for that transfer, not a promise of 25% lower hosting bills. |
| Anonymous sessions | Signed HttpOnly cookies prevent query-string identity rotation in protocol 3. Same-origin session issuance and expiry are enforced. |
| User controls | Metadata-only report dialog, local sender hiding, individual unblock and room-level restore controls. |
| Moderation | Bounded report queue, resolve and targeted ten-minute mute actions; reconnecting with the same identity does not evade the mute. |
| Admin access | Optional named owner/moderator/viewer roles, server-enforced permissions and purpose-bound, expiring admin/developer-mode tokens. |
| Operations | Optional private audit file retaining the last 100 operations, with persistence-error visibility. Privacy and security documentation updated. |

## Verification

- `npm test`: **37 passed, 0 failed**, including legacy compatibility, signed sessions, room/version attachment checks, report moderation, authorization, binary encryption round-trip and audit persistence. Full output: `shareli-v70-tests.txt`.
- Browser: a 1,094,160-byte dummy file was sent from a private room on 127.0.0.1 to a separate localhost identity. Recipient initially saw a 1.39 MiB transfer placeholder; explicit loading decrypted the attachment and enabled download.
- Original and browser-downloaded files matched SHA-256: `61df7fd31103d01c119485634d6f1c63e6651d7dead3794e6070d0ff0b4ef357`.
- Browser report submission, hide and unblock flows were checked during implementation. Mobile layout was visually checked at 390 and 320 pixels. Screenshot: `shareli-v70-mobile-390.jpg`.
- Browser: owner dashboard login, traffic breakdown and report controls rendered successfully; test session signed out afterward. Screenshot: `shareli-v70-admin.jpg`. Named-role access restrictions were checked by integration tests.
- These checks are not an independent penetration test, real-device benchmark or sustained production load test.

## Configure and deploy

1. Set a strong stable `SESSION_SECRET` in the hosting environment. Keep `ADMIN_SECRET` private and strong. Optional `ADMIN_USERS` configuration is documented in README; never ship credentials in the repository.
2. If durable audit records are needed, provision a persistent private directory and set `ADMIN_AUDIT_PATH` to an absolute file path there. Do not put it beneath `public`. Without a persistent disk, records can disappear on redeploy. Reports and room history always reset on process restart.
3. Deploy server, `lib`, public assets and service worker together. Build identifiers are 70. Existing open tabs may remain on the older protocol until reloaded.
4. Smoke-test a disposable private room with two browsers, including file loading, expiry, reconnect, report and admin role enforcement. Confirm HTTPS and correct proxy headers.
5. Compare provider egress with `/admin/metrics` event totals over a representative period. Application counters omit HTTP/CDN traffic, TLS overhead and provider adjustments. Watch memory, errors, reconnects and legacy-client traffic as well as outbound bytes.

## Remaining work and decisions

- External object storage/CDN migration has not been configured. It needs an actual provider account, credentials, storage lifecycle rules and a deployment choice. Current attachments still reside in RAM.
- Binary transport is not a complete raw-file rewrite: the inner data URL remains base64 encoded. Chunked/resumable uploads are not implemented.
- Cookie resets and distributed bots can bypass anonymous-identity limits; this is improved abuse resistance, not a spam-proof guarantee. Multi-instance operation needs shared room/rate-limit state or an explicit routing design.
- Named accounts are not MFA/SSO. Audit history is bounded and not tamper-proof. Reports contain metadata rather than readable private chat content; moderators cannot decrypt private rooms from this dashboard.
- Ads, payment collection, paid plans and hosting purchases have not been activated. They require business/provider configuration. No third-party ad tracking was added to private chat.
- Existing MIT licensing has not been changed. Security documentation explains verification; it does not certify security or prevent source copying.
- Pinned/reviewed frontend dependencies, independent security review and real-device/load performance measurements remain follow-up engineering work. No unsupported claim of all possible features being finished is made.

Prioritize production rollout and measurement of these bandwidth changes before purchasing a plan solely on the assumption that it fixes excessive traffic.
