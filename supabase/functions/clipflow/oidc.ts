// Verifies a GitHub Actions OIDC token, so the worker needs no stored secret:
// GitHub signs a short lived token saying which repository the job runs in.
const ISSUER = "https://token.actions.githubusercontent.com";
type Jwk = { kid: string; kty: string; n: string; e: string; alg?: string };
let cache: { at: number; keys: Jwk[] } | null = null;

const b64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=")), (c) => c.charCodeAt(0));

async function githubKeys(): Promise<Jwk[]> {
  if (cache && Date.now() - cache.at < 3600_000) return cache.keys;
  const r = await fetch(`${ISSUER}/.well-known/jwks`);
  if (!r.ok) throw new Error("could not load GitHub signing keys");
  cache = { at: Date.now(), keys: (await r.json()).keys };
  return cache.keys;
}

export async function verifyGithubOidc(
  token: string,
  want: { audience: string; repository: string },
  keys: () => Promise<Jwk[]> = githubKeys,
): Promise<Record<string, unknown>> {
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("malformed token");
  const header = JSON.parse(new TextDecoder().decode(b64url(parts[0])));
  const claims = JSON.parse(new TextDecoder().decode(b64url(parts[1])));
  if (header.alg !== "RS256") throw new Error("unexpected algorithm");
  const jwk = (await keys()).find((k) => k.kid === header.kid);
  if (!jwk) throw new Error("unknown signing key");
  const key = await crypto.subtle.importKey("jwk", { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64url(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
  if (!ok) throw new Error("bad signature");
  const now = Date.now() / 1000;
  if (claims.iss !== ISSUER) throw new Error("wrong issuer");
  if (typeof claims.exp !== "number" || claims.exp < now - 30) throw new Error("token expired");
  if (typeof claims.nbf === "number" && claims.nbf > now + 60) throw new Error("token not valid yet");
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(want.audience)) throw new Error("wrong audience");
  if (String(claims.repository ?? "").toLowerCase() !== want.repository.toLowerCase()) throw new Error("wrong repository");
  return claims;
}
