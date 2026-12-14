# Shareli v76 — aapke existing accounts ke liye setup

Aapka current setup: Shareli Enzonic par live hai; Render par pehle deployment tha jo limit par ruk gaya; Cloudflare domain ka DNS manage karta hai. Naya Render/Cloudflare account zaroori nahi. Cloudflare DNS aur R2 alag services hain.

## Abhi kya ready hai

Code local project mein ready hai, live par push/deploy nahi hua. 12 December 2026 ko ek read-only check mein `https://shareli.online` ne build **75**, protocol **3** report kiya. Status HTTP 13,214 ms, session HTTP 11,015 ms aur existing-session WebSocket handshake 12,275 ms tha. Yeh ek machine se ek sample hai, users ka average ya geographic root-cause proof nahi.

v76 session aur WebSocket ko ek handshake mein establish kar sakta hai, aur history request pehle bhejta hai. Automatic attachment previews preserve hain. Optional R2 mode file ciphertext browser se direct storage bhejta hai; DNS alone yeh kaam nahi karta. Text, metadata, app assets aur legacy clients ka traffic Node host par rahega.

## Step 1 — Enzonic par v76 update (R2 ke bina bhi chalega)

1. Apne Git client mein isi Shareli project ke changes review karke connected repository/branch par commit aur push karein. Secrets, `.env`, `node_modules` ya personal files add na karein. Runtime ke liye `server.js`, **poora `lib/`**, **poora `public/`**, `package.json`, `package-lock.json`, aur `scripts/` zaroor publish hon. Sirf `app.js` upload karna enough nahi.
2. Enzonic project settings mein apne existing server project ko use karein. Provider UI labels badal sakte hain; aapke shared settings ke hisaab se intended values:

| Setting | Value |
| --- | --- |
| Framework/runtime | Node.js, **server** mode |
| Node version | 22 or newer |
| Root directory | Jahan `server.js` aur `package.json` hain; remote repo mein nested hain to `share text live`, warna blank/repository root |
| Install command | `npm ci --omit=dev` |
| Build command | `node --check server.js` (is app ko frontend bundling build nahi chahiye) |
| Start command | `npm start`; field na ho to package ka start script use hona chahiye |
| Output directory | Blank/default for server; **`dist` nahi** |
| Health path, agar option ho | `/health` |
| Instances | 1 |

3. Environment variables mein `NODE_ENV=production`, `HOST=0.0.0.0`, `ATTACHMENT_STORAGE=memory` rakhein. Provider ka `PORT` preserve karein. `ADMIN_SECRET`, `SESSION_SECRET` (random 32+ char string), aur agar multi-node routing (jaise Enzonic ke 2 runners) active hai to Enzonic Databases se free **Valkey** create karke `VALKEY_URL` (ya `REDIS_URL`) set karein. Purane `ADMIN_SECRET` ko agar kabhi screenshot/chat mein dikhaya ho to rotate kar lein.
4. `VALKEY_URL` / `REDIS_URL` set hone par saare runner nodes (fr/eu) shared room history, presence, typing, mute/rate limits, aur R2 upload tickets automatically sync karte hain — koi paid Render upgrade ya external host switch zaroori nahi.
5. `SESSION_SECRET` pehle unset tha to server `ADMIN_SECRET` ya cluster-shared secret fallback use karta hai, lekin production mein stable 32+ char `SESSION_SECRET` set karna best practice hai. Admin secret unset ho to developer admin login available nahi hoga.
6. Low-traffic time mein deploy karein. RAM-only mode mein restart se room history reset hoti hai; Valkey mode mein active messages unke configured expiry timer tak preserved rehte hain.
7. Build log mein `server` mode verify karein. Browser mein `https://shareli.online/api/status` kholein: `service: "shareli"`, `buildId: "77"` (number/string representation vary kar sakta hai), `protocol: 3` milna chahiye.
8. Local terminal mein project directory se run karein:

```sh
npm run check:deployment -- https://shareli.online
npm run check:routing -- https://shareli.online
```

Expected: build 77, session 204, existing-session aur one-step WebSocket dono **101 PASS**. Is command se existing chats read nahi hote. Two tabs mein dummy text, Python/code file, image aur refresh test karein. Public room ke bajay test private room use karein.

Agar live ab bhi build 75 hai to deployed commit/root directory check karein. HTML ki jagah `/api/status` JSON na mile, `/api/session` 404 ho, ya WebSocket 200 ho: server routing/backend deployment correct nahi. Browser hard refresh backend deployment ko update nahi karta. `Cannot find module aws4fetch` ka matlab dependency/lockfile installation missing hai.

## Step 2 — existing Render account ka correct option chunein

1. Render dashboard → existing Shareli service → Settings mein **region** dekhein. Billing → monthly usage mein dekhein limit **outbound bandwidth**, **free instance hours**, ya **build minutes** ki thi. Yeh teen alag limits hain.
2. Existing service **Singapore** mein hai to use reuse karein. Region alag hai to same account mein New → Web Service bana kar Singapore select karein. Render existing service ka region in-place change nahi karta. Pehle default `onrender.com` URL par test karein; production DNS abhi Enzonic par rehne dein.
3. Production ke liye smallest suitable **paid Web Service compute** choose karein, dashboard mein current price/tax dekh kar. `deploy/render.yaml` Starter + Singapore ka template hai; checkout/purchase abhi automatically nahi kiya gaya. Workspace Pro upgrade aur Web Service compute upgrade alag hain. Workspace upgrade se Free instance limitations automatically nahi hatengi.
4. Agar abhi payment nahi karna hai, Step 1 ka Enzonic update use kar sakte hain. Render Free + R2 bhi unrestricted always-on production guarantee nahi hai; existing quota/sleep limits remain. R2 existing exhausted bandwidth ko reset nahi karta, aur paid compute unlimited bandwidth nahi deta.
5. Node service settings: root same rule, Build `npm ci --omit=dev`, Start `npm start`, Node 22+, health `/health`, single instance, initial `ATTACHMENT_STORAGE=memory`. Automatic deploy temporarily off rakhein jab staging validate kar rahe hon. Existing admin/session settings preserve karein.
6. Default Render URL par `npm run check:deployment -- https://YOUR-SERVICE.onrender.com` run karein. Actual URL replace karein. Two-browser test pass hone ke baad next step.

[Render free limits](https://render.com/docs/free) · [Regions](https://render.com/docs/regions) · [Current pricing](https://render.com/pricing)

## Step 3 — existing Cloudflare account mein R2 enable karein

DNS ya nameservers change karne ki zarurat is step mein nahi hai.

1. Cloudflare dashboard → Storage & databases → R2 → Overview. R2 subscription inactive hai to provider ka activation/checkout flow complete karein. Included free usage hota hai, lekin R2 unlimited free storage/requests nahi hai. Billing terms aur payment requirement aap dashboard mein review karein.
2. Ek dedicated bucket banayein, jaise `shareli-files-stage`. **Standard storage**, default jurisdiction use karein. Current integration normal account S3 endpoint use karti hai; EU/FedRAMP/US jurisdiction-specific bucket na select karein. Location hint available ho to suitable Asia hint choose kar sakte hain, lekin exact city guarantee nahi.
3. Bucket **private** rakhein. Public `r2.dev` access/custom public domain enable na karein. Objects browser mein encrypted hote hain, aur app short-lived signed URLs deta hai.
4. Bucket → Settings → **Object Lifecycle Rules → Add rule**: name `shareli-cleanup`, prefix `shareli/`, objects ko creation ke **1 day** baad delete. Save. Yeh restart/failed-upload orphan cleanup hai; lifecycle deletion asynchronous hai, exact 24-hour erasure guarantee nahi.
5. Bucket → Settings → **CORS Policy → Add/Edit → JSON**. `deploy/r2-cors.json` ka content paste karein. `AllowedOrigins` mein actual Render staging origin add karein. Example:

```json
[
  {
    "AllowedOrigins": [
      "https://shareli.online",
      "https://YOUR-SERVICE.onrender.com"
    ],
    "AllowedMethods": ["GET", "PUT", "HEAD"],
    "AllowedHeaders": ["content-type", "if-none-match"],
    "ExposeHeaders": ["Content-Length", "ETag"],
    "MaxAgeSeconds": 3600
  }
]
```

`YOUR-SERVICE` actual naam se replace karein. Origins mein trailing slash/path nahi. Agar Enzonic preview URL par test kar rahe hain to uska exact origin bhi add karein. `*` na use karein. Yeh dashboard JSON hai, CLI wrapper format alag ho sakta hai.

6. R2 Overview → Account Details → API Tokens → Manage. **Object Read & Write**, sirf isi bucket tak scoped token banayein. Application ko bucket-admin permission nahi chahiye. Access Key ID aur Secret Access Key password manager mein save karein; secret dobara visible nahi hota. Account ID bhi note karein. Generic Cloudflare API token ko R2 Secret Access Key field mein na daalein.
7. Render staging service → Environment mein yeh set karein:

| Variable | Kya bharna hai |
| --- | --- |
| `ATTACHMENT_STORAGE` | `r2` |
| `R2_ACCOUNT_ID` | Cloudflare ka 32-character account ID |
| `R2_BUCKET` | Exact bucket name |
| `R2_ACCESS_KEY_ID` | R2 token ka Access Key ID |
| `R2_SECRET_ACCESS_KEY` | R2 token ka Secret Access Key |

Existing admin/session variables same rakhein. R2 secrets browser JavaScript, public files ya chat mein nahi daalne. Save + staging redeploy karein.

8. Agar provider shell available hai: `npm run check:config -- --production` run karein. Yeh values ki shape aur missing settings check karta hai; secret values print nahi karta aur cloud resources create nahi karta. Local optional env file ke liye `node --env-file=.env scripts/check-config.js --production` use kar sakte hain. Plain `npm start` `.env` automatically load nahi karta; hosting dashboard variables directly inject karta hai.

[R2 activation](https://developers.cloudflare.com/r2/get-started/) · [Credentials](https://developers.cloudflare.com/r2/api/tokens/) · [CORS](https://developers.cloudflare.com/r2/buckets/cors/) · [Lifecycle](https://developers.cloudflare.com/r2/buckets/object-lifecycles/)

## Step 4 — R2 staging ko real browsers se verify karein

1. Do separate browsers mein same test private room open karein. Text/code, Python file, image, PDF, voice note aur near-5 MiB file bhejein. Data Saver off ho to visible attachments automatically receive honi chahiye; audio/video autoplay nahi karna chahiye.
2. Refresh/reconnect ke baad preview aur download work karein. File receive karte waqt room switch karke dekhein: doosre room mein file nahi aani chahiye.
3. DevTools Network mein file PUT/GET `r2.cloudflarestorage.com` par jana chahiye; Node WebSocket file metadata carry kare. Agar CORS/403 error aaye to exact origin, credentials, bucket jurisdiction, machine clock aur signed headers check karein. Signed URLs share na karein.
4. `/admin` login karke storage mode `R2 files` check karein. Authenticated `/admin/metrics` mein `fileStorage.mode` = `r2`; upload/download-grant counters badhen. Counters provider billing ke equal nahi hain.
5. Short expiry aur manual deletion test karein. New downloads expiry ke baad deny hone chahiye. Already-issued URLs briefly valid ho sakte hain; cached/downloaded user copies recall nahi hoti. Cleanup/lifecycle bhi verify karein.
6. Indian mobile data aur Wi-Fi par old/new deployment compare karein. Browser console ka `getShareliConnectionTimings()` first sync tak duration samples deta hai; file-load completion ismein include nahi hai. One successful localhost/CLI result real-world performance proof nahi.

Real R2 tests abhi account/config ke bina execute nahi hue hain. Local simulated integration tests pass hona live CORS/signature verification ka substitute nahi hai.

## Step 5 — shareli.online ko Render par switch karein

Sirf staging pass aur billing acceptable hone ke baad:

1. Render service → Settings → Custom Domains → `shareli.online` add karein. Dashboard jo exact DNS record/target bataye use note karein; IP guess na karein.
2. Cloudflare → existing domain → DNS mein website ke applicable A/CNAME/AAAA records ko Render instructions ke according update karein. MX/email/TXT records aur nameservers ko untouched rakhein. Previous website records note kar lein for rollback.
3. Render ke dashboard instructions ke mutabik website CNAME ko actual `onrender.com` hostname par set karein; verification ke liye DNS only rakhein. Sirf affected website host ke conflicting A/AAAA records resolve karein, unrelated subdomains ko change na karein. Render domain verify aur TLS certificate ready hone dein. Uske baad proxy enable karna optional hai; existing strict TLS protection ko reduce na karein. App, API aur WebSocket same origin par rakhein. `/api/*`, `/ws`, `/admin*` ko CDN Cache Everything rule mein include na karein.
4. Low-traffic cutover plan karein. Purane active rooms Enzonic RAM mein hain; unki history Render par automatically transfer nahi hogi. Bina data interruption chahiye to pehle active messages expire hone dein aur planned switching window announce karein. DNS propagation ke dauran users temporarily alag backends par pahunch sakte hain.
5. `npm run check:deployment -- https://shareli.online` aur two-browser receiving repeat karein. Pehle ke Enzonic deployment ko tab tak available rakhein jab tak domain, file sharing aur expiry stable verify na ho.
6. Render Billing aur R2 usage regularly dekhein. R2 egress zero-priced hai; storage/operations aur Node outbound traffic still metered hain. Legacy browsers/file edits Node bandwidth use kar sakte hain. Usage alerts hard spending cap nahi hain.

Rollback: saved website DNS records se old backend restore karein if required. RAM history kisi bhi direction mein merge/restore nahi hoti. In-use R2 bucket ko delete na karein; lifecycle ko orphan cleanup handle karne dein.

[Render custom domain instructions](https://render.com/docs/custom-domains) · [Cloudflare DNS on Render](https://render.com/docs/configure-cloudflare-dns) · [R2 pricing](https://developers.cloudflare.com/r2/pricing/)

## Aap mujhe agle step ke liye kya bata sakte hain

Sirf non-secret details: existing Render service ka region, instance type, exact quota warning text aur `onrender.com` URL. Saath mein R2 Overview ka status (not activated / active). Password, API token, Secret Access Key ya signed file URL mat bhejein. In details se existing service reuse vs new Singapore service ka exact next step decide hoga.
