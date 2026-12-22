// Signed tokens: sessions and audio addresses. Nothing can be streamed through this Worker without one it made itself.
const enc = new TextEncoder();
const dec = new TextDecoder();
const keys = new Map();
const b64 = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64 = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

function keyFor(env, use) {
  if (!env.DISCORD_CLIENT_SECRET) throw new Error('DISCORD_CLIENT_SECRET is not set');
  const id = `${use}:${env.DISCORD_CLIENT_SECRET}`; // each use has its own key
  if (!keys.has(id)) keys.set(id, crypto.subtle.importKey('raw', enc.encode(id), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']));
  return keys.get(id);
}
export async function seal(env, use, data, ttlMs) {
  const body = b64(enc.encode(JSON.stringify({ ...data, exp: Date.now() + ttlMs })));
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', await keyFor(env, use), enc.encode(body)));
  return `${body}.${b64(sig)}`;
}
// Returns the data, or null when the token is changed, expired or made for something else.
export async function open(env, use, token) {
  try {
    const [body, sig] = String(token).split('.');
    if (!await crypto.subtle.verify('HMAC', await keyFor(env, use), unb64(sig), enc.encode(body))) return null;
    const data = JSON.parse(dec.decode(unb64(body)));
    return data.exp > Date.now() ? data : null;
  } catch { return null; }
}
