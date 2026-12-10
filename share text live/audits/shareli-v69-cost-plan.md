# Shareli v69: mobile header and bandwidth response

9 December 2026. Local changes only; no production deployment or billing changes made.

## Delivered

Restored the full SHARELI mobile wordmark. Room details wrap beside it at 390px and stack at 320px, keeping status and menu controls inside the viewport. Existing features remain. CSS, HTML asset URLs, server build ID, service worker and cache assertions now agree on v69. Browser checks covered 320px and 390px. All 29 automated tests passed after the version update.

Preview: [390px header](shareli-v69-header-390.jpg).

A direct public homepage fetch on this date returned `styles.css?v=66` and `app.js?v=66`. This proves the public frontend still references v66, not the backend's exact version. Local v68 bandwidth fixes are included in v69 but must not be assumed active in production.

## Reported usage and diagnosis limits

Owner reports 100+ daily users, 19 simultaneous users, a 5 GB allowance, and 6 GB used in one hour. These figures have not been independently reconciled with Render's dashboard or billing period.

The implementation transfers file data as base64 inside encrypted JSON which is itself base64 encoded: approximately 1.78 times the binary size. If 19 sockets are in the SAME room, a 5 MiB file sent to the other 18 costs approximately 160 MiB outbound before history, control events and framing. Users in different rooms do not all receive that file. New tabs/reloads also receive retained history. The old expiry path could resend retained files whenever a message expired; the local fix sends a small deletion event instead. This is a credible amplification mechanism, not proof of the composition of the reported 6 GB.

## Immediate rollout and measurement

1. Release the tested v69 backend, frontend and service worker together using the existing deployment workflow. A restart loses RAM-only room history; schedule accordingly. Keep the prior revision available for rollback.
2. Verify public asset URLs show v69 and authenticated `/admin/metrics` reports buildId 69. Existing open clients may need to reload to use protocol 2.
3. Compare Render's service Metrics > Outbound Bandwidth traffic categories with Billing's monthly workspace total. Confirm the 6 GB is an hourly increment, not the graph's cumulative total or a rate in different units.
4. Record app counters at the start and end of a representative 15–60 minute window: outboundBytes, inboundBytes, byType, connections, resumedMessages, throttled and slowClients. Subtract snapshots only within the same process uptime. These counters cover app WebSocket frames, not all provider-billed traffic.
5. High history traffic points to joins/reloads; high newMessage traffic points to actual file delivery/fan-out; high updateMessage traffic suggests repeated edits. Inspect connection churn and throttle counts before concluding spam. Avoid storing private content for diagnosis.

## Pricing and budget

Official sources checked on this date:

- [Render outbound bandwidth](https://render.com/docs/outbound-bandwidth): Hobby includes 5 GB, Pro 25 GB; public internet overage is $0.15/GB. WebSocket responses count, inbound traffic does not. Without a payment method, exhausted bandwidth causes services to spin down until next month; with one, additional usage is billed.
- [Render pricing](https://render.com/pricing) and [plan announcement](https://render.com/changelog/updated-plans-for-render-workspaces): Pro workspace subscription is $25/month plus compute. Workspace plan and service CPU/RAM plan are distinct; confirm which dashboard upgrade is being considered.

Illustrative monthly workspace-plus-egress cost, excluding compute, tax and other services:

| Monthly outbound GB | Hobby | Pro |
|---|---:|---:|
| 25 | $3.00 | $25.00 |
| 180 | $26.25 | $48.25 |
| 4,320 | $647.25 | $669.25 |

Formula: workspace fee + max(0, outbound GB - included GB) × $0.15. The 180 GB scenario assumes 6 GB for ONE hour every day for 30 days. The 4,320 GB scenario assumes 6 GB/hour continuously for 30 days; neither is a forecast. At that hourly rate, 25 GB lasts about 4.2 hours. Pro adds only $3 worth of included bandwidth compared with Hobby; buy it for required platform features, not as an unlimited-bandwidth solution. Linking payment enables overage costs rather than controlling them.

## Next architecture work, not yet implemented

First separate attachment metadata from encrypted file bodies and fetch bodies only when requested; preserve previews, file download, voice, batches, expiry and private-room access. Use encrypted binary bodies to remove nested base64 overhead. Select storage/delivery after measuring actual volumes and retention needs; moving bytes elsewhere does not automatically make them free. Keep decryption keys client-side and enforce short-lived access and expiry. Test old-client compatibility and interruption/resume before migration.

Introduce configurable outbound budgets and abuse detection, with visible retry behavior and monitoring. Any hard cap trades availability against spend, so choose the budget explicitly; the existing ingress limits alone do not bound total egress after fan-out. Do not silently remove file sharing or lower existing limits as a substitute for architecture work.

## Recovering costs

At 100+ daily users, start with voluntary support and a small community/college sponsor rather than assuming display ads will fund heavy file traffic. Keep existing sharing features free; optional future team administration/custom branding can be paid additions. These are proposals, not payment or advertising integrations already installed.

Use net receipts after payment fees: required supporters = ceiling(actual monthly operating cost / net contribution per supporter). Example only: a ₹3,000 bill needs 30 supporters contributing ₹100 net each per month. Daily users are not the same as unique monthly users or willing subscribers. Validate willingness before relying on that income. Set a funding target from the measured bill plus a buffer, not the $25 workspace fee alone.
