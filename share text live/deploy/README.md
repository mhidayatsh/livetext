# Shareli Build 82 deployment

[Enzonic preview-only instructions in Hindi](ENZONIC-PREVIEW.md)

## Before switching traffic

- Keep production on its existing namespace. Configure preview with its own Redis or Valkey credentials and isolated database. If a shared endpoint is unavoidable, use a separate ACL and `SHARELI_CLUSTER_PREFIX` for preview. Keep the prefix identical across replicas of the same environment. Isolate R2 and admin credentials as well.
- Place the app and cache in the same region where possible. Check host logs for restarts, out-of-memory events and 502 responses. A healthy status URL does not verify message delivery.
- Install with `npm ci --omit=dev`, set `NODE_ENV=production` and run `npm start`. Preserve Host and Origin through the reverse proxy. Pass the WebSocket Upgrade and Sec-WebSocket-Protocol headers without logging credentials. Terminate TLS and overwrite incoming proxy IP and scheme headers at the trusted edge.
- Deploy the Node backend before opening the new client to traffic. All replicas need Build 82 for the new private-room handshake. Use an isolated preview first and switch the whole release together. Avoid mixed versions. Keep the previous artifact available for rollback.
- Confirm `/api/status` reports 82. Run the routing checks below, then open a private invite in a separate browser. Verify delivery, attachment downloads, reconnects, a wrong password, and moderation. Check a fresh session and a previously installed PWA.
- Verify the final public pages and `/sitemap.xml` on production before any search submission. Keep preview deployments behind access controls or apply a site-wide noindex header there.


For the existing Enzonic + Render + Cloudflare DNS setup, follow [the step-by-step Hindi guide](SETUP-HINDI.md). Run `npm run check:config -- --production` inside the configured service environment for an offline check (does not contact R2 or print credentials).

Code is prepared locally. No cloud service, bucket, paid plan or DNS record has been created or changed. R2 integration tests use a local fake store; real R2 signing/CORS and network performance require staging validation with your account.

## 1. Stage the Node server

Use `deploy/render.yaml` as the Blueprint path, or create a **Web Service**, Node.js, **Singapore**, one paid always-on instance. Review the current compute price before creating it. A Static Site or workspace upgrade is not a substitute for paid compute.

- Root: the directory containing `server.js` and `package-lock.json`. This local repository has them at its root. If your remote repository nests them under `share text live`, use that remote subdirectory.
- Build: `npm ci --omit=dev`. Start: `npm start`. No `dist` output directory.
- Node 22 or newer. Let Render supply `PORT`.
- Preserve `SESSION_SECRET`, `ADMIN_SECRET`, and any `ADMIN_USERS` through the hosting dashboard. Never put them in Git or chat. Rotate any secrets that were previously exposed in screenshots, logs, or chat.
- Keep `ATTACHMENT_STORAGE=memory` initially; current file behaviour remains available.
- **Single-node vs multi-node routing:** By default, rooms, history, deduplication and moderation state live in process RAM (suitable only when traffic hits 1 instance). If your host routes connections across multiple runners (for example Enzonic Free's 2-node runners), set `VALKEY_URL` or `REDIS_URL` (auto-detected from `VALKEY_URL`, `REDIS_URL`, `REDIS_PRIVATE_URL`, `UPSTASH_REDIS_URL`, or a `redis://`/`valkey://` `DATABASE_URL`) so all instances synchronize room state, presence, typing, moderation, and R2 upload tickets/cleanup via Valkey/Redis Pub/Sub.
- Automatic deploys remain off while validating. Without Valkey/Redis, restarts reset room history.

Run `npm run check:deployment -- https://YOUR-STAGING-HOST` and `npm run check:routing -- https://YOUR-STAGING-HOST` from an Indian network. The deployment and routing checkers measure HTTP/handshake timings, verify single-instance `instanceId` routing across 8 clients + reconnect, and do not read existing chat history. Localhost timing is not evidence of production speed.

## 2. Configure a private R2 Standard bucket

Keep public access and the r2.dev public URL disabled. Use a dedicated bucket and a bucket-scoped object read/write credential. Add the exact staging and production origins to `deploy/r2-cors.json` and apply through R2's CORS dashboard. No wildcard origins. Add localhost only to a separate development bucket if needed.

Create an object lifecycle rule for prefix `shareli/`: delete objects **one day after creation**. This cleans abandoned uploads and ciphertext orphaned by crashes/restarts. Cloudflare lifecycle deletion is asynchronous, typically within 24 hours after the expiration value; it is not an exact one-day erasure guarantee.

Set the variables in `deploy/r2.env.example` through the hosting dashboard. Then set `ATTACHMENT_STORAGE=r2` and redeploy staging. Incomplete R2 configuration fails startup rather than silently changing storage behaviour.

Data flow:

1. Browser encrypts file + text with the existing room key.
2. Authenticated room socket requests a bounded upload ticket.
3. Browser PUTs ciphertext directly to R2. The two-minute URL signs content length/type and `If-None-Match: *`; an existing object cannot be overwritten.
4. Backend HEAD-checks byte length and ticket ownership/room, then applies existing moderation, deduplication and room quotas before publishing.
5. Near-visible attachments automatically obtain short-lived GET URLs through their authorized socket, then decrypt locally. IndexedDB reuse, previews and the explicit Data Saver preference remain available.
6. No new download grants after expiry/deletion. Existing grants may remain usable for up to 30 seconds, capped by the message's remaining lifetime. Upload tombstones are kept until PUT expiry, then obsolete objects are deleted in batches. Outages can delay deletion; lifecycle is the fallback.

Keys contain random IDs, never filenames or room IDs. Old clients retain compatibility through Node-proxied downloads, which still consume backend bandwidth. File edits currently use the existing socket transport and retire the old R2 object. Multipart/resumable uploads are not implemented.

## 3. Staging acceptance

- Two independent browsers: text/code, image, code file, document, voice note, and a file near 5 MiB; sender/receiver previews require no manual load gate.
- Repeated refresh/reconnect, room switches during upload/download, failed-send retries: no duplicates or cross-room delivery.
- Password room rejection with a wrong password. R2 objects contain ciphertext; keys stay in the browser.
- Network: file PUT/GET reaches R2 directly; Node WebSocket carries metadata. Check old browser clients too.
- Admin `/admin/metrics`: `fileStorage.mode`, `uploadedBytes`, `issuedDownloadBytes`, `deleted`, `cleanupErrors`. Issued bytes count grants, not completed downloads or provider billing.
- Expiry/deletion/lifecycle, blocked senders, mutes, rate limits, pinning and capacity.
- Compare 20 warm loads, a first visit after idle, and reconnects on Indian Wi-Fi and mobile data. Measure first usable chat. In the browser console, `getShareliConnectionTimings()` returns up to 20 duration-only records (crypto/session/handshake/sync/total). No room IDs/content/keys or telemetry transmission.
- R2 egress is free, but storage and operations are metered. Configure provider usage alerts. Application counters are not a hard spending cap.

## 4. Production cutover / rollback

Do not move DNS until staging and billing are reviewed. Existing history lives in RAM and does not automatically migrate to another host. Schedule a quiet cutover, allow temporary messages to expire and keep the prior deployment available. If uninterrupted active-room history is mandatory, implement a separately reviewed encrypted state-transfer mechanism first.

Then attach the domain, verify TLS/WebSocket routing, update exact-origin CORS if needed, and compare Indian-network timings. Never CDN-cache `/api/*`, `/ws`, or `/admin*`. Keep app/API/WebSocket on the same origin initially to preserve cookies/authentication.

Rollback by routing traffic back to the previous deployment if connection/delivery checks fail. Disabling R2 or restarting still resets current in-memory rooms. Lifecycle removes orphaned ciphertext. Do not stop a process while users depend on its retained messages.

References: [Render regions](https://render.com/docs/regions), [Blueprint](https://render.com/docs/blueprint-spec), [R2 presigning](https://developers.cloudflare.com/r2/api/s3/presigned-urls/), [CORS](https://developers.cloudflare.com/r2/buckets/cors/), [lifecycle](https://developers.cloudflare.com/r2/buckets/object-lifecycles/), [pricing](https://developers.cloudflare.com/r2/pricing/).
