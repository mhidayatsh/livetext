# Shareli: product, monetization and trust decisions

9 December 2026. Owner reports 100+ daily users and 19 simultaneous users. Production billing and performance have not been independently measured. These recommendations do not authorize new subscriptions or change the repository license.

## Recommendation

Preserve the focused sharing experience. Deploy and measure the existing bandwidth corrections before migrating the whole service. Explore encrypted, on-demand file delivery through R2 as a staged cost improvement. Start monetization with a clearly labelled static sponsorship or voluntary support, not third-party advertising inside private rooms. Keep the current license unchanged until the owner chooses an explicit licensing direction.

## Ads without damaging the experience

Use at most one clearly labelled, fixed-size ad slot on substantive guide/blog pages as an initial experiment. Reserve its space to avoid layout shifts. Keep it away from navigation, Copy, Download, Send, upload controls and QR actions. No popups, interstitials, autoplay or forced ad viewing. Do not tell users to click ads to support the service. Measure page performance and task completion before/after any experiment; remove the slot if it obstructs use or materially harms performance.

Do not load an ad network's scripts on a private-room page: third-party scripts execute in a sensitive browser context. Public chat is also a poor first placement because user-generated content requires moderation for advertising policy compliance. A self-hosted sponsor logo/text link with no tracking script is a simpler starting point, but requires a real sponsor agreement. No placeholder sponsor, ad account or payment integration was installed.

Revenue estimate: eligible monetized pageviews / 1,000 × observed page RPM. Daily users are not pageviews; chat users may never visit an ad-bearing article. There is no credible guaranteed revenue estimate yet. Recover costs with measured net receipts rather than assuming all traffic monetizes.

Sources: [Google ad placement policies](https://support.google.com/adsense/answer/1346295?hl=en), [UGC responsibilities](https://support.google.com/adsense/answer/1355699?hl=en).

## Hosting alternatives

| Option | Benefit | Tradeoff | Decision |
|---|---|---|---|
| Existing Render app with current fixes | Lowest migration risk; preserves current protocol | File fan-out and base64 overhead remain | First deploy and measure |
| Render for rooms + R2 for encrypted attachments | R2 has free egress and a Standard free allocation | Requires upload/download authorization, expiry enforcement, quotas, retry and client changes; storage/request charges can apply | Best next prototype |
| Workers + Durable Objects + R2 | Room-oriented realtime architecture, hibernating sockets, free allocations | Backend rewrite; compute/request/storage limits; free-limit exhaustion causes failures | Consider after prototype and load test |
| Another free host with same design | May temporarily provide a larger allowance | Does not remove repeated file delivery or guarantee availability | Avoid quota-hopping as the long-term strategy |

R2 Standard free allocation currently includes 10 GB-month storage, 1 million Class A and 10 million Class B operations monthly; internet egress is free. This is not unlimited free operation. Downloads must be delivered from the storage/delivery path rather than proxied back through Render, or Render egress remains. Decryption keys must stay client-side. Short message expiry must be enforced at authorization time, not only by eventual storage cleanup. Update the RAM-only privacy disclosure before moving attachments to object storage.

Durable Objects are available on Workers Free with SQLite storage; their free limits include 100,000 requests and 13,000 GB-s duration per day. Design socket hibernation and room-state restoration before promising equivalent behavior. These allocations alone cannot establish whether Shareli's real workload fits.

Sources: [R2 pricing](https://developers.cloudflare.com/r2/pricing/), [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/).

## Professional product priorities

The current dark theme, compact workspace and recognizable wordmark form a reasonable base. Visual appearance cannot establish whether software was AI-generated. Generic-looking security claims and inconsistent controls are more damaging to trust than the choice of development tool. Prioritize specific, accurate copy, consistent spacing/icons, readable mobile labels and predictable delivery/error states over decorative animation.

| Priority | Capability | Acceptance criterion |
|---|---|---|
| Immediate | Deploy tested fixes and capture real performance | Compare provider egress with app counters; test public/private sharing and mobile layout |
| Immediate | Reversible moderation and operational visibility | Delivered locally in this change; see below |
| Next | Encrypted on-demand binary attachments | No full file downloads merely to list history; preserve preview, voice, batches, expiry and downloads |
| Next | Report/block workflow | Report selected content only with explicit user consent; do not imply the server can inspect all private chats; track disposition without collecting excess content |
| Next | Signed anonymous sessions and targeted temporary mutes | Survive reconnect, resist trivial identity rotation, preserve legitimate college/office shared-network use |
| Next | Admin account separation and audit retention | Individual roles, stronger authentication, revocation and bounded retention; current admin uses a shared secret |
| Next | Real-device accessibility and performance | Test 320px/390px, keyboard and screen reader, slow network, low-end phone, microphone/camera denial and OS share flow |
| Later | Optional paid team administration/custom branding | Validate demand; retain existing core sharing features |

Suggested performance goals, not measured results: p75 LCP <=2.5s, INP <=200ms, CLS <=0.1; establish send-to-ack targets against measured region/network conditions. Track upload failure rate, reconnect rate, p95 acknowledgement latency, memory and egress per delivered MiB. Do not infer speed from 19 connected users or a passing unit suite.

## Implemented in this follow-up

- Admin can pause a room's creates, file submissions, edits and live drafts for 10 minutes, and resume early. Existing content and deletion remain available. The pause survives reconnects while the process lives; new submissions get a clear error. The setting expires automatically by timestamp and resets on restart. It does not cap history-download bandwidth.
- Existing viewers receive pause/resume announcements. Current live draft previews are cleared when paused.
- Admin dashboard presents outbound event totals and percentages, throttle/slow-client counts, and the latest 100 admin actions. Actions contain timestamps, action names, room identifiers and outcomes, not message bodies or IPs; stored only in RAM.
- Unknown admin actions return 400. Pause/resume actions require admin authentication, POST and CSRF; missing rooms return 404.
- Fixed unescaped `success=pruned_...` query content in the authenticated admin success banner by parsing its count as a number.
- Added SECURITY.md with private reporting, threat model, verification procedure and limitations. Corrected README's claim that encryption can be fully verified in ten seconds.

No private-message decryption access, ads, payment collection, hosting migration, repository visibility or license changes were made. New admin UI has HTTP/integration coverage; real-device visual acceptance remains outstanding. See the acceptance suite for pause/reconnect/resume/history and reflected-HTML regression coverage.

## Open source and copying

The repository currently includes an MIT license, including permission to copy, modify, distribute and sell copies subject to its notice requirements. That permission is broader than the owner's stated desire to prevent copying. Making a repository private does not make frontend JavaScript secret, and changing future terms does not simply withdraw permissions already granted for earlier distributed copies. Existing contributor rights also need review before relicensing.

If preventing authorized commercial clones is the primary business priority, consider a private backend and deliberately licensed/public client or crypto components for future development. This is a business/licensing decision to make explicitly, not an automatic code fix. Do not describe a source-available license restricting commercial use as open source. Keeping MIT is appropriate only if reuse is acceptable and adoption/community benefits outweigh cloning concerns.

If keeping the project open, maintain clear authorship, release history and brand identity. Source code cannot guarantee exclusivity; operational reliability, documentation, trust and community matter. Protect secrets regardless of repository visibility.

A security blog is useful transparency but is not a substitute for source review or an independent assessment. Publish the threat model, admin capabilities, metadata collected, expiry limitations, current release and a private vulnerability-reporting contact. Never claim an audit or certification that has not happened.

Source: [GitHub licensing documentation](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/licensing-a-repository), plus the project's existing LICENSE. Obtain qualified advice before making a consequential licensing change.
