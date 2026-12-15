// Pure helpers: password check and signed session cookie. No network calls here, so they can be unit tested.

const enc = new TextEncoder();

export function b64encode(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

export function b64decode(str) {
  const clean = str.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function pbkdf2(password, saltBytes, iterations, lengthBytes) {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: saltBytes, iterations }, key, lengthBytes * 8);
  return new Uint8Array(bits);
}

// Stored format (shared with the Viber dashboard's agents table): pbkdf2_sha256$<iterations>$<salt b64>$<hash b64>
export async function hashPassword(password, iterations = 50000) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await pbkdf2(password, salt, iterations, 32);
  return `pbkdf2_sha256$${iterations}$${b64encode(salt)}$${b64encode(hash)}`;
}

export async function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2_sha256') return false;
  const iterations = Number(parts[1]);
  if (!Number.isInteger(iterations) || iterations < 1000 || iterations > 200000) return false;
  let expected;
  try { expected = b64decode(parts[3]); } catch { return false; }
  // The salt is normally the decoded bytes. Some writers use the base64 text itself as the salt, so accept that too.
  const salts = [];
  try { salts.push(b64decode(parts[2])); } catch { /* fall through */ }
  salts.push(enc.encode(parts[2]));
  for (const salt of salts) {
    const got = await pbkdf2(password, salt, iterations, expected.length);
    if (timingSafeEqual(got, expected)) return true;
  }
  return false;
}

async function hmac(secret, text) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(text)));
}

const b64url = (bytes) => b64encode(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export async function signSession(payload, secret) {
  const body = b64url(enc.encode(JSON.stringify(payload)));
  const sig = b64url(await hmac(secret, body));
  return `${body}.${sig}`;
}

export async function readSession(token, secret, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (!token || typeof token !== 'string') return null;
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  const expected = await hmac(secret, body);
  let given;
  try { given = b64decode(sig); } catch { return null; }
  if (!timingSafeEqual(given, expected)) return null;
  let payload;
  try { payload = JSON.parse(new TextDecoder().decode(b64decode(body))); } catch { return null; }
  if (!payload || typeof payload.exp !== 'number' || payload.exp < nowSeconds) return null;
  return payload;
}

export function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

const lower = (s) => String(s || '').trim().toLowerCase();
// Which address a reply goes from. Never chosen by the browser. Freshdesk records no mailbox on tickets the team
// creates by hand, and some tickets arrive on another insurer's mailbox, so the choice follows what the team does:
//   1. the address the team's last reply on this ticket came from,
//   2. else the mailbox the ticket arrived on,
//   3. else the insurer's usual address for this kind of ticket (set in the database).
// With a rule for the insurer, steps 1 to 3 only ever return an address on that insurer's allowed list.
export function pickMailbox({ rule, boxes, ticketBox, earlier, type }) {
  const allowed = rule && Array.isArray(rule.allowed) ? rule.allowed.map(lower) : null;
  const ok = (a) => !!a && boxes.has(a) && (!allowed || allowed.includes(a));
  if (!allowed) return ticketBox ? { ...ticketBox, why: 'ticket' } : null;
  if (ok(earlier)) return { ...boxes.get(earlier), why: 'earlier' };
  if (ticketBox && ok(lower(ticketBox.email))) return { ...ticketBox, why: 'ticket' };
  const usual = lower((rule.by_type && type && rule.by_type[type]) || rule.default);
  return ok(usual) ? { ...boxes.get(usual), why: 'rule' } : null;
}
