import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { Identity, googleClient, oauthSignIn, verifyIdentity } from '../src/oauth';
import { verifiedAccount } from '../src/providers';
import { Account } from '../src/model';

const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...pair.publicKey.export({ format: 'jwk' }), kid: 'test-key', alg: 'RS256', use: 'sig' };
const now = Math.floor(Date.now() / 1000);
function jwt(claims: Record<string, unknown> = {}, header: Record<string, unknown> = {}): string {
  const first = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'test-key', ...header })).toString('base64url');
  const second = Buffer.from(JSON.stringify({ iss: 'https://auth.openai.com', sub: 'user-1', aud: 'oaiapp_test', nonce: 'test-nonce', iat: now, exp: now + 3600, email: 'test@example.invalid', email_verified: true, ...claims })).toString('base64url');
  return `${first}.${second}.${sign('RSA-SHA256', Buffer.from(`${first}.${second}`), pair.privateKey).toString('base64url')}`;
}
const expected = { issuer: 'https://auth.openai.com', clientId: 'oaiapp_test', nonce: 'test-nonce', now };
test('identity verification checks signatures and every binding before returning profile data', () => {
  const identity = verifyIdentity(jwt(), [jwk], expected);
  assert.equal(identity.subject, 'user-1'); assert.equal(identity.email, 'test@example.invalid');
  for (const claims of [{ iss: 'https://evil.invalid' }, { aud: 'someone-else' }, { nonce: 'wrong' }, { exp: now }, { iat: now + 1000 }, { sub: '' }, { nbf: now + 1000 }, { aud: ['oaiapp_test', 'other'] }, { azp: 'other' }]) assert.throws(() => verifyIdentity(jwt(claims), [jwk], expected), /claims/);
  assert.throws(() => verifyIdentity(jwt({}, { alg: 'none' }), [jwk], expected), /signature/);
  const [h, p, s] = jwt().split('.');
  assert.throws(() => verifyIdentity(`${h}.${p}.${(s.startsWith('a') ? 'b' : 'a') + s.slice(1)}`, [jwk], expected), /signature/);
  assert.throws(() => verifyIdentity(jwt(), [{ ...jwk, kid: 'other' }], expected), /signature/);
  assert.throws(() => verifyIdentity(jwt(), [jwk, jwk], expected), /signature/);
});
function mockedFlow(provider: 'openai' | 'google', overrides: { badNonce?: boolean; denied?: boolean; duplicateCode?: boolean; badClient?: boolean; callbackMismatch?: boolean } = {}) {
  let auth: URL;
  const calls: { url: string; form?: URLSearchParams }[] = [];
  const issuer = provider === 'openai' ? 'https://auth.openai.com' : 'https://accounts.google.com';
  const authEndpoint = provider === 'openai' ? `${issuer}/api/accounts/authorize` : `${issuer}/o/oauth2/v2/auth`;
  const tokenEndpoint = provider === 'openai' ? `${issuer}/api/accounts/oauth/token` : 'https://oauth2.googleapis.com/token';
  const jwksUri = provider === 'openai' ? `${issuer}/.well-known/jwks.json` : 'https://www.googleapis.com/oauth2/v3/certs';
  const clientId = provider === 'openai' ? 'oaiapp_test' : 'desktop.apps.googleusercontent.com';
  const request: typeof fetch = async (input, init) => {
    const url = String(input); const form = init?.body ? new URLSearchParams(String(init.body)) : undefined;
    calls.push({ url, form });
    if (url.endsWith('/.well-known/openid-configuration')) return Response.json({ issuer, authorization_endpoint: authEndpoint, token_endpoint: tokenEndpoint, jwks_uri: jwksUri });
    if (url === jwksUri) return Response.json({ keys: [jwk] });
    if (url === tokenEndpoint) {
      assert.equal(form!.get('redirect_uri'), auth.searchParams.get('redirect_uri'));
      assert.equal(createHash('sha256').update(form!.get('code_verifier')!).digest('base64url'), auth.searchParams.get('code_challenge'));
      assert.equal(form!.get('client_id'), clientId);
      return Response.json({ id_token: jwt({ iss: issuer, aud: clientId, nonce: overrides.badNonce ? 'wrong' : auth.searchParams.get('nonce') }), access_token: 'not-retained', refresh_token: 'not-retained' });
    }
    throw new Error(`Unexpected test endpoint: ${url}`);
  };
  const openBrowser = async (url: string): Promise<boolean> => {
    auth = new URL(url);
    assert.equal(auth.searchParams.get('scope'), 'openid profile email');
    assert.equal(auth.searchParams.get('code_challenge_method'), 'S256');
    const callback = new URL(auth.searchParams.get('redirect_uri')!);
    assert.equal(callback.hostname, '127.0.0.1');
    if (overrides.callbackMismatch) {
      const wrong = new URL(callback); wrong.searchParams.set('state', 'forged'); wrong.searchParams.set('code', 'bad');
      assert.equal((await fetch(wrong)).status, 400);
    }
    callback.searchParams.set('state', auth.searchParams.get('state')!);
    if (overrides.denied) callback.searchParams.set('error', 'access_denied');
    else { callback.searchParams.set('code', 'test-code'); if (overrides.duplicateCode) callback.searchParams.append('code', 'second'); }
    if (provider === 'openai') callback.searchParams.set('client_id', overrides.badClient ? 'some-other-client' : clientId);
    await fetch(callback); return true;
  };
  const options = { provider, hostId: 'urn:uuid:00000000-0000-4000-8000-000000000000', clientId: provider === 'google' ? clientId : undefined, clientSecret: provider === 'google' ? 'desktop-test-secret' : undefined, signal: AbortSignal.timeout(10_000), request, openBrowser };
  return { options, calls };
}
test('ChatGPT sign-in uses dynamic registration, loopback, PKCE, state and verified identity only', async () => {
  const mock = mockedFlow('openai', { callbackMismatch: true });
  const identity = await oauthSignIn(mock.options);
  assert.equal(identity.clientId, 'oaiapp_test'); assert.equal(identity.subject, 'user-1');
  assert.ok(!JSON.stringify(identity).includes('not-retained'));
  assert.equal(mock.calls.find(c => c.form)?.form?.get('resource'), 'https://api.openai.com/v1');
});
test('Google sign-in uses the configured Desktop client and verifies its signed identity', async () => {
  const mock = mockedFlow('google'); const identity = await oauthSignIn(mock.options);
  assert.equal(identity.issuer, 'https://accounts.google.com');
  assert.equal(mock.calls.find(c => c.form)?.form?.get('client_secret'), 'desktop-test-secret');
});
test('denied, duplicated, or invalid callbacks never exchange a code', async () => {
  for (const override of [{ denied: true }, { duplicateCode: true }, { badClient: true }]) {
    const mock = mockedFlow('openai', override);
    await assert.rejects(() => oauthSignIn(mock.options), /cancelled|invalid code/);
    assert.ok(!mock.calls.some(c => c.form));
  }
});
test('bad nonce, a different returning identity and unexpected discovery stop sign-in', async () => {
  const nonce = mockedFlow('openai', { badNonce: true });
  await assert.rejects(() => oauthSignIn(nonce.options), /claims/);
  const previous: Identity = { ...verifyIdentity(jwt(), [jwk], expected), subject: 'someone-else' };
  const account = mockedFlow('openai');
  await assert.rejects(() => oauthSignIn({ ...account.options, clientId: 'oaiapp_test', previous }), /different account/);
  const discovery = mockedFlow('openai');
  await assert.rejects(() => oauthSignIn({ ...discovery.options, request: async () => Response.json({ issuer: 'https://evil.invalid' }) }), /discovery/);
});
test('cancellation closes the local callback listener', async () => {
  const mock = mockedFlow('openai'); const controller = new AbortController(); let redirect = '';
  await assert.rejects(() => oauthSignIn({ ...mock.options, signal: controller.signal, openBrowser: async url => { redirect = new URL(url).searchParams.get('redirect_uri')!; controller.abort(); return true; } }), /cancelled/);
  await assert.rejects(() => fetch(redirect));
});
test('Google setup accepts Desktop clients only', () => {
  assert.deepEqual(googleClient({ installed: { client_id: 'desktop.apps.googleusercontent.com', client_secret: 'client-secret' } }), { clientId: 'desktop.apps.googleusercontent.com', clientSecret: 'client-secret' });
  for (const input of [{ web: { client_id: 'web' } }, { type: 'service_account' }, { installed: { client_id: 'bad' } }, { installed: { client_id: 'x.apps.googleusercontent.com', client_secret: 12 } }]) assert.throws(() => googleClient(input));
});
test('account connections are keyed by verified issuer, subject, client and provider, never email alone', () => {
  const identity = verifyIdentity(jwt(), [jwk], expected);
  const source: Account = { id: 'personal', provider: 'chatgpt', label: 'Personal', status: 'manual', itemIds: ['existing-skill'] };
  const connected = verifiedAccount([source], 'chatgpt', identity, source.id);
  assert.equal(connected[0].identity?.subject, 'user-1'); assert.deepEqual(connected[0].itemIds, ['existing-skill']);
  assert.equal(verifiedAccount(connected, 'chatgpt', identity).length, 1);
  const different = verifiedAccount(connected, 'chatgpt', { ...identity, subject: 'user-2' });
  assert.equal(different.length, 2);
  assert.throws(() => verifiedAccount(connected, 'chatgpt', { ...identity, subject: 'user-2' }, source.id), /different identity/);
  assert.throws(() => verifiedAccount(connected, 'antigravity', identity), /provider/);
  assert.equal(source.identity, undefined);
});
test('malformed credential responses never appear in returned errors', async () => {
  const mock = mockedFlow('openai'); const marker = 'private-token-value-must-not-appear';
  const request: typeof fetch = async (url, init) => String(url).endsWith('/oauth/token') ? new Response(`{"access_token":"${marker}", broken`) : mock.options.request(url, init);
  await assert.rejects(() => oauthSignIn({ ...mock.options, request }), error => {
    assert.match((error as Error).message, /invalid JSON/); assert.ok(!String(error).includes(marker)); return true;
  });
  const header = Buffer.from('{bad token secret').toString('base64url');
  assert.throws(() => verifyIdentity(`${header}.e30.c2ln`, [jwk], expected), error => {
    assert.match((error as Error).message, /malformed identity/); assert.ok(!String(error).includes('token secret')); return true;
  });
});
