# campusline : anonymous stranger chat, restricted to your campus

Text-only Omegle for one college. Access requires a nitw.ac.in Google
account (one-tap OAuth, no passwords). Strangers stay anonymous to each
other; the server stores only an irreversible fingerprint of each email
so bans stick.

## The privacy model, honestly stated

- **To your chat partner:** fully anonymous. They see "Stranger", nothing else.
- **To the server:** pseudonymous. At login we compute
  `HMAC-SHA256(email, PEPPER)` and discard the email. The database holds
  only that hash. Even the operator cannot recover an email from it.
- **Messages:** RAM only, gone when the chat ends - except the last 20
  messages of a reported conversation, stored as evidence.
- **Enforcement:** 3 distinct reporters within 24h → automatic 24h ban.
  Banned hash = banned email, forever the same hash, so new sessions,
  cleared cookies, and different devices don't evade it.

Tradeoff made deliberately: hash-only identity means you can ban an
abuser but can never learn who they are. If you need the ability to
escalate serious incidents to authorities, store the email encrypted
instead of hashed (swap `userKeyFromEmail` in auth.js) : less private,
more enforceable. Pick one and say so in your UI.

## Files

```
campus-chat/
├── server.js            Matchmaking, relay, rate limits, report→ban pipeline
├── auth.js              Google token verification, domain gate, HMAC keys, JWT
├── db.js                SQLite (Node 22 built-in): users, bans, reports, matches
├── test-integration.js  10-case end-to-end test suite
├── .env.example         All configuration knobs
└── public/              Auth gate + chat UI (index.html, client.js, style.css)
```

## Get a Google client ID (one-time, ~10 minutes)

1. Go to https://console.cloud.google.com → create a project.
2. "APIs & Services" → "OAuth consent screen": External, fill app name
   and your email. You do NOT need verification for basic sign-in scopes.
3. "Credentials" → "Create credentials" → "OAuth client ID" →
   "Web application".
4. Authorized JavaScript origins: `http://localhost:3000` for dev, and
   your real `https://yourdomain` for production.
5. Copy the client ID into `GOOGLE_CLIENT_ID`.

Note: `hosted_domain` in the sign-in button is cosmetic. The real gate
is server-side in `auth.js`, which checks both the token's `hd` claim
and the email suffix. Never trust the client.

## Run locally

```bash
npm install
GOOGLE_CLIENT_ID=your-id node server.js     # real sign-in
# or, without Google credentials:
ALLOW_DEV_LOGIN=1 node server.js            # POST /auth/dev {email} to log in
```

Run the test suite (server must be started with the test env):

```bash
rm -f test.db* && ALLOW_DEV_LOGIN=1 REPORT_THRESHOLD=2 DB_PATH=./test.db \
  JWT_SECRET=testsecret node server.js &
node test-integration.js    # expects: ALL TESTS PASSED
```

## Deploy

1. Any Node 22+ host: small VPS, Railway, Render, Fly.io.
2. Set `GOOGLE_CLIENT_ID`, `JWT_SECRET`, `PEPPER`, `NODE_ENV=production`.
   Back up `PEPPER` — losing or changing it orphans every ban.
3. HTTPS is mandatory (Secure cookies + Google origins require it).
   Caddy gives you automatic Let's Encrypt in two config lines; nginx
   works too — pass WebSocket `Upgrade` headers.
4. One process only. The queue and pairs live in process memory by
   design. At one-campus scale (hundreds of concurrent users) this is
   nowhere near a bottleneck.
5. The SQLite file is your only state. Back it up with a cron `cp`.

## Not included yet (in priority order)

1. Toxicity scoring on messages (Perspective API or Detoxify) feeding
   the report pipeline.
2. Embedding-based interest matching (sentence-transformers) so
   "cricket" matches "ipl".
3. Learned match-ranking trained on the `matches` table once it has a
   few thousand rows.
4. An admin page to review reports and issue manual/permanent bans
   (today: query the SQLite file directly).
