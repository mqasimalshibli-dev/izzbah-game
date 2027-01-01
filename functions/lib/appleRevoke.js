// Sign in with Apple — token revocation on account deletion.
//
// Apple's rule (App Store Review 5.1.1(v) + the June 2022 developer notice): an
// app that offers Sign in with Apple must REVOKE the player's Apple tokens when
// they delete their account. Deleting our own record does not do it — Apple
// keeps listing the app under the player's Apple ID until we tell it to stop.
//
// The flow, all server-side because it needs a private key:
//   1. the app re-authenticates with Apple at delete time and sends the fresh
//      one-time `authorizationCode`;
//   2. we sign a short-lived client_secret (an ES256 JWT) with the .p8 key;
//   3. POST /auth/token turns the code into a refresh token;
//   4. POST /auth/revoke revokes that refresh token.
//
// Pure and dependency-free (node:crypto + an injected fetch), so it is unit
// tested without Apple or the network. Nothing here throws to the caller:
// revocation is best-effort — an Apple outage must never make a player
// undeletable, which would itself break 5.1.1(v).
const crypto = require("crypto");

const APPLE_HOST = "https://appleid.apple.com";

const b64u = (buf) => Buffer.from(buf).toString("base64")
  .replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");

/** Apple's client_secret: an ES256 JWT, valid for at most 6 months (we use 5 minutes). */
function makeClientSecret({ teamId, keyId, clientId, privateKey, now }) {
  const iat = Math.floor((now == null ? Date.now() : now) / 1000);
  const header = { alg: "ES256", kid: keyId };
  const claims = { iss: teamId, iat, exp: iat + 300, aud: APPLE_HOST, sub: clientId };
  const input = b64u(JSON.stringify(header)) + "." + b64u(JSON.stringify(claims));
  // ⚠️ ieee-p1363, not the default DER: a JWT carries the raw r||s pair, and a
  // DER signature is rejected by Apple with an unhelpful invalid_client.
  const sig = crypto.sign("sha256", Buffer.from(input), {
    key: privateKey, dsaEncoding: "ieee-p1363",
  });
  return input + "." + b64u(sig);
}

const form = (o) => Object.keys(o).map(k => encodeURIComponent(k) + "=" + encodeURIComponent(o[k])).join("&");

/**
 * Returns { ok: true } | { ok: false, reason }. Never throws.
 * `cfg` = { teamId, keyId, clientId, privateKey }; `fetchImpl` defaults to global fetch.
 */
async function revokeAppleSession(code, cfg, fetchImpl) {
  try {
    if (!code || typeof code !== "string") return { ok: false, reason: "no-code" };
    if (!cfg || !cfg.privateKey || !cfg.keyId || !cfg.teamId || !cfg.clientId) {
      return { ok: false, reason: "not-configured" };
    }
    const f = fetchImpl || fetch;
    const post = (path, body) => f(APPLE_HOST + path, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form(body),
    });
    const secret = makeClientSecret(cfg);

    const tok = await post("/auth/token", {
      client_id: cfg.clientId, client_secret: secret, code, grant_type: "authorization_code",
    });
    if (!tok.ok) return { ok: false, reason: "token-" + tok.status };
    const data = await tok.json();
    const token = data && (data.refresh_token || data.access_token);
    if (!token) return { ok: false, reason: "no-token" };

    const rev = await post("/auth/revoke", {
      client_id: cfg.clientId, client_secret: secret, token,
      token_type_hint: data.refresh_token ? "refresh_token" : "access_token",
    });
    return rev.ok ? { ok: true } : { ok: false, reason: "revoke-" + rev.status };
  } catch (e) {
    return { ok: false, reason: "error" };
  }
}

module.exports = { makeClientSecret, revokeAppleSession, APPLE_HOST };
