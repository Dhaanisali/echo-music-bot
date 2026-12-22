// Who may do what, and skip votes. One pure policy for slash commands and buttons. No Discord connection needed.
import { PermissionFlagsBits } from 'discord.js';

// member: { id, roleIds: string[], perms: { has(flag) } }. Administrators and Manage Server always count.
export function isDJ(member, djRoleIds = []) {
  const p = member.perms;
  if (p.has(PermissionFlagsBits.Administrator) || p.has(PermissionFlagsBits.ManageGuild)) return true;
  if (djRoleIds.length) return djRoleIds.some((id) => member.roleIds.includes(id));
  return [PermissionFlagsBits.ManageMessages, PermissionFlagsBits.KickMembers, PermissionFlagsBits.BanMembers].some((f) => p.has(f));
}

// Levels: 'dj' = DJs only. 'control' = DJs, the requester of the current song, or 2 or fewer listeners.
// 'queued' = control, plus the person who queued the song in question (remove).
// Returns null when allowed, else the refusal text, which says who can do it.
export function refusal(level, { member, djRoleIds = [], requesterId = null, listeners = 0, queuedBy = null }) {
  if (isDJ(member, djRoleIds)) return null;
  if (level === 'dj') return 'Only DJs can do that. Set DJ roles with /config.';
  if (member.id === requesterId || listeners <= 2) return null;
  if (level === 'queued' && member.id === queuedBy) return null;
  return 'Only DJs or the person who requested the current song can do that, unless 2 or fewer people are listening.';
}

// How a skip is decided. 'now' = skip at once. 'vote' = listeners vote.
// force (forceskip) is DJ only and never votes. button: the Skip button skips at once when no DJ roles are set.
export function skipRule({ member, djRoleIds = [], requesterId = null, listeners = 0, button = false, force = false }) {
  if (force) return isDJ(member, djRoleIds) ? 'now' : 'refuse';
  if (button && !djRoleIds.length) return 'now';
  if (isDJ(member, djRoleIds) || member.id === requesterId || listeners <= 2) return 'now';
  return 'vote';
}

// Votes count only people still listening, one each. Half the listeners must agree, rounded up.
export function voteCount({ voters, listenerIds }) {
  const needed = Math.ceil(listenerIds.size / 2);
  const counted = [...voters].filter((id) => listenerIds.has(id)).length;
  return { counted, needed, total: listenerIds.size, passed: listenerIds.size > 0 && counted > 0 && counted >= needed };
}
