# v74: readable code and recognizable attachments

## Problem and fix

The server serializer classified every encrypted body longer than 40,000 characters as a file, even if the sender explicitly marked it as text. Protocol 3 then stripped that body from receipt/history and displayed a manual attachment loader. Explicit `isFile: false` now survives serialization. Pasted code and text arrive inline, including after edits and reconnect/history sync.

Inline text is capped at 350,000 wire characters on create and edit, enough for the existing 50,000 UTF-16-character composer after UTF-8/base64 encryption. Oversized clients receive an error suggesting a file upload. Text/file memory reservations and existing spam controls remain in place; large payloads cannot simply claim to be text to bypass file controls.

Supported UTF-8 code/text file uploads carry a separately encrypted preview alongside filename, type and size. A sender decodes only the first 2,400 bytes, with a maximum of 1,200 characters / 24 lines displayed. Receivers can read and copy it before downloading the full body. Partial previews are labeled explicitly. Unsupported/binary encodings keep the typed file card. HTML/source files are rendered using textContent, never executed. Previews remain visible after loading or restoring a cached original.

Encrypted description ciphertext is capped at 6,144 characters and accounted for in room memory. If the client exceeds that bound it falls back to a description without preview. No plaintext filename or preview is added to server-side metadata.

Small visible raster images retain v73 auto-loading (256 KiB each, 1 MiB/tab/hour, respecting supported Data Saver signals); loaded/sent ciphertext retains the bounded encrypted cache. Larger media is identified before the user opts to fetch it. Videos/audio do not autoplay. Very long pasted code shows a readable initial section with existing expand/copy/wrap controls, avoiding thousands of rendered lines at once.

## Validation

- 44 automated tests pass, including long encrypted code receipt/edit/history/reconnect, oversized inline text rejection, UTF-8 preview boundaries and binary exclusions, encrypted description binary transport, and prior quota/security/refresh regressions. See `shareli-v74-tests.txt`.
- Two local browser identities: a roughly 38 KB / 1,199-line Python message appears immediately on the receiving identity, with syntax highlighting and no attachment loader. Normal reload retains the inline code.
- A 49-byte Python file displays its entire code preview before loading. Loading the original preserves its preview, and another normal reload restores the cached original and download controls.
- Responsive 390px check: no document-level horizontal overflow; both pasted code and file preview remain readable. Screenshot evidence: `shareli-v74-code-preview-mobile.jpg` and `shareli-v74-file-preview-mobile.jpg`.
- No v74 console warnings/errors were captured during the local browser check. Older test-tab v73 reconnect warnings were not counted as current-release errors.

## Deployment and limits

Implemented and tested locally only; not pushed or deployed. Deploy the complete source, including `public/attachment-tools.js`, and restart the Node service. Client scripts, stylesheet references, service-worker cache and server build ID are v74.

Older retained files without encrypted descriptions cannot reveal type/name/preview until their original is loaded. New previews are bounded, not complete document viewers for PDF/Office/video. Cache reuse is best effort and requires the same room/message/version and unexpired server history. The server's existing temporary in-memory message retention still applies across process restarts. No claim is made about production bandwidth savings until measured after deployment.
