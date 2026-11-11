import { createHash, createPublicKey, randomBytes, verify, JsonWebKey } from 'node:crypto';
import { createServer } from 'node:http';

export type IdentityProvider = 'openai' | 'google';
export interface Identity {
  issuer: string; subject: string; clientId: string; email?: string; emailVerified: boolean; name?: string;
  verifiedAt: string; expiresAt: string;
}
interface Discovery { issuer: string; authorization_endpoint: string; token_endpoint: string; jwks_uri: string }
const endpoints: Record<IdentityProvider, Discovery & { discovery: string }> = {
  openai: { discovery: 'https://auth.openai.com/.well-known/openid-configuration', issuer: 'https://auth.openai.com', authorization_endpoint: 'https://auth.openai.com/api/accounts/authorize', token_endpoint: 'https://auth.openai.com/api/accounts/oauth/token', jwks_uri: 'https://auth.openai.com/.well-known/jwks.json' },
  google: { discovery: 'https://accounts.google.com/.well-known/openid-configuration', issuer: 'https://accounts.google.com', authorization_endpoint: 'https://accounts.google.com/o/oauth2/v2/auth', token_endpoint: 'https://oauth2.googleapis.com/token', jwks_uri: 'https://www.googleapis.com/oauth2/v3/certs' }
};
export function verifyIdentity(token: string, keys: (JsonWebKey & { kid?: string; alg?: string; use?: string })[], expected: { issuer: string; clientId: string; nonce: string; now?: number }): Identity {
  if (token.length > 32_000) throw new Error('Identity token exceeds the supported size.');
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some(p => !/^[a-zA-Z0-9_-]+$/.test(p))) throw new Error('Invalid identity token.');
  const decode = (value: string): Record<string, unknown> => {
    try { return JSON.parse(Buffer.from(value, 'base64url').toString('utf8')); }
    catch { throw new Error('The provider returned a malformed identity token.'); }
  };
  const header = decode(parts[0]);
  const claims = decode(parts[1]);
  if (!header || !claims || header.alg !== 'RS256' || typeof header.kid !== 'string' || header.crit !== undefined) throw new Error('Unsupported identity token signature.');
  const matches = keys.filter(k => k.kid === header.kid && k.kty === 'RSA' && (!k.alg || k.alg === 'RS256') && (!k.use || k.use === 'sig'));
  if (matches.length !== 1 || !verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), createPublicKey({ key: matches[0], format: 'jwk' }), Buffer.from(parts[2], 'base64url'))) throw new Error('Identity signature verification failed.');
  const now = expected.now ?? Math.floor(Date.now() / 1000);
  const audience = typeof claims.aud === 'string' ? [claims.aud] : claims.aud;
  if (claims.iss !== expected.issuer || !Array.isArray(audience) || !audience.includes(expected.clientId) || (audience.length > 1 && claims.azp !== expected.clientId) || (claims.azp !== undefined && claims.azp !== expected.clientId)
    || claims.nonce !== expected.nonce || typeof claims.sub !== 'string' || !claims.sub || claims.sub.length > 500
    || typeof claims.exp !== 'number' || !Number.isFinite(claims.exp) || claims.exp <= now || typeof claims.iat !== 'number' || !Number.isFinite(claims.iat) || claims.iat > now + 60
    || (claims.nbf !== undefined && (typeof claims.nbf !== 'number' || claims.nbf > now + 60))) throw new Error('Identity claims do not match this sign-in attempt or have expired.');
  return { issuer: expected.issuer, subject: claims.sub, clientId: expected.clientId, email: typeof claims.email === 'string' && claims.email.length <= 320 ? claims.email : undefined, emailVerified: claims.email_verified === true,
    name: typeof claims.name === 'string' && claims.name.length <= 200 ? claims.name : undefined, verifiedAt: new Date(now * 1000).toISOString(), expiresAt: new Date((claims.exp as number) * 1000).toISOString() };
}
export function googleClient(value: unknown): { clientId: string; clientSecret?: string } {
  const client = (value as { installed?: { client_id?: unknown; client_secret?: unknown } } | undefined)?.installed;
  if (!client || typeof client.client_id !== 'string' || !/^[a-zA-Z0-9._-]+\.apps\.googleusercontent\.com$/.test(client.client_id) || client.client_id.length > 500
    || (client.client_secret !== undefined && (typeof client.client_secret !== 'string' || client.client_secret.length > 500 || !client.client_secret))) throw new Error('Select the downloaded OAuth JSON for a Google Desktop app client, not a web app or service account.');
  return { clientId: client.client_id, clientSecret: client.client_secret as string | undefined };
}
export async function oauthSignIn(options: {
  provider: IdentityProvider; clientId?: string; clientSecret?: string; hostId?: string; previous?: Identity;
  openBrowser: (url: string) => Promise<boolean>; signal: AbortSignal; request?: typeof fetch;
}): Promise<Identity> {
  const request = options.request || fetch;
  const expected = endpoints[options.provider];
  const getJson = async (url: string, init?: RequestInit): Promise<unknown> => {
    const response = await request(url, { ...init, redirect: 'error', signal: AbortSignal.any([options.signal, AbortSignal.timeout(30_000)]) });
    if (!response.ok) throw new Error(`Sign-in service returned HTTP ${response.status}. Check your OAuth client setup and retry.`);
    const text = await response.text();
    if (text.length > 1024 * 1024) throw new Error('Sign-in service returned an oversized response.');
    try { return JSON.parse(text); } catch { throw new Error('The sign-in service returned invalid JSON. No credentials were retained.'); }
  };
  options.signal.throwIfAborted();
  const discovery = await getJson(expected.discovery) as Discovery;
  for (const key of ['issuer', 'authorization_endpoint', 'token_endpoint', 'jwks_uri'] as const) if (discovery[key] !== expected[key]) throw new Error('Unexpected provider discovery endpoints; sign-in stopped.');
  if (options.provider === 'google' && (!options.clientId || !/^[a-zA-Z0-9._-]+\.apps\.googleusercontent\.com$/.test(options.clientId))) throw new Error('Configure a Google Desktop OAuth client first.');
  if (options.provider === 'openai' && !/^urn:uuid:[a-f0-9-]{36}$/.test(options.hostId || '')) throw new Error('Missing local ChatGPT host identity.');
  const state = randomBytes(32).toString('base64url');
  const nonce = randomBytes(32).toString('base64url');
  const verifier = randomBytes(48).toString('base64url');
  const dynamic = options.provider === 'openai' && !options.clientId;
  const clientId = options.clientId || 'dynamic_agent_client';
  const server = createServer();
  server.requestTimeout = 10_000; server.headersTimeout = 10_000;
  let rejectCallback: (error: Error) => void = () => {};
  const callback = new Promise<{ code: string; clientId: string }>((resolve, reject) => {
    rejectCallback = reject;
    let consumed = false;
    server.on('request', (req, res) => {
      res.setHeader('Cache-Control', 'no-store'); res.setHeader('Content-Type', 'text/plain; charset=utf-8'); res.setHeader('X-Content-Type-Options', 'nosniff');
      let url: URL;
      try { url = new URL(req.url || '/', 'http://127.0.0.1'); } catch { res.writeHead(400); res.end('Invalid callback URL.'); return; }
      const address = server.address();
      if (!address || typeof address === 'string' || req.headers.host !== `127.0.0.1:${address.port}`) { res.writeHead(400); res.end('Invalid callback host.'); return; }
      if (req.method !== 'GET' || url.pathname !== '/auth/callback') { res.writeHead(404); res.end('Not found.'); return; }
      const params = url.searchParams;
      if (params.getAll('state').length !== 1 || params.get('state') !== state || consumed) { res.writeHead(400); res.end('Invalid sign-in state. Return to AgentSync and retry.'); return; }
      consumed = true;
      const returnedClient = params.get('client_id');
      if (params.has('error')) { res.writeHead(400); res.end('Sign-in was not completed. Return to AgentSync.'); reject(new Error('Provider sign-in was cancelled or denied.')); return; }
      if (params.getAll('code').length !== 1 || !params.get('code') || params.get('code')!.length > 4096 || params.getAll('client_id').length > 1
        || (dynamic ? !/^oaiapp_[a-zA-Z0-9_-]+$/.test(returnedClient || '') : returnedClient !== null && returnedClient !== clientId)) {
        res.writeHead(400); res.end('Invalid sign-in response.'); reject(new Error('The provider returned an invalid code or client registration.')); return;
      }
      res.end('Authorization received. Return to AgentSync to see whether identity verification succeeded.');
      resolve({ code: params.get('code')!, clientId: dynamic ? returnedClient! : clientId });
    });
  });
  // Attach immediately: cancellation/browser failures can occur before the callback is awaited.
  void callback.catch(() => {});
  const abort = (): void => { rejectCallback(new Error('Sign-in cancelled.')); server.close(); server.closeAllConnections(); };
  options.signal.addEventListener('abort', abort, { once: true });
  const timeout = setTimeout(() => { rejectCallback(new Error('Sign-in timed out after three minutes. Retry when ready.')); server.close(); server.closeAllConnections(); }, 180_000);
  try {
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    options.signal.throwIfAborted();
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('Cannot open the local sign-in callback.');
    const redirectUri = `http://127.0.0.1:${address.port}/auth/callback`;
    const url = new URL(discovery.authorization_endpoint);
    url.search = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: 'openid profile email', state, nonce, code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url') }).toString();
    if (options.provider === 'google') url.searchParams.set('prompt', 'select_account');
    else { url.searchParams.set('resource', 'https://api.openai.com/v1'); url.searchParams.set('ext_agent_host_id', options.hostId!); if (dynamic) url.searchParams.set('agent_name_hint', 'AgentSync'); }
    if (!await options.openBrowser(url.toString())) throw new Error('The system browser could not be opened.');
    const result = await callback;
    const form = new URLSearchParams({ grant_type: 'authorization_code', code: result.code, client_id: result.clientId, code_verifier: verifier, redirect_uri: redirectUri });
    if (options.provider === 'google' && options.clientSecret) form.set('client_secret', options.clientSecret);
    if (options.provider === 'openai') form.set('resource', 'https://api.openai.com/v1');
    const token = await getJson(discovery.token_endpoint, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: form }) as { id_token?: unknown };
    if (typeof token.id_token !== 'string') throw new Error('The provider did not return an identity token.');
    const jwks = await getJson(discovery.jwks_uri) as { keys?: unknown };
    if (!Array.isArray(jwks.keys) || jwks.keys.length > 100) throw new Error('Invalid provider signing keys.');
    const identity = verifyIdentity(token.id_token, jwks.keys, { issuer: discovery.issuer, clientId: result.clientId, nonce });
    if (options.previous && (identity.issuer !== options.previous.issuer || identity.subject !== options.previous.subject || identity.clientId !== options.previous.clientId)) throw new Error('A different account was selected. Existing source was not changed; use Add account to connect it separately.');
    options.signal.throwIfAborted();
    return identity;
  } finally { clearTimeout(timeout); options.signal.removeEventListener('abort', abort); server.close(); server.closeAllConnections(); }
}
