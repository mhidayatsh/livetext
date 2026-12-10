# v72: repeated refresh history recovery

## Cause

History synchronization allows six requests per anonymous identity and room in ten seconds. This budget survives reconnection, intentionally. Previously the seventh request was silently discarded, while the browser already displayed Connected live. A newly reloaded page has no in-memory history, so it stayed empty even though the server retained its messages. Waiting long enough to perform a hard refresh could make that refresh appear to fix a cache problem because the rate window had expired.

## Change

- Keep the existing history rate limit and raw ingress budgets.
- Respond to throttled history requests with `syncDeferred` and a bounded retry delay. Sync has its own budget rather than being silently discarded by the generic action budget.
- The client retries on the same active socket using its current message versions. Timers are cleared on close/completion and guarded against room/socket changes.
- Show a waiting connection status until `syncComplete`; the empty-board renderer explains that history is loading rather than treating it as confirmed empty.
- Build identifiers and asset/service-worker versions are 72. Deploy frontend and backend together and restart the Node process.

## Verification

- 39 tests passed. New regression creates a retained message, opens seven consecutive connections with the same signed identity, verifies the seventh sync is deferred, then checks the exact original message returns after the advertised cooldown.
- Browser: eight consecutive ordinary reloads followed by automatic message recovery without a hard refresh; repeated again after the UI change. Active frontend URL confirmed `app.js?v=72`, with no captured warning/error logs.
- Screenshot: `shareli-v72-refresh-recovery.jpg`. Full test output: `shareli-v72-tests.txt`.

This fixes a confirmed silent-history-sync failure; it does not make expired messages or room history lost on a server restart recoverable. No production deployment or restart of the user's existing port-3000 server was performed.
