# 🚀 Shareli

> **Ephemeral text, voice notes, and file sharing with encrypted private rooms, temporary room history, and no sign-up.**

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Node.js](https://img.shields.io/badge/Node.js-22%2B-green.svg)](https://nodejs.org/)
[![Encryption](https://img.shields.io/badge/Encryption-AES--GCM%20256--bit-blue.svg)](https://developer.mozilla.org/en-US/docs/Web/API/Web_Crypto_API)
[![Storage](https://img.shields.io/badge/Storage-RAM%20%2B%20optional%20R2-red.svg)](#security--cryptographic-architecture)

---

## 🌐 Live Application

- **Primary Web App:** [https://shareli.online](https://shareli.online)


---

## ✨ Features

- 🔐 **End-to-End Encryption (E2EE):** AES-GCM 256-bit client-side encryption via WebCrypto API. Private rooms fail closed if encryption is unavailable. The public room uses a publicly known key and provides no confidentiality.
- 🎤 **Encrypted Voice Notes:** Record and transmit in-browser audio messages with inline playback.
- 📎 **File & Image Sharing:** Transfer images (with lightbox preview) and files up to 5MB.
- 📤 **Multi-File Upload:** Send multiple files in batch with real-time transfer progress.
- ⏱️ **Self-Destructing Timers:** 10s, 30s, 2m, 10m, or keep up to 6 hours. Spliced out of RAM upon expiry.
- 📌 **Message Pinning:** Pin crucial snippets or links to the top of the room.
- ✏️ **Edit & Delete:** Edit or remove your own messages in real time.
- 💬 **Live Typing Indicators:** Optional live draft previews, off by default; separate preferences for public and private rooms.
- 📱 **QR Code Room Sync:** Instant cross-device pairing via QR code generation and built-in camera scanner.
- 🔒 **Password-Protected Rooms:** Client-side PBKDF2 (200,000 iterations) key derivation.
- 🌗 **Dark / Light Theme:** Seamless theme toggling with zero flash of unstyled content.
- 📲 **PWA Ready:** Installable to mobile and desktop home screens.
- 📋 **Markdown & Syntax Highlighting:** Auto-formatted code blocks for 190+ programming languages.

---

## 🔒 Security & Cryptographic Architecture

### 1. Client-Side Encryption
All encryption and decryption happens inside the user's browser using the native **WebCrypto API** (`crypto.subtle`). 
- **Cipher:** `AES-GCM` with a 256-bit key.
- **IV (Initialization Vector):** A fresh, cryptographically secure 12-byte random IV (`crypto.getRandomValues`) is generated for every single message, avoiding IV reuse. Create-request deduplication separately protects retry delivery; IV randomness alone does not prevent replay.

### 2. URL Hash Key Distribution (Zero-Knowledge)
- In private rooms, the decryption key is embedded in the URL fragment: `https://shareli.online/?room=example#key=...`
- Per **RFC 3986**, URL hash fragments are handled exclusively by the client browser and are **never sent to the server** in HTTP request lines, headers, or WebSocket handshakes.
- The server does not receive private-room decryption keys. Public-room content is readable by anyone with the public key; room IDs, membership and other metadata are visible to the server.

### 3. Password Rooms (PBKDF2)
When password protection is enabled, the encryption key is derived client-side using:
- **Algorithm:** PBKDF2 with SHA-256
- **Iterations:** 200,000 rounds
- **Salt:** Cryptographically bound to the unique room ID

### 4. Temporary room state and optional encrypted file storage
- Without a cluster URL, room state lives in process RAM. With `VALKEY_URL` / `REDIS_URL`, room history and coordination live in the shared cache; active sockets remain local to each Node process.
- Optional private R2 storage holds encrypted file bodies, with timer-based access and asynchronous cleanup; recipients can keep copies. See [deployment and retention details](deploy/README.md).
- Message timers limit access and trigger cleanup. A restart loses single-process RAM history; shared-cache history can survive a runner restart until expiry, eviction or deletion. Recipients may retain downloads or screenshots, and unsent browser drafts have a separate lifetime.

---

## 🔍 How to Verify the Encryption (DIY)

You can inspect a private-room transfer yourself. This is a useful check, not a complete security audit; see [SECURITY.md](SECURITY.md) for the threat model and limitations.

1. Open Shareli in your browser and press `F12` (or `Cmd+Option+I` on Mac) to open **Developer Tools**.
2. Navigate to the **Network** tab and filter by **WS** (WebSockets).
3. Send a message or file in a private room.
4. Click on the active WebSocket connection and inspect the transmitted frames:
   ```json
   {
     "type": "create",
     "text": "U2FsdGVkX1+vG8Z... [Encrypted AES-GCM Ciphertext]",
     "expiresInMs": 120000
   }
   ```
5. Notice that the server receives only raw ciphertext. Private-room content is encrypted before transmission and decrypted on recipient devices.

---

## 🛠️ Local Development & Setup

Shareli uses native Node.js HTTP and WebSockets, with `aws4fetch` for optional R2 signing. Node serves the exact browser distributions listed in `server.js` from the locked npm install. Deploy the lockfile and server together. Restart Node after updating public assets in production.

### Build 82 verification

Run `npm test` after `npm ci`. For repeatable browser checks use the following commands on a development machine.

```sh
npx playwright-core install chromium webkit firefox
BROWSERS=chromium,webkit,firefox npm run test:browser
```

The browser suite uses isolated local test data. It covers encrypted rooms, text and file delivery, reloads, incorrect passwords, browser storage restrictions, offline startup, keyboard access, viewport sizes and public page links. Set `CHROME_BIN` to use a local Chrome executable. Browser automation and axe are development dependencies. Production uses `npm ci --omit=dev`.

For staging instructions and environment separation, see [the deployment guide](deploy/README.md).

### Prerequisites
- Use Node.js 22 or newer. Install reproducibly with `npm ci`.

### Installation & Run

```bash
# Clone the repository
git clone https://github.com/hidayashaikh86-tech/livetext.git
cd livetext
npm ci

# Start the local server
npm start
```

Open your browser at `http://127.0.0.1:3000`.

### Local Network Sharing (Wi-Fi)
To test across devices on the same Wi-Fi network:

```bash
npm run start:lan
```

---

## ⚙️ Environment Variables

| Variable | Required | Default | Description |
|---|---|---|---|
| `HOST` | Optional | `0.0.0.0` | Bind address; use `127.0.0.1` for local-only development. |
| `PORT` | Optional | `3000` | Port for the HTTP and WebSocket server. |
| `ADMIN_SECRET` | Optional | `null` | Secret password for accessing `/admin` dashboard. |
| `SESSION_SECRET` | Optional | `ADMIN_SECRET` or a random process secret | Stable signing secret for anonymous session cookies. Set a strong random value to preserve sessions across restarts. |
| `ADMIN_USERS` | Optional | Single owner login | JSON object of named owner/moderator/viewer accounts; each account has `role` and a unique `secret` of at least 24 characters. Requires `ADMIN_SECRET` as signing key and at least one owner. |
| `ADMIN_AUDIT_PATH` | Optional | Memory only | Absolute path to a private audit JSON file outside `public`; parent directory must exist. Use persistent storage for retention across redeploys. |

---

## 📄 License

This project is open source and available under the [MIT License](LICENSE).

---

## 👤 Author

**Md Hidayatullah Shaikh**
- Website: [https://shareli.online](https://shareli.online)
- GitHub: [@hidayashaikh86-tech](https://github.com/hidayashaikh86-tech)


## v68 reliability and bandwidth improvements

See [release assessment and rollout plan](audits/shareli-v68-release.md) for verified results and remaining work.

- Current browsers use protocol 3 and retain the protocol 2 features of metadata-only create acknowledgements and reconnect sync by message ID/version. Legacy browser clients still receive the original event format.
- Message expiry sends deletion events, never a full room snapshot. Retry IDs are deduplicated per room/sender for up to six hours (bounded 5,000-entry room ledger).
- Spam counters/mutes survive socket replacement for the same session. Raw ingress is budgeted per session, IP and room; edits and typing have limits; slow-client output queues are capped.
- Versioned core assets use immutable caching; unversioned assets revalidate with ETags. Bump `BUILD_ID`, HTML asset versions and service-worker version together for each release.
- Draft preview is optional; OS-shared file batches are reviewed before sending. Core sharing, voice notes, private/password rooms, pinning, expiry, Markdown, QR and offline informational pages remain available.
- After admin login, `/admin/metrics` reports process memory and aggregate WebSocket bytes by outbound event type. Values reset on restart and exclude HTTP/CDN traffic, TLS overhead and provider billing adjustments.

Run `npm test` for acceptance tests. `audits/shareli-reproduction-checks.cjs` is a historical defect reproduction script: its PASS assertions describe the old bugs and are not current acceptance criteria.

## v70 attachment delivery and moderation

The [v73 attachment experience](audits/shareli-v73-attachment-experience.md) adds encrypted filename/type/size descriptions, bounded visible-image auto-loading and an encrypted browser cache that avoids repeat file transfers after refresh. Include `public/attachment-tools.js` when deploying.

For connection errors and the current admin dashboard, see the [v71 deployment troubleshooting guide](audits/shareli-v71-deployment-fix.md). Run `npm run check:deployment -- https://your-host` after deploying; use `npm run dev` for local backend auto-restarts.

See [v70 release and setup guide](audits/shareli-v70-release.md) for verification, deployment steps and remaining work. Protocol 3 adds on-demand encrypted binary attachment delivery and signed anonymous sessions. Users can report a message or hide its sender; admins can review metadata-only reports and temporarily mute the reported identity. Optional named admin roles and bounded file-backed audit history are available. Existing protocol 1/2 clients remain compatible but do not receive all bandwidth savings.

Configure secrets through the hosting provider's environment settings, never in public assets or source control. `ADMIN_USERS` has this shape (replace every placeholder with an independently generated secret):

```json
{"operator":{"role":"owner","secret":"REPLACE_WITH_UNIQUE_RANDOM_SECRET"},"support":{"role":"moderator","secret":"REPLACE_WITH_ANOTHER_RANDOM_SECRET"},"observer":{"role":"viewer","secret":"REPLACE_WITH_THIRD_RANDOM_SECRET"}}
```

Without `ADMIN_USERS`, the existing `ADMIN_SECRET` owner login continues to work. Named users sign in at `/admin`; role permissions are enforced by the server. To revoke an account, remove it or rotate its secret and restart the service. Keep at least one owner. Durable audit storage is optional and is not available merely by setting a path on an ephemeral filesystem. The report queue and room history use process memory or the configured shared Valkey/Redis cache.

The [v74 code and file preview fix](audits/shareli-v74-code-preview.md) keeps pasted code readable on receipt and refresh, adds encrypted UTF-8 file previews, and retains the v73 image/cache bandwidth protections. Deploy the full source and restart the Node service; core assets and the service worker are versioned together as v74.

## Deployment setup

Already using Enzonic, Render and Cloudflare DNS? Follow [the step-by-step setup guide](deploy/SETUP-HINDI.md). Deployment files are in `deploy/`. `npm run check:config` validates local environment settings without network access or secret output; use `-- --production` for hosted configuration checks.


## Cluster reliability (build 77)

Use one shared, non-sharded Redis/Valkey endpoint for all application nodes, with the same `SHARELI_CLUSTER_PREFIX` (default `shareli:v1:`) and session/admin secrets. This is application clustering; native Redis Cluster sharding is not supported. The Redis ACL must permit `EVAL` and the commands used by the room-commit script, including `GET`, `SET`, `DEL`, `HGET`, `HSET`, `HDEL`, and `TIME`, as well as existing Pub/Sub/presence operations. There is deliberately no unsafe fallback if scripting is unavailable.

Room state, its revision, upload-ticket consumption and file-deletion tombstones commit atomically only while the writer owns its lease. An operation that outlives the four-second lease is rejected for retry instead of overwriting newer state. A Redis command timeout invalidates that connection and fails its pending commands; writes are not automatically replayed.

Pub/Sub remains the fast delivery path. Every five seconds, each node checks revisions for its active rooms and reconciles changed snapshots, repairing missed creates, edits, deletions, pins and seen receipts without a manual refresh. Checks can take longer during outages or heavy load. Typing and transient announcements remain best effort; this is state convergence, not a durable event archive. Protocol 1/2 clients that missed an R2 file update reconnect for recovery. Modern protocol 3 clients keep their socket and receive metadata/deltas.

`/admin/metrics` includes cluster publish/unlock errors, rejected commits and reconciliation counters. R2 maintenance records failures and retries with capped backoff. Shutdown has a two-second deadline even when Redis is unavailable.

Validation:

```sh
npm test
REDIS_SERVER_BIN=/absolute/path/to/redis-server npm run test:redis
```

The second command starts an isolated authenticated local Redis process with persistence disabled and uses OpenSSL for a temporary TLS test proxy. It never connects to production Redis. It tests real Lua execution, concurrent writers, lease expiry, upload ticket atomicity, reconnects, two Node processes, certificate validation and TLS Pub/Sub.

For deployment, validate build 77 in staging first and update **all application instances**. Drain old build 76 writers during cutover: their writes do not enforce the new atomic ownership checks. Keep storage mode unchanged for this reliability rollout, verify build IDs and routing, and then evaluate storage/performance changes separately. Existing cache keys remain compatible; do not flush Redis or delete the R2 bucket.

Design references: [Redis atomic scripting](https://redis.io/docs/latest/develop/programmability/eval-intro/) and [Pub/Sub delivery semantics](https://redis.io/docs/latest/develop/pubsub/).
