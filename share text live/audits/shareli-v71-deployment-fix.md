# v71: connection diagnosis and admin redesign

## Confirmed on 10 December 2026

- Local port 3000 was owned by `node server.js`, PID 60698, started on 9 December at 11:34. Its working directory is this project. POST `/api/session` returned 404 even though the current source implements that route. This is an old in-memory backend serving newer files from disk. Reloading Chrome alone cannot restart Node.
- The deployed `https://livetext.enzonic.dev/health` returned `OK`. A WebSocket Upgrade request to `/` returned HTTP 200, `Content-Type: text/html`, `X-Enzonic-Cache: HIT`, deployment `01m9dpcr5hbmbd9a0yz326w5yy`. That is not a WebSocket handshake. It indicates the request was handled as a static/cached page; the exact provider-side routing configuration has not been inspected.
- User-supplied build log explicitly says **mode: server**, commit `8d84129`; therefore server-mode detection alone is not the missing step. The supplied output directory is `dist`, which does not exist in this Node project.
- The screenshots show different deployed frontend builds (66 and 69) and local frontend 70. They are not one synchronized release.

## Implemented

- Build 71: dedicated `/ws` endpoint for the frontend, avoiding the app-shell path. Ordinary HTTP requests to `/ws` receive an uncached 426 diagnostic; a valid authenticated Upgrade receives 101. Legacy root-path clients remain supported.
- Uncached `/api/status` identifies the backend build and protocol without exposing credentials or user data.
- Session bootstrap accepts only the expected HTTP 204, rather than accepting a proxy's 200 HTML fallback. Missing routes display a restart/redeploy explanation and retry less frequently.
- `npm run check:deployment -- https://your-host` checks backend identity, session creation and a real WebSocket upgrade. It sends no chat message and prints no cookies.
- `npm run dev` uses Node watch mode for local backend development. The new lockfile supports `npm ci`.
- Admin dashboard: responsive overview, build/protocol/account context, open-report and audit status, section navigation, clearer metrics and accessible focus/touch targets. Muted identities are counted from abuse records rather than connected tabs. Read-only report actions no longer incorrectly say an open report was reviewed. Refresh pauses while searching/composing/reviewing audit details and while the tab is hidden.

## Local restart

In the terminal running the old server, press Ctrl+C and run `npm start` again from this project directory, retaining the existing environment configuration. For development use `npm run dev`. Restarting clears in-memory rooms/history. A fresh v71 server was verified on port 3471; the existing user-owned port-3000 process was not replaced with a test process or test admin credentials.

Then open `/api/status` and confirm `buildId: "71"`; reload the chat. If a stale frontend remains, close old app tabs and reload after the service worker updates. Clearing site storage is not the first fix because it can remove local room keys and preferences.

## Enzonic settings and rollout

| Setting | Value for this application |
|---|---|
| Framework | Node.js, server mode (already confirmed) |
| Node | 22 LTS is suitable |
| Root directory | The directory containing `package.json`, `server.js`, `lib` and `public`. Keep `share text live` only if that folder exists inside the deployed Git repository. |
| Install | `npm ci`, with the new `package-lock.json` committed |
| Build | No compilation needed; remove the `npm install` build override. If the panel insists on a command, `node --check server.js` is a validation-only command. |
| Output directory | Remove `dist`; this application has no static build output. Use the Node server preset, not a public-directory-only export. |
| Start command | `npm start` / `node server.js` |
| Host / port | `HOST=0.0.0.0`; use the platform-provided `PORT`. |

Deploy the complete project including `lib`, `public`, server and package files together. Keep the existing private admin/session environment secrets. For this in-memory architecture, use one running instance unless shared state/routing is deliberately implemented.

After deploying, `/api/status` must show build 71 and the deployment checker must report 101. If it still returns 200 or 426 for Upgrade, ask Enzonic support to inspect WebSocket upgrade forwarding and static cache bypass for `/ws`; include the response status, deployment ID and request ID, never cookies or admin secrets. Successful ordinary HTTP health checks do not prove WebSocket routing works.

Provider reference: https://enzonic.com/cloud/deploy documents server mode for WebSocket applications. No hosting settings, production deployment or provider account changes were made in this local implementation.

## Verification

38 automated tests pass, including the explicit `/ws` authenticated handshake and non-upgrade response. Local deployment checker passes (204 session, 101 WebSocket). Browser chat shows Connected live. Admin overview visually checked at 1360px and 390px; evidence in `shareli-v71-admin-desktop.jpg` and `shareli-v71-admin-mobile.jpg`.
