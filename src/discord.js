// Discord's web API and request signatures.
const PERM_ADMIN = 1n << 3n;
export const V2 = 1 << 15, EPHEMERAL = 1 << 6;

export class Discord {
  constructor(env) {
    this.env = env;
    this.api = env.DISCORD_API ?? 'https://discord.com/api/v10';
    let meta = {};
    try { meta = JSON.parse(env.META ?? '{}'); } catch { /* setup has not run */ }
    this.icons = meta.icons ?? {};
    this.commands = meta.commands ?? {};
  }
  async call(method, path, body, auth = `Bot ${this.env.DISCORD_TOKEN}`) {
    for (let tries = 0; ; tries++) {
      const res = await fetch(`${this.api}${path}`, { method, signal: AbortSignal.timeout(10_000), headers: { ...(auth && { authorization: auth }), ...(body && { 'content-type': 'application/json' }), 'user-agent': 'DiscordBot (echo-plus, 1.0)' }, body: body ? JSON.stringify(body) : undefined });
      if (res.status === 429 && tries < 2) { const wait = Number(res.headers.get('retry-after')) || 1; await res.body?.cancel(); if (wait > 5) throw new Error('Discord asked to slow down'); await new Promise((r) => setTimeout(r, wait * 1000 + 50)); continue; }
      if (res.status === 204) return null;
      const j = await res.json().catch(() => null);
      if (!res.ok) throw Object.assign(new Error(j?.message ?? `Discord answered ${res.status}`), { status: res.status });
      return j;
    }
  }
  // Cards. Nobody is ever pinged by a song title.
  #message(p) { return { ...p, flags: (p.flags ?? 0) & ~EPHEMERAL, allowed_mentions: { parse: [] } }; }
  post(channel, payload) { return this.call('POST', `/channels/${channel}/messages`, this.#message(payload)); }
  edit(channel, id, payload) { return this.call('PATCH', `/channels/${channel}/messages/${id}`, this.#message(payload)); }
  remove(channel, id) { return this.call('DELETE', `/channels/${channel}/messages/${id}`); }
  voiceStatus(channel, status) { return this.call('PUT', `/channels/${channel}/voice-status`, { status }); }
  editReply(inter, payload) { return this.call('PATCH', `/webhooks/${inter.application_id}/${inter.token}/messages/@original`, { ...payload, allowed_mentions: { parse: [] } }, null); }
  followUp(inter, payload) { return this.call('POST', `/webhooks/${inter.application_id}/${inter.token}`, { ...payload, allowed_mentions: { parse: [] } }, null); }

  // Who opened the player, proven by Discord: the login code gives the person, and the app's own token gives the place.
  async signIn(code, instanceId) {
    const res = await fetch(`${this.api}/oauth2/token`, { method: 'POST', signal: AbortSignal.timeout(10_000), headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: this.env.DISCORD_APP_ID, client_secret: this.env.DISCORD_CLIENT_SECRET, grant_type: 'authorization_code', code }) });
    if (!res.ok) { await res.body?.cancel(); throw new Error('Discord did not accept the sign-in. Close the player and open it again.'); }
    const { access_token } = await res.json();
    const [user, instance] = await Promise.all([
      this.call('GET', '/users/@me', null, `Bearer ${access_token}`),
      this.call('GET', `/applications/${this.env.DISCORD_APP_ID}/activity-instances/${encodeURIComponent(instanceId)}`),
    ]);
    if (!instance?.users?.includes(user.id)) throw new Error('Open the player from a Discord channel.');
    const { guild_id: guildId = null, channel_id: channelId } = instance.location;
    const face = (hash, base) => (hash ? `https://cdn.discordapp.com/${base}/${hash}.png?size=64` : null);
    const who = { id: user.id, name: user.global_name ?? user.username, avatar: face(user.avatar, `avatars/${user.id}`) ?? `https://cdn.discordapp.com/embed/avatars/${(BigInt(user.id) >> 22n) % 6n}.png`, roleIds: [], perms: '0', voiceChannelId: null };
    if (guildId) {
      const [member, guild, channel] = await Promise.all([this.call('GET', `/guilds/${guildId}/members/${user.id}`), this.call('GET', `/guilds/${guildId}`), this.call('GET', `/channels/${channelId}`).catch(() => null)])
        .catch(() => { throw new Error('The bot is not in this server yet. Add it with the invite link first.'); });
      who.name = member.nick ?? who.name;
      who.avatar = face(member.avatar, `guilds/${guildId}/users/${user.id}/avatars`) ?? who.avatar;
      who.roleIds = member.roles;
      who.perms = String(guild.owner_id === user.id ? PERM_ADMIN : guild.roles.filter((r) => r.id === guildId || member.roles.includes(r.id)).reduce((p, r) => p | BigInt(r.permissions), 0n));
      if ([2, 13].includes(channel?.type)) who.voiceChannelId = channelId;
    }
    return { access_token, who, room: guildId ?? `dm-${channelId}` };
  }
}

const hex = (s) => Uint8Array.from(s.match(/../g) ?? [], (b) => parseInt(b, 16));
// Only Discord can send commands: every request is signed with the app's key.
export async function verified(req, body, publicKey) {
  const sig = req.headers.get('x-signature-ed25519'), at = req.headers.get('x-signature-timestamp');
  if (!publicKey || !/^[0-9a-f]{128}$/i.test(sig ?? '') || !at) return false;
  try {
    const key = await crypto.subtle.importKey('raw', hex(publicKey), { name: 'Ed25519' }, false, ['verify']);
    return await crypto.subtle.verify('Ed25519', key, hex(sig), new TextEncoder().encode(at + body));
  } catch { return false; }
}
