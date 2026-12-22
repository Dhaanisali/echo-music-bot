// Who may do what, and skip votes. The rules are Echo's (MIT); permissions arrive as Discord's bit string.
const BIT = { kick: 1n << 1n, ban: 1n << 2n, admin: 1n << 3n, manageGuild: 1n << 5n, manageMessages: 1n << 13n };
const has = (perms, ...bits) => { const p = BigInt(perms || 0); return bits.some((b) => (p & b) === b); };

export const canManage = (who) => has(who.perms, BIT.admin, BIT.manageGuild);
export function isDJ(who, djRoleIds = []) {
  if (canManage(who)) return true;
  if (djRoleIds.length) return djRoleIds.some((id) => who.roleIds.includes(id));
  return has(who.perms, BIT.manageMessages, BIT.kick, BIT.ban);
}
// 'dj' = DJs only. 'control' = DJs, whoever requested the song, or 2 or fewer listeners. 'queued' = control, plus whoever queued that song.
export function refusal(level, { who, djRoleIds = [], requesterId = null, listeners = 0, queuedBy = null }) {
  if (isDJ(who, djRoleIds)) return null;
  if (level === 'dj') return 'Only DJs can do that. Set DJ roles with /config.';
  if (who.id === requesterId || listeners <= 2) return null;
  if (level === 'queued' && who.id === queuedBy) return null;
  return 'Only DJs or the person who requested the current song can do that, unless 2 or fewer people are listening.';
}
export function skipRule({ who, djRoleIds = [], requesterId = null, listeners = 0, force = false }) {
  if (force) return isDJ(who, djRoleIds) ? 'now' : 'refuse';
  return isDJ(who, djRoleIds) || who.id === requesterId || listeners <= 2 ? 'now' : 'vote';
}
// Only people still listening count, one vote each. Half must agree, rounded up.
export function voteCount(voters, listenerIds) {
  const needed = Math.ceil(listenerIds.size / 2);
  const counted = [...voters].filter((id) => listenerIds.has(id)).length;
  return { counted, needed, total: listenerIds.size, passed: counted > 0 && counted >= needed };
}
