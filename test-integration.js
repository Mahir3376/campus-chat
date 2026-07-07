/**
 * test-integration.js — end-to-end test of the security-relevant behavior.
 * Requires the server running with:
 *   ALLOW_DEV_LOGIN=1 REPORT_THRESHOLD=2 RECENT_PARTNER_MEMORY=5 \
 *   MSG_BURST=5 MSG_WINDOW_MS=3000 DB_PATH=./test.db node server.js
 *
 * Verifies:
 *   1. Wrong-domain email is rejected at auth.
 *   2. Unauthenticated sockets are refused.
 *   3. Two verified users match and exchange messages.
 *   4. After chatting, the same two users are NOT immediately rematched
 *      (recent-partner avoidance); a third user matches instead.
 *   5. Message flooding triggers the rate limiter.
 *   6. Two distinct reports auto-ban a user; their reconnect is refused.
 */
const { io } = require("socket.io-client");

const BASE = "http://localhost:3000";
let failures = 0;

function check(name, cond) {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}`);
  if (!cond) failures++;
}

async function devLogin(email) {
  const res = await fetch(`${BASE}/auth/dev`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email }),
  });
  const cookie = (res.headers.get("set-cookie") || "").split(";")[0];
  return { status: res.status, cookie };
}

function connect(cookie) {
  return io(BASE, { extraHeaders: { Cookie: cookie }, reconnection: false });
}

function once(socket, event, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout waiting for '${event}'`)), timeoutMs);
    socket.once(event, (data) => { clearTimeout(t); resolve(data); });
  });
}

function connectError(socket, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("timeout waiting for connect_error")), timeoutMs);
    socket.once("connect_error", (err) => { clearTimeout(t); resolve(err.message); });
    socket.once("connect", () => { clearTimeout(t); resolve(null); });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  // --- 1. Domain restriction --------------------------------------------
  const bad = await devLogin("intruder@gmail.com");
  check("wrong-domain email rejected", bad.status === 401);

  const A = await devLogin("alice@nitw.ac.in");
  const B = await devLogin("bob@nitw.ac.in");
  const C = await devLogin("chandra@nitw.ac.in");
  const D = await devLogin("dinesh@nitw.ac.in");
  check("nitw.ac.in emails accepted", [A, B, C, D].every((r) => r.status === 200));

  // --- 2. Unauthenticated socket refused ---------------------------------
  const anon = io(BASE, { reconnection: false });
  check("unauthenticated socket refused", (await connectError(anon)) === "unauthorized");
  anon.close();

  // --- 3. Matching + message relay ---------------------------------------
  const sa = connect(A.cookie);
  const sb = connect(B.cookie);
  await Promise.all([once(sa, "connect"), once(sb, "connect")]);

  sa.emit("find", { interests: ["chess"] });
  await sleep(100);
  sb.emit("find", { interests: ["chess"] });
  const [mA] = await Promise.all([once(sa, "matched"), once(sb, "matched")]);
  check("A and B matched on shared interest", mA.commonInterests.includes("chess"));

  sa.emit("message", "hi from A");
  check("message relayed A→B", (await once(sb, "message")) === "hi from A");

  // --- 4. Recent-partner avoidance ----------------------------------------
  sa.emit("next");
  await once(sb, "partner-left");
  sa.emit("find", { interests: [] });
  await once(sa, "waiting");
  sb.emit("find", { interests: [] });
  // Both queue; they must NOT match each other. Give the server a beat.
  let rematched = false;
  sa.once("matched", () => { rematched = true; });
  sb.once("matched", () => { rematched = true; });
  await sleep(500);
  check("A and B not immediately rematched", !rematched);

  const sc = connect(C.cookie);
  await once(sc, "connect");
  sc.emit("find", { interests: [] });
  const who = await Promise.race([once(sa, "matched"), once(sb, "matched")]);
  check("third user C matched with one of them instead", !!who);

  // --- 5. Rate limiting ----------------------------------------------------
  // Whoever C matched, flood from C.
  for (let i = 0; i < 12; i++) sc.emit("message", `spam ${i}`);
  const rl = await once(sc, "rate-limited");
  check("message flood triggers rate limiter", typeof rl === "string");

  sa.close(); sb.close(); sc.close();
  await sleep(200);

  // --- 6. Report → auto-ban → refused reconnect (threshold=2 in test env) --
  async function reportOnce(reporterCookie, targetCookie) {
    const r = connect(reporterCookie);
    const t = connect(targetCookie);
    await Promise.all([once(r, "connect"), once(t, "connect")]);
    r.emit("find", { interests: ["x-test-tag"] });
    await sleep(100);
    t.emit("find", { interests: ["x-test-tag"] });
    await Promise.all([once(r, "matched"), once(t, "matched")]);
    t.emit("message", "abusive content here");
    await once(r, "message");
    r.emit("report");
    await sleep(300);
    r.close(); t.close();
    await sleep(200);
  }

  // D gets reported by A, then by B → threshold 2 reached → banned.
  // (A/B/D have chatted with nobody among each other except via these pairs;
  //  recent-partner memory doesn't block fresh pairs A-D and B-D.)
  await reportOnce(A.cookie, D.cookie);
  await reportOnce(B.cookie, D.cookie);

  const sd = connect(D.cookie);
  check("banned user's socket refused", (await connectError(sd)) === "banned");
  sd.close();

  const dAgain = await devLogin("dinesh@nitw.ac.in");
  check("banned user's login refused", dAgain.status === 403);

  console.log(failures === 0 ? "\nALL TESTS PASSED" : `\n${failures} TEST(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((e) => {
  console.error("Test crashed:", e.message);
  process.exit(1);
});
