/**
 * auth.js — identity with minimal knowledge.
 *
 * Flow:
 *   1. Browser gets a Google ID token via Google Identity Services (one tap).
 *   2. POST /auth/google → we verify the token's signature with Google,
 *      require email_verified AND the allowed domain (both the `hd` claim
 *      and the email suffix — `hd` alone can be absent on some accounts).
 *   3. We derive userKey = HMAC(email, PEPPER) and immediately discard the
 *      email. The session cookie (JWT) carries ONLY the userKey.
 *
 * Nothing that identifies a person ever touches the disk.
 */
const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const { OAuth2Client } = require("google-auth-library");

const ALLOWED_DOMAIN = process.env.ALLOWED_DOMAIN || "nitw.ac.in";
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || "";
const JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(32).toString("hex");
const PEPPER = process.env.PEPPER || JWT_SECRET; // set separately in production
const SESSION_DAYS = 30;

if (!process.env.JWT_SECRET) {
  console.warn(
    "[auth] JWT_SECRET not set — using a random one. All sessions die on restart. Fine for dev, set it in production."
  );
}

const googleClient = new OAuth2Client(GOOGLE_CLIENT_ID);

function userKeyFromEmail(email) {
  return crypto
    .createHmac("sha256", PEPPER)
    .update(email.trim().toLowerCase())
    .digest("hex");
}

function domainOf(email) {
  const at = email.lastIndexOf("@");
  return at === -1 ? "" : email.slice(at + 1).toLowerCase();
}

/**
 * Verify a Google ID token and enforce the domain restriction.
 * Returns { userKey } on success, throws with a user-safe message otherwise.
 */
async function verifyGoogleCredential(credential) {
  const ticket = await googleClient.verifyIdToken({
    idToken: credential,
    audience: GOOGLE_CLIENT_ID,
  });
  const payload = ticket.getPayload();

  if (!payload.email || !payload.email_verified) {
    throw new Error("Email not verified with Google.");
  }
  const emailDomain = domainOf(payload.email);
  const hdOk = payload.hd && payload.hd.toLowerCase() === ALLOWED_DOMAIN;
  const suffixOk = emailDomain === ALLOWED_DOMAIN;
  if (!hdOk && !suffixOk) {
    throw new Error(`Only ${ALLOWED_DOMAIN} accounts can use this app.`);
  }

  const userKey = userKeyFromEmail(payload.email);
  // payload.email goes out of scope here and is never persisted or logged.
  return { userKey };
}

function issueSessionToken(userKey) {
  return jwt.sign({ k: userKey }, JWT_SECRET, { expiresIn: `${SESSION_DAYS}d` });
}

/** Returns userKey or null. */
function verifySessionToken(token) {
  try {
    return jwt.verify(token, JWT_SECRET).k || null;
  } catch {
    return null;
  }
}

function parseCookies(header = "") {
  const out = {};
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > -1) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

/** Extract and verify the session from an HTTP request (or socket handshake). */
function userKeyFromRequest(req) {
  const cookies = parseCookies(req.headers.cookie || "");
  return cookies.session ? verifySessionToken(cookies.session) : null;
}

module.exports = {
  ALLOWED_DOMAIN,
  GOOGLE_CLIENT_ID,
  SESSION_DAYS,
  userKeyFromEmail,
  domainOf,
  verifyGoogleCredential,
  issueSessionToken,
  verifySessionToken,
  userKeyFromRequest,
};
