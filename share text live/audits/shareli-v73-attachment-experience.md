# v73: recognizable files, bounded previews and refresh reuse

## User experience

New attachment cards show the filename, category and original file size before transferring the body. Categories include image, video, audio, code, PDF, text, archive and file. File descriptions are separately encrypted with the room key; the server forwards bounded ciphertext rather than learning private filenames/MIME types. Names are rendered as text, not HTML. Labels are sender-provided descriptions, not a malware or file-type verification guarantee.

Small raster images automatically load when visible, up to 256 KiB of measured transfer size each and 1 MiB per browser tab per hour. The budget survives page reloads through session storage. Supported Data Saver/slow-connection signals prevent automatic fetches. Room options allows auto-loading to be disabled. No video/audio autoplay was introduced; larger files and non-images require a click. This avoids restoring the earlier download-everything fan-out behavior.

Successfully sent/opened encrypted attachments are saved in a best-effort IndexedDB cache. A 24 MiB application budget accounts conservatively for ciphertext string storage. Entries are keyed by room, message ID and version; they are used only when the server lists that retained message and its expiry has not passed. Versions cannot reuse another version's body. Ciphertext, not plaintext or room keys, is stored in this cache. Expired entries are pruned on later cache operations; old data may remain on disk while the application is closed. Public rooms remain non-confidential.

After ordinary refresh, available cached bodies decrypt locally without another file fetch. Sender acknowledgements also populate the cache. Storage refusal/quota pressure, eviction, expiry or clearing the cache can require loading again. Room options exposes “Clear saved attachment cache”. Cache size is an application-level bound, not an exact total browser disk-use claim.

Older messages without an encrypted description retain an explicit fallback card. They cannot show the original filename/type before their body is first loaded. Deploy client and server together for new descriptions to work.

## Verification

- 42 automated tests pass: encryption/binary round trip, encrypted description forwarding, cache hydration/version misses, rejecting plaintext/expired/oversized cache writes, file classification, auto-load size/type policy and all prior refresh/security regressions.
- Browser: receiver saw `CODE`, `shareli-ux-example.py` and 49 B before loading. Sender and recipient both retained the loaded code file after ordinary reload.
- Browser: a 25 KB PNG automatically displayed for the other identity; the image remained visible after reload.
- Browser: switching auto-load off and clearing the cache restored manual image/file cards on reload. The manual setting persisted. Final controls and cards were checked at 390px.
- No captured console warning/error in the recipient test. Evidence: `shareli-v73-file-card-mobile.jpg`; test log: `shareli-v73-tests.txt`.

## Scope

This is implemented locally, not deployed to production. No file-sharing features were removed. Existing copy/share/download controls remain. There are no generated thumbnails, external object storage or resumable transfers in this release. Real savings depend on actual file opens, browser cache availability and legacy-client traffic; no billing percentage is promised.

Restart the Node process and deploy the complete v73 source, including the new `public/attachment-tools.js`, before testing live. The service worker now bypasses the browser HTTP cache on localhost so development reloads do not keep an earlier same-version script.
