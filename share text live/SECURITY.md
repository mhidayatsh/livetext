# Shareli security and verification

## Report a vulnerability privately

Email hida7149@gmail.com (the contact listed on the application's contact page). Include the affected version, reproduction steps and impact using a room you own. Do not include real user messages, private-room keys, passwords or admin credentials. No response-time guarantee or bounty is currently offered.

## What the design protects

Private-room messages and attachments are encrypted in the browser. Text and room history are held temporarily in memory. File ciphertext uses memory by default or an optional private R2 bucket; decryption keys remain with participants. R2 download grants last at most 30 seconds and are capped by the message lifetime. Physical deletion is asynchronous; deployment requires a lifecycle fallback for orphaned uploads. See `deploy/README.md`. Public-room content is not confidential: its key is publicly known. Anyone with a private-room link/key can read that room's content. Use a strong password when choosing password protection.

The server still handles connection metadata, room IDs, membership, sizes, timings and IP-based abuse checks. Browser drafts, downloaded files and screenshots are not deleted by server expiry. Single-process history resets on restart. A configured shared cache can retain room state across restarts until expiry, eviction or deletion.

Admin controls can clear messages, terminate private rooms, announce service issues and temporarily pause new messages/edits. They do not provide a private-room decryption key. Pauses last up to 10 minutes, can be resumed manually, and may survive restarts with a shared cache. Existing history remains readable; pauses are not a hard bandwidth spending cap. Optional named accounts separate owner, moderator and viewer permissions. Admin and developer-mode sessions expire after two hours; changing an account secret or role and restarting invalidates its old tokens.

Reports contain message/room identifiers, anonymous participant identifiers, reason and status, not decrypted content. Up to 200 reports are retained in process memory or the shared cache. Reports are not continuously monitored. Users can hide a sender locally and restore hidden senders from room options; this is not a server ban. Admins can temporarily mute the reported anonymous identity. The last 100 admin action records can optionally be saved to a private file with `ADMIN_AUDIT_PATH`; persistence across deployments requires persistent storage. The log is not tamper-proof.

## Handling credentials

Build 82 sends the private room access proof and optional room admin token in a WebSocket subprotocol offer. The server selects only `shareli.v3`. Treat the `Sec-WebSocket-Protocol` request header as sensitive. Redact it, cookies and URL queries in all proxy and diagnostic logs. Legacy clients can still send credentials in query strings. Restrict access to older logs. A room proof grants access to encrypted traffic. The decryption key or password is separate.

Use separate staging and production databases, admin secrets, session secrets, file buckets and credentials. A separate `SHARELI_CLUSTER_PREFIX` prevents accidental state overlap but cannot prevent access by a service with unrestricted database permissions. Never share live credentials in screenshots. Revoke and replace any previously exposed credentials.

## Check a release yourself

1. Use two browsers and a disposable private room; send a unique test phrase and a dummy file.
2. In developer tools, inspect the Network WebSocket messages. Private message bodies should not contain the test phrase or plaintext file data. Confirm the second browser can decrypt them. Compare file hashes after download.
3. Check the HTTP/WebSocket request URL does not contain the `#key` fragment. Never paste a real private-room URL or captured credentials into a public issue.
4. Observe message expiry and reconnect using test content. A fresh page reload can fetch retained history again; expiry cannot revoke a previously saved copy.
5. Review the exact deployed client code, crypto/key handling, dependency sources and server permissions. Run `npm test` against a local checkout. Passing tests or unreadable frames alone do not establish end-to-end security.

## Limits and further work

A compromised device, extension, frontend dependency or server delivering modified JavaScript can undermine browser-based encryption. Browser libraries and fonts are pinned and served locally. Review dependency updates and deploy over HTTPS. Source availability alone does not prove the deployed code matches that source. No independent penetration-test certification is claimed.

Protocol 3 uses a signed, HttpOnly anonymous session cookie valid for 30 days. Changing a query-string identifier no longer changes that identity. Clearing cookies or using another browser can still create a new identity; legacy clients retain weaker session handling. Rate limits are not proof against distributed abuse, and shared networks require careful IP-limit tuning.

Protocol 3 sends attachment metadata until a participant requests the encrypted body. Binary transport removes the outer base64 encoding; the existing inner file data URL remains encoded. Near-visible files load automatically unless Data Saver is selected. Optional R2 mode sends ciphertext directly between browsers and R2; legacy clients still receive full bodies through Node. Multiple replicas must use a shared cache. Remaining work includes independent security testing, MFA/SSO and resumable transfers. Real R2 signing/CORS must pass staging checks before activation.

Do not perform load tests or attacks against the public service. Reproduce issues locally or in an explicitly authorized staging environment.
