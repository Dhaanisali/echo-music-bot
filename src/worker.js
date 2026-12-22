// The Worker's front door. Files in public/ are served by Cloudflare before this runs.
import { onInteraction } from './commands.js';
import { Discord, verified } from './discord.js';
import { seal, open } from './sign.js';
import * as stream from './stream.js';
export { Room } from './room.js';
export { Library } from './library-store.js';

const SESSION_MS = 12 * 3600_000;
const LOCAL = ['localhost', '127.0.0.1'];
// A YouTube song goes through its room, so that everyone there shares one lookup: all hear it, or nobody does.
async function viaRoom(env, req, token) {
  const room = (await open(env, 'audio', token))?.r;
  if (!room) return null;
  const res = await env.ROOM.get(env.ROOM.idFromString(room)).fetch(req);
  return new Response(res.ok ? await res.arrayBuffer() : res.body, res); // read at once: the room can sleep while a player takes its time
}
const json = (data, status = 200) => Response.json(data, { status, headers: { 'cache-control': 'no-store' } });

async function session(env, who, room, extra = {}) { return json({ ...extra, session: await seal(env, 'session', { who, room }, SESSION_MS) }); }

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const [, area, name, token] = url.pathname.split('/');
    if (url.pathname === '/interactions' && req.method === 'POST') {
      const body = await req.text();
      if (!await verified(req, body, env.DISCORD_PUBLIC_KEY)) return new Response('Bad signature', { status: 401 });
      return onInteraction(JSON.parse(body), env, ctx);
    }
    if (area !== 'api') return new Response('Not found', { status: 404 });
    try {
      switch (name) {
        case 'config': return json({ appId: env.DISCORD_APP_ID ?? null, name: env.APP_NAME ?? 'Echo' });
        case 'session': {
          if (req.method !== 'POST') return json({ error: 'Use POST' }, 405);
          const { code, instanceId } = await req.json();
          if (typeof code !== 'string' || typeof instanceId !== 'string') return json({ error: 'Something is missing' }, 400);
          const { access_token, who, room } = await new Discord(env).signIn(code, instanceId);
          return session(env, who, room, { access_token });
        }
        // Only for trying the player on your own computer. It does not exist on Cloudflare: both checks fail there.
        case 'dev-session': {
          if (env.DEV_LOGIN !== '1' || !LOCAL.includes(url.hostname)) return json({ error: 'Not found' }, 404);
          const id = url.searchParams.get('id') ?? '1';
          return session(env, { id, name: `Tester ${id}`, avatar: null, roleIds: [], perms: url.searchParams.get('perms') ?? '0', voiceChannelId: null }, 'dev');
        }
        case 'ws': {
          const s = await open(env, 'session', url.searchParams.get('s'));
          if (!s) return json({ error: 'Signed out' }, 401);
          const headers = new Headers(req.headers);
          headers.set('x-who', encodeURIComponent(JSON.stringify(s.who)));
          return env.ROOM.get(env.ROOM.idFromName(s.room)).fetch(new Request('https://room/', { headers }));
        }
        case 'source': return await viaRoom(env, req, token) ?? await stream.source(env, token, url);
        case 'audio': return await viaRoom(env, req, token) ?? await stream.audio(req, env, token, url);
        case 'hls': return await stream.hls(env, token, url);
        case 'part': return await stream.part(env, token);
        case 'art': return await stream.art(url);
        default: return json({ error: 'Not found' }, 404);
      }
    } catch (e) {
      console.error(`${name} failed:`, e.message);
      return json({ error: name === 'session' ? e.message : 'Something went wrong' }, 500);
    }
  },
};
