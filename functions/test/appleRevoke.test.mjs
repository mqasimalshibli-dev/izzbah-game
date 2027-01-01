// Unit tests for Sign in with Apple token revocation. No Apple, no network.
// Run: node functions/test/appleRevoke.test.mjs
import { createRequire } from "module";
import crypto from "crypto";
const require = createRequire(import.meta.url);
const { makeClientSecret, revokeAppleSession, APPLE_HOST } = require("../lib/appleRevoke.js");

const checks = [];
const check = (n, ok, extra) => { checks.push(!!ok); console.log(`${ok ? "PASS" : "FAIL"}  ${n}${extra ? "  — " + extra : ""}`); };

const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
const pem = privateKey.export({ type: "pkcs8", format: "pem" });
const cfg = { teamId: "TEAM123456", keyId: "KEY1234567", clientId: "com.izzbah.game", privateKey: pem };
const unb64 = s => Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");

// ── the client_secret JWT ────────────────────────────────────────────────────
const NOW = 1798800000000;
const jwt = makeClientSecret({ ...cfg, now: NOW });
const [h, c, sig] = jwt.split(".");
const head = JSON.parse(unb64(h)), claims = JSON.parse(unb64(c));
check("header is ES256 with our key id", head.alg === "ES256" && head.kid === cfg.keyId);
check("issuer is the team, subject the app, audience Apple",
  claims.iss === cfg.teamId && claims.sub === cfg.clientId && claims.aud === APPLE_HOST);
check("it is short-lived (5 minutes, far under Apple's 6-month cap)", claims.exp - claims.iat === 300);
// ⚠️ Apple wants the raw r||s pair; a DER signature is rejected as invalid_client.
check("the signature is the raw 64-byte form, not DER", unb64(sig).length === 64);
check("and it verifies against the public key",
  crypto.verify("sha256", Buffer.from(h + "." + c), { key: publicKey, dsaEncoding: "ieee-p1363" }, unb64(sig)));

// ── the revoke flow ──────────────────────────────────────────────────────────
function fakeApple({ tokenOk = true, revokeOk = true, body = { refresh_token: "RT" }, throws = false } = {}) {
  const calls = [];
  const f = async (url, init) => {
    if (throws) throw new Error("network down");
    calls.push({ url, body: String(init.body) });
    if (url.endsWith("/auth/token")) return { ok: tokenOk, status: tokenOk ? 200 : 400, json: async () => body };
    return { ok: revokeOk, status: revokeOk ? 200 : 400, json: async () => ({}) };
  };
  return { f, calls };
}
let a = fakeApple();
let r = await revokeAppleSession("CODE1", cfg, a.f);
check("a good code is exchanged, then the refresh token is revoked",
  r.ok && a.calls.length === 2 && a.calls[0].url.endsWith("/auth/token") && a.calls[1].url.endsWith("/auth/revoke"));
check("the exchange sends the code and the app's client id",
  /code=CODE1/.test(a.calls[0].body) && /client_id=com\.izzbah\.game/.test(a.calls[0].body)
  && /grant_type=authorization_code/.test(a.calls[0].body));
check("the revoke names the refresh token it got back",
  /token=RT/.test(a.calls[1].body) && /token_type_hint=refresh_token/.test(a.calls[1].body));

a = fakeApple({ body: { access_token: "AT" } });
r = await revokeAppleSession("CODE1", cfg, a.f);
check("with only an access token it revokes that instead",
  r.ok && /token=AT/.test(a.calls[1].body) && /access_token/.test(a.calls[1].body));

// ── it must NEVER throw, and never make a player undeletable ────────────────
r = await revokeAppleSession("", cfg, fakeApple().f);
check("no code → skipped, no network call", !r.ok && r.reason === "no-code");
r = await revokeAppleSession("C", { ...cfg, privateKey: "" }, fakeApple().f);
check("no key configured → skipped, not a crash", !r.ok && r.reason === "not-configured");
r = await revokeAppleSession("C", cfg, fakeApple({ tokenOk: false }).f);
check("Apple rejects the code → reported, not thrown", !r.ok && /token-400/.test(r.reason));
r = await revokeAppleSession("C", cfg, fakeApple({ revokeOk: false }).f);
check("Apple refuses the revoke → reported, not thrown", !r.ok && /revoke-400/.test(r.reason));
r = await revokeAppleSession("C", cfg, fakeApple({ throws: true }).f);
check("a network failure is swallowed", !r.ok && r.reason === "error");
r = await revokeAppleSession("C", { ...cfg, privateKey: "not a key" }, fakeApple().f);
check("a malformed key is swallowed", !r.ok && r.reason === "error");

console.log(`\n${checks.every(Boolean) ? "all " + checks.length + " checks passed" : checks.filter(x => !x).length + " FAILED"}`);
process.exit(checks.every(Boolean) ? 0 : 1);
