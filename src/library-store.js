// One of these per person: their playlists and liked songs, the same in every server.
import { DurableObject } from 'cloudflare:workers';
import { LIKED, pack, sameSong } from './library.js';

const MAX_PLAYLISTS = 50;
const MAX_SAVED = 500;
export const cleanName = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
const songs = (n) => `${n} song${n === 1 ? '' : 's'}`;

export class Library extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    // Ids are random, so an old button can never reach a newer playlist.
    this.sql.exec('CREATE TABLE IF NOT EXISTS playlists (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, tracks TEXT NOT NULL)');
  }
  #row(where, value) {
    const r = this.sql.exec(`SELECT * FROM playlists WHERE ${where} = ?`, value).toArray()[0];
    return r ? { id: r.id, name: r.name, tracks: JSON.parse(r.tracks) } : null;
  }
  #write(p) {
    this.sql.exec('INSERT INTO playlists (id, name, tracks) VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE SET name = excluded.name, tracks = excluded.tracks', p.id, p.name, JSON.stringify(p.tracks));
  }
  list() { return this.sql.exec('SELECT id, name, json_array_length(tracks) AS n FROM playlists ORDER BY name').toArray(); }
  get(name) { return this.#row('name', cleanName(name)); }
  byId(id) { return this.#row('id', id); }
  create(name, tracks, { unique = false } = {}) {
    let wanted = cleanName(name);
    if (!wanted) return { error: 'Give the playlist a name.' };
    if (unique && wanted === LIKED) wanted = 'Liked songs copy';
    const base = wanted;
    for (let i = 2; unique && this.#row('name', wanted); i++) wanted = `${base.slice(0, 50)} (${i})`;
    if (wanted.toLowerCase() === LIKED.toLowerCase()) return { error: 'That name is taken by your liked songs.' };
    if (this.#row('name', wanted)) return { error: `You already have a playlist called ${wanted}.` };
    if (!tracks.length) return { error: 'There are no songs to save.' };
    if (tracks.length > MAX_SAVED) return { error: `A playlist can hold ${MAX_SAVED} songs.` };
    if (this.list().length >= MAX_PLAYLISTS) return { error: `You can have ${MAX_PLAYLISTS} playlists.` };
    this.#write({ id: crypto.randomUUID(), name: wanted, tracks: tracks.map(pack) });
    return { ok: `Saved ${wanted}`, detail: songs(tracks.length) };
  }
  add(id, tracks) {
    const p = this.#row('id', id);
    if (!p) return { error: 'That playlist was deleted.' };
    if (p.tracks.length + tracks.length > MAX_SAVED) return { error: `A playlist can hold ${MAX_SAVED} songs.` };
    p.tracks.push(...tracks.map(pack));
    this.#write(p);
    return { ok: `Added to ${p.name}`, detail: tracks.length === 1 ? tracks[0].title : songs(tracks.length) };
  }
  removeSong(name, position) {
    const p = this.get(name);
    if (!p) return { error: 'You have no playlist with that name.' };
    if (!(position >= 1 && position <= p.tracks.length)) return { error: `There is no song at position ${position}.` };
    const [t] = p.tracks.splice(position - 1, 1);
    this.#write(p);
    return { ok: `Removed from ${p.name}`, detail: t.title };
  }
  rename(name, to) {
    const p = this.get(name);
    const wanted = cleanName(to);
    if (!p) return { error: 'You have no playlist with that name.' };
    if (p.name === LIKED) return { error: 'Liked songs cannot be renamed.' };
    if (!wanted) return { error: 'Give the playlist a name.' };
    const other = this.#row('name', wanted);
    if (wanted.toLowerCase() === LIKED.toLowerCase() || (other && other.id !== p.id)) return { error: `You already have a playlist called ${wanted}.` };
    this.#write({ ...p, name: wanted });
    return { ok: `Renamed to ${wanted}` };
  }
  remove(id) {
    const p = this.#row('id', id);
    if (!p) return { error: 'That playlist no longer exists.' };
    this.sql.exec('DELETE FROM playlists WHERE id = ?', id);
    return { ok: `Deleted ${p.name}` };
  }
  like(track) {
    const p = this.#row('name', LIKED) ?? { id: crypto.randomUUID(), name: LIKED, tracks: [] };
    const at = p.tracks.findIndex((t) => sameSong(t, track));
    if (at < 0 && p.tracks.length >= MAX_SAVED) return { error: `A playlist can hold ${MAX_SAVED} songs.` };
    if (at >= 0) p.tracks.splice(at, 1); else p.tracks.push(pack(track));
    this.#write(p);
    return { ok: at >= 0 ? 'Removed from Liked songs' : 'Added to Liked songs', detail: track.title, liked: at < 0 };
  }
  likes(track) { return this.#row('name', LIKED)?.tracks.some((t) => sameSong(t, track)) ?? false; }
}
