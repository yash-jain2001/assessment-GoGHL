import crypto from 'node:crypto';
import { Router } from 'express';
import { config } from '../config.js';
import { getRedis } from '../redis.js';
import { createSession, deleteSession, parseCookies, SESSION_COOKIE_NAME } from '../services/sessions.js';
import type { UserSession, WorkspaceMembership } from '../types.js';

export const authRouter = Router();

interface OidcDiscovery {
  authorization_endpoint: string;
  token_endpoint: string;
  userinfo_endpoint?: string;
  jwks_uri: string;
}

interface JwkKey {
  kid?: string;
  kty: string;
  n?: string;
  e?: string;
  alg?: string;
  use?: string;
}

interface OidcTx {
  codeVerifier: string;
  nonce: string;
  redirectUri: string;
  returnTo: string;
}

let cachedDiscovery: { data: OidcDiscovery; expiresAt: number } | null = null;
let cachedJwks: { keys: JwkKey[]; expiresAt: number } | null = null;

async function getDiscovery(): Promise<OidcDiscovery> {
  if (cachedDiscovery && cachedDiscovery.expiresAt > Date.now()) {
    return cachedDiscovery.data;
  }
  const res = await fetch(`${config.oidc.issuer}/.well-known/openid-configuration`);
  if (!res.ok) throw new Error(`OIDC discovery failed: ${res.status}`);
  const data = (await res.json()) as OidcDiscovery;
  cachedDiscovery = { data, expiresAt: Date.now() + 300_000 };
  return data;
}

async function getJwks(jwksUri: string, forceRefresh = false): Promise<JwkKey[]> {
  if (!forceRefresh && cachedJwks && cachedJwks.expiresAt > Date.now()) {
    return cachedJwks.keys;
  }
  const res = await fetch(jwksUri);
  if (!res.ok) throw new Error(`JWKS fetch failed: ${res.status}`);
  const body = (await res.json()) as { keys?: JwkKey[] };
  const keys = body.keys ?? [];
  cachedJwks = { keys, expiresAt: Date.now() + 300_000 };
  return keys;
}

function decodeBase64UrlJson<T>(segment: string): T {
  return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8')) as T;
}

async function verifyIdToken(idToken: string, jwksUri: string, expectedNonce: string): Promise<Record<string, unknown>> {
  const parts = idToken.split('.');
  if (parts.length !== 3) throw new Error('malformed id_token');
  const [headerB64, payloadB64, sigB64] = parts;
  const header = decodeBase64UrlJson<{ alg?: string; kid?: string }>(headerB64);
  if (header.alg !== 'RS256') throw new Error(`unsupported id_token alg: ${header.alg}`);

  let keys = await getJwks(jwksUri);
  let jwk = keys.find((k) => !header.kid || k.kid === header.kid);
  if (!jwk) {
    keys = await getJwks(jwksUri, true);
    jwk = keys.find((k) => !header.kid || k.kid === header.kid);
  }
  if (!jwk) throw new Error('matching JWK not found');

  const publicKey = crypto.createPublicKey({ key: jwk as crypto.JsonWebKey, format: 'jwk' });
  const ok = crypto.verify(
    'RSA-SHA256',
    Buffer.from(`${headerB64}.${payloadB64}`),
    publicKey,
    Buffer.from(sigB64, 'base64url')
  );
  if (!ok) throw new Error('invalid id_token signature');

  const claims = decodeBase64UrlJson<Record<string, unknown>>(payloadB64);
  const nowSec = Math.floor(Date.now() / 1000);
  if (claims.iss !== config.oidc.issuer) throw new Error('invalid id_token issuer');
  if (claims.aud !== config.oidc.clientId) throw new Error('invalid id_token audience');
  if (typeof claims.exp !== 'number' || claims.exp <= nowSec - 30) throw new Error('expired id_token');
  if (expectedNonce && claims.nonce !== expectedNonce) throw new Error('invalid id_token nonce');

  return claims;
}

function resolveRedirectUri(req: { headers: Record<string, string | string[] | undefined> }): {
  redirectUri: string;
  defaultReturnTo: string;
} {
  const rawHost = req.headers['x-forwarded-host'] || req.headers.host;
  const host = Array.isArray(rawHost) ? rawHost[0] : rawHost;
  if (host === 'localhost:5173') {
    return { redirectUri: 'http://localhost:5173/auth/callback', defaultReturnTo: '/' };
  }
  return { redirectUri: config.oidc.redirectUri, defaultReturnTo: config.webOrigin };
}

function sanitizeReturnTo(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string' || !raw) return fallback;
  if (raw.startsWith('/') && !raw.startsWith('//')) return raw;
  if (raw.startsWith(config.webOrigin)) return raw;
  return fallback;
}

authRouter.get('/login', async (req, res) => {
  try {
    const discovery = await getDiscovery();
    const { redirectUri, defaultReturnTo } = resolveRedirectUri(req);
    const returnTo = sanitizeReturnTo(req.query.returnTo, defaultReturnTo);

    const state = crypto.randomBytes(24).toString('base64url');
    const nonce = crypto.randomBytes(24).toString('base64url');
    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');

    const tx: OidcTx = { codeVerifier, nonce, redirectUri, returnTo };
    const redis = getRedis();
    await redis.set(`oidc:tx:${state}`, JSON.stringify(tx), 'EX', 600);

    const authUrl = new URL(discovery.authorization_endpoint);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', config.oidc.clientId);
    authUrl.searchParams.set('redirect_uri', redirectUri);
    authUrl.searchParams.set('scope', 'openid profile email');
    authUrl.searchParams.set('state', state);
    authUrl.searchParams.set('nonce', nonce);
    authUrl.searchParams.set('code_challenge', codeChallenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');

    res.redirect(302, authUrl.toString());
  } catch (err) {
    console.error('login error:', err);
    res.status(500).json({ error: 'failed to initiate login' });
  }
});

authRouter.get('/callback', async (req, res) => {
  const code = typeof req.query.code === 'string' ? req.query.code : '';
  const state = typeof req.query.state === 'string' ? req.query.state : '';

  if (!code || !state) {
    return res.status(400).json({ error: 'missing code or state' });
  }

  const redis = getRedis();
  const txKey = `oidc:tx:${state}`;
  const rawTx = await redis.getdel(txKey);
  if (!rawTx) {
    return res.status(400).json({ error: 'invalid or expired login state' });
  }

  const tx = JSON.parse(rawTx) as OidcTx;

  try {
    const discovery = await getDiscovery();
    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: tx.redirectUri,
      client_id: config.oidc.clientId,
      client_secret: config.oidc.clientSecret,
      code_verifier: tx.codeVerifier,
    });

    const tokenRes = await fetch(discovery.token_endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    });

    if (!tokenRes.ok) {
      const text = await tokenRes.text().catch(() => '');
      return res.status(401).json({ error: 'token exchange failed', detail: text });
    }

    const tokenData = (await tokenRes.json()) as { id_token?: string; access_token?: string };
    if (!tokenData.id_token) {
      return res.status(401).json({ error: 'missing id_token' });
    }

    const claims = await verifyIdToken(tokenData.id_token, discovery.jwks_uri, tx.nonce);
    const sub = typeof claims.sub === 'string' ? claims.sub : '';
    if (!sub) {
      return res.status(401).json({ error: 'missing sub claim' });
    }

    const workspaces = Array.isArray(claims.workspaces)
      ? (claims.workspaces as WorkspaceMembership[]).filter(
          (w) => w && typeof w.id === 'string' && (w.role === 'admin' || w.role === 'agent')
        )
      : [];

    const user: UserSession = {
      sub,
      name: typeof claims.name === 'string' ? claims.name : undefined,
      email: typeof claims.email === 'string' ? claims.email : undefined,
      workspaces,
    };

    const sid = await createSession(user);
    res.cookie(SESSION_COOKIE_NAME, sid, {
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      maxAge: 86_400_000,
    });

    res.redirect(302, tx.returnTo || '/');
  } catch (err) {
    console.error('callback error:', err);
    res.status(401).json({ error: 'authentication failed' });
  }
});

authRouter.post('/logout', async (req, res) => {
  const cookies = parseCookies(req.headers.cookie);
  await deleteSession(cookies[SESSION_COOKIE_NAME]);
  res.clearCookie(SESSION_COOKIE_NAME, { path: '/' });
  res.json({ ok: true });
});
