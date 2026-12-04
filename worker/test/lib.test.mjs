import test from 'node:test';
import assert from 'node:assert/strict';
import { hashPassword, verifyPassword, signSession, readSession, parseCookies, b64encode } from '../src/lib.js';

test('password hash round trip', async () => {
  const h = await hashPassword('correct horse', 2000);
  assert.match(h, /^pbkdf2_sha256\$2000\$[A-Za-z0-9+/=]{24}\$[A-Za-z0-9+/=]{44}$/);
  assert.equal(await verifyPassword('correct horse', h), true);
  assert.equal(await verifyPassword('wrong', h), false);
});

test('password hash where the salt text itself was used', async () => {
  const saltText = b64encode(new Uint8Array(16).fill(7));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode('pw'), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: new TextEncoder().encode(saltText), iterations: 2000 }, key, 256);
  const stored = `pbkdf2_sha256$2000$${saltText}$${b64encode(new Uint8Array(bits))}`;
  assert.equal(await verifyPassword('pw', stored), true);
});

test('rejects malformed hashes', async () => {
  assert.equal(await verifyPassword('x', ''), false);
  assert.equal(await verifyPassword('x', 'plain'), false);
  assert.equal(await verifyPassword('x', 'pbkdf2_sha256$1$a$b'), false);
  assert.equal(await verifyPassword('x', 'pbkdf2_sha256$999999999$AAAA$AAAA'), false);
});

test('session sign, read, tamper and expiry', async () => {
  const now = 1_800_000_000;
  const token = await signSession({ sub: 'a', email: 'a@b.c', exp: now + 60 }, 'secret');
  assert.equal((await readSession(token, 'secret', now)).email, 'a@b.c');
  assert.equal(await readSession(token, 'other-secret', now), null);
  assert.equal(await readSession(token, 'secret', now + 61), null);
  const [body, sig] = token.split('.');
  const forged = Buffer.from(JSON.stringify({ sub: 'a', email: 'admin@b.c', role: 'admin', exp: now + 60 })).toString('base64url');
  assert.equal(await readSession(`${forged}.${sig}`, 'secret', now), null);
  assert.equal(await readSession(body, 'secret', now), null);
  assert.equal(await readSession(null, 'secret', now), null);
});

test('cookie parsing', () => {
  assert.deepEqual(parseCookies('a=1; cms_session=x.y; b=2'), { a: '1', cms_session: 'x.y', b: '2' });
  assert.deepEqual(parseCookies(null), {});
});
