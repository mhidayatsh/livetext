# Shareli Build 82 ko sirf Preview par chalana

**Pehle Preview ki database aur secrets alag karein. Uske baad hi GitHub branch banayein.** Enzonic branch push par automatic build chala sakta hai. Is workflow mein live traffic switch ya data migration ka koi step nahi hai.

## 1. Live setup ko pehchanein

1. [Enzonic Deploy](https://deploy.enzonic.com/) mein shareli.online se linked project kholein. Production branch, current deployment ID, GitHub repo, root directory aur attached database ka resource ID note karein. Password ya poori connection URL screenshot mein na rakhein.
2. Agar live database ka naam `livetext-cache` hai, use waise hi chhod dein. Production URL, prefix (blank bhi), secrets, storage mode, replica count, domain aur DNS mein koi change na karein. Existing recovery point agar available hai to uska status dekh lein. Production restore, flush, restart, unlink ya clone na karein.
3. Purane previews mein agar production credentials hain to unhe test na karein. Sirf un deployments ka access block karein ya unhe stop karein jab confirm ho ki un par live domain route nahi hota. Purane deployment URLs accessible reh sakte hain. Nayi settings ko purane runners par effective assume na karein. Agar stop ka scope clear nahi hai to hosting support se purane preview runners isolate karwayein. Production credentials ki rotation alag planned operation hai.
4. Preview mein pehle se shared data automatically separate nahi hoga. Live store se koi key delete na karein. Naye Preview ko empty start karna hai. Shareli ke message timers aur normal cleanup chalte rahenge.

## 2. Naya empty Valkey banayein

[Enzonic Databases](https://databases.enzonic.com/) mein nayi standalone Valkey database banayein, jaise `shareli-preview-82`. App ke paas wala region choose karein. Cost confirm karein. Production ka branch, snapshot import ya duplicate data use na karein. Nayi database ka resource ID aur TLS endpoint check karein. Uski connection string private rakhein. Automatic project linking agar sab environments mein variable inject kare to use skip karein.

## 3. Preview variables set karein

Deploy project ke environment variables mein **Preview only** select karein. Global, Production aur branch overrides bhi inspect karein. Agar preview se production credentials completely remove karne ke liye shared settings change karni padengi, yahin ruk kar neeche wala separate project use karein.

| Preview variable | Value |
| --- | --- |
| VALKEY_URL | Nayi database ki complete TLS connection string, rediss:// ya valkeys:// |
| SHARELI_CLUSTER_PREFIX | shareli:preview:82: |
| SESSION_SECRET | Naya random secret |
| ADMIN_SECRET | Doosra naya random secret |
| ATTACHMENT_STORAGE | memory |
| NODE_ENV | production |

Mac Terminal mein `openssl rand -hex 32` do baar chalayein. Har output ko alag secret field mein rakhein. Sab preview replicas par same preview settings honi chahiye. NODE_ENV runtime mode hai. Enzonic ka deployment target Preview hi rakhein.

Shareli ka lookup order VALKEY_URL → REDIS_URL → REDIS_PRIVATE_URL → UPSTASH_REDIS_URL → Redis/Valkey DATABASE_URL hai. Preview mein sirf nayi VALKEY_URL rakhein. Koi production alias, ADMIN_USERS, R2 key, shared disk ya inherited integration na rahe. Prefix akela access control nahi hai. Memory file mode mein bhi shared Valkey mein room payload aa sakta hai.

**Fallback** Agar scope unclear hai, naya isolated project aur alag private GitHub repo use karein. Live repo ya live domain attach na karein. Project mein koi inherited live secret na ho. Khali README se repo initialize kar sakte hain. Preview variables save karne ke baad hi non-production branch mein Shareli code upload karein.

## 4. Build 82 upload karein

1. Enzonic mein existing settings verify karein. Node 22+, long-running server mode, install `npm ci --omit=dev`, start `npm start`, PORT provider se. Static output folder ki zaroorat nahi hai. Agar project-wide settings badalni padti hain, fallback use karein.
2. GitHub mein connected repo kholein. Production branch se **codex/shareli-v82** naam ki nayi branch banayein. Confirm karein ki yeh production branch nahi hai aur koi custom workflow is push se live deploy nahi karta.
3. **Add file → Upload files** se local `upload-ready/share text live` use karein. Agar repo mein server.js root par hai to folder ke andar ki files aur folders upload karein. Agar repo mein `share text live/server.js` hai to repo root par poora `share text live` folder upload karein. Double nesting, .env aur node_modules se bachein. Commit se pehle diff mein purani extra files bhi check karein.
4. Sirf nayi branch mein commit karein. PR required ho to draft PR kholein. Merge aur **Promote to production** na karein. Deployments mein matching branch, commit aur Preview label verify karein. Nayi deployment URL use karein. Preview access protection available ho to enable karein.
5. Build fail ho to Preview logs dekhein. Production URL ko fallback database mat banayein. WebSockets ke liye Host, Origin, Upgrade aur Sec-WebSocket-Protocol forward hone chahiye.

## 5. Verify karein

- Preview environment mein matching database ID aur TLS endpoint dobara verify karein. Preview runtime console available ho to `npm run check:config -- --production` chalayein. Yeh offline validation hai. Isse isolation prove nahi hoti.
- Naye preview URL ke end mein `/api/status` kholein. buildId "82", protocol 3 aur websocketPath "/ws" expected hain. Custom timer visible hona chahiye. Naye Valkey ke connection metrics aur Preview admin mein Valkey Cluster check karein. Production ka deployment ID unchanged rehna chahiye. Unexpected existing rooms ya live activity dikhe to test se pehle Preview stop karein.
- Preview mein dummy private room banayein. Do browsers mein invite kholein. 47-second timer select karke phone par do lines likhein. Send ke baad doosre browser mein text aur expiry check karein. Refresh, wrong password, file download aur reconnect bhi try karein. Koi real user data ya live invite use na karein.
- Optional routing check synthetic messages likhta hai. Sirf verified isolated Preview par local project se `npm run check:routing -- https://YOUR-PREVIEW-HOST 8 1` chalayein. Agar password gate CLI ko block kare to protection on rakhein aur browser se test karein.
- Failure par sirf naya preview stop karein. Live ko rollback karne ki zaroorat nahi hai. Production release alag decision hai. Enzonic promotion existing deployment ko point kar sakta hai bina rebuild ke, isliye preview credentials ke saath promote na karein.

[Enzonic deployment details](https://deploy.enzonic.com/index.html) · [Database options](https://enzonic.com/cloud/databases)
