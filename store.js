// Per-guild settings in SQLite (node:sqlite, built in). One row per server; defaults apply until a row is written.
// Parameterised queries only. Tests open ':memory:'. The bot opens data/bot.db and exits if that fails.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

export const DEFAULTS = { alwaysOn: false, voiceChannelId: null, textChannelId: null, voiceStatus: true, defaultVolume: 100, djRoleIds: [], autoplay: false };
const SESSION_GAP_MS = 30 * 60_000; // a longer silence starts a new listening session
const KEEP_MS = 366 * 24 * 3600_000;
export const MAX_PLAYLISTS = 50;
export const MAX_SAVED = 500;
const MIGRATIONS = [
  `CREATE TABLE guild_settings (
     guild_id TEXT PRIMARY KEY,
     always_on INTEGER NOT NULL DEFAULT 0,
     voice_channel_id TEXT,
     text_channel_id TEXT,
     voice_status INTEGER NOT NULL DEFAULT 1,
     default_volume INTEGER NOT NULL DEFAULT 100,
     dj_role_ids TEXT NOT NULL DEFAULT '[]')`,
  `ALTER TABLE guild_settings ADD COLUMN autoplay INTEGER NOT NULL DEFAULT 0;
   CREATE TABLE playlists (
     id INTEGER PRIMARY KEY,
     user_id TEXT NOT NULL,
     name TEXT NOT NULL COLLATE NOCASE,
     tracks TEXT NOT NULL DEFAULT '[]',
     UNIQUE (user_id, name));
   CREATE TABLE plays (
     guild_id TEXT NOT NULL,
     at INTEGER NOT NULL,
     session INTEGER NOT NULL,
     song TEXT NOT NULL,
     artist TEXT,
     track TEXT NOT NULL);
   CREATE INDEX plays_by_time ON plays (guild_id, at);`,
];

export function openStore(file = path.join(import.meta.dirname, 'data', 'bot.db')) {
  const memory = file === ':memory:';
  if (!memory) mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  if (!memory) db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 3000');
  const version = db.prepare('PRAGMA user_version').get().user_version;
  if (version > MIGRATIONS.length) throw new Error(`database schema ${version} is newer than this bot understands`);
  for (let v = version; v < MIGRATIONS.length; v++) {
    db.exec(`BEGIN; ${MIGRATIONS[v]}; PRAGMA user_version = ${v + 1}; COMMIT;`);
  }

  const selectOne = db.prepare('SELECT * FROM guild_settings WHERE guild_id = ?');
  const selectAlwaysOn = db.prepare('SELECT guild_id FROM guild_settings WHERE always_on = 1');
  const upsert = db.prepare(`INSERT INTO guild_settings
      (guild_id, always_on, voice_channel_id, text_channel_id, voice_status, default_volume, dj_role_ids, autoplay)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(guild_id) DO UPDATE SET always_on = excluded.always_on, voice_channel_id = excluded.voice_channel_id,
      text_channel_id = excluded.text_channel_id, voice_status = excluded.voice_status,
      default_volume = excluded.default_volume, dj_role_ids = excluded.dj_role_ids, autoplay = excluded.autoplay`);
  db.prepare('DELETE FROM plays WHERE at < ?').run(Date.now() - KEEP_MS);

  const get = (guildId) => {
    const r = selectOne.get(String(guildId));
    if (!r) return { ...DEFAULTS, djRoleIds: [] };
    return { alwaysOn: r.always_on === 1, voiceChannelId: r.voice_channel_id, textChannelId: r.text_channel_id,
      voiceStatus: r.voice_status === 1, defaultVolume: r.default_volume, djRoleIds: JSON.parse(r.dj_role_ids), autoplay: r.autoplay === 1 };
  };
  const list = (r) => r && { id: r.id, userId: r.user_id, name: r.name, tracks: JSON.parse(r.tracks) };
  const q = {
    lists: db.prepare('SELECT * FROM playlists WHERE user_id = ? ORDER BY name'),
    byName: db.prepare('SELECT * FROM playlists WHERE user_id = ? AND name = ?'),
    byId: db.prepare('SELECT * FROM playlists WHERE id = ?'),
    save: db.prepare('INSERT INTO playlists (user_id, name, tracks) VALUES (?, ?, ?) ON CONFLICT (user_id, name) DO UPDATE SET tracks = excluded.tracks'),
    rename: db.prepare('UPDATE playlists SET name = ? WHERE id = ?'),
    drop: db.prepare('DELETE FROM playlists WHERE id = ?'),
    last: db.prepare('SELECT at, session FROM plays WHERE guild_id = ? ORDER BY at DESC LIMIT 1'),
    play: db.prepare('INSERT INTO plays (guild_id, at, session, song, artist, track) VALUES (?, ?, ?, ?, ?, ?)'),
    topSongs: db.prepare('SELECT track, COUNT(*) AS n, MAX(at) FROM plays WHERE guild_id = ? AND at >= ? GROUP BY song ORDER BY n DESC, MAX(at) DESC LIMIT ?'),
    topArtists: db.prepare('SELECT artist, COUNT(*) AS n FROM plays WHERE guild_id = ? AND at >= ? AND artist IS NOT NULL GROUP BY artist COLLATE NOCASE ORDER BY n DESC LIMIT ?'),
    sessions: db.prepare('SELECT session, MIN(at) AS at, COUNT(*) AS n FROM plays WHERE guild_id = ? GROUP BY session ORDER BY session DESC LIMIT 10'),
    session: db.prepare('SELECT track FROM plays WHERE guild_id = ? AND session = ? ORDER BY at LIMIT 100'),
  };
  return {
    get,
    playlists: (userId) => q.lists.all(userId).map(list),
    playlist: (userId, name) => list(q.byName.get(userId, name)) ?? null,
    playlistById: (id) => list(q.byId.get(id)) ?? null,
    // Creates or replaces. The caller checks the limits.
    savePlaylist(userId, name, tracks) { q.save.run(userId, name, JSON.stringify(tracks)); return list(q.byName.get(userId, name)); },
    renamePlaylist: (id, name) => q.rename.run(name, id),
    deletePlaylist: (id) => q.drop.run(id),
    recordPlay(guildId, song, track, now = Date.now()) {
      const last = q.last.get(guildId);
      const session = last && now - last.at < SESSION_GAP_MS ? last.session : now;
      q.play.run(guildId, now, session, song, track.artist ?? null, JSON.stringify(track));
    },
    topSongs: (guildId, since, n = 10) => q.topSongs.all(guildId, since, n).map((r) => ({ track: JSON.parse(r.track), n: r.n })),
    topArtists: (guildId, since, n = 5) => q.topArtists.all(guildId, since, n).map((r) => ({ artist: r.artist, n: r.n })),
    sessions: (guildId) => q.sessions.all(guildId).map((r) => ({ id: r.session, at: r.at, n: r.n })),
    sessionTracks: (guildId, session) => q.session.all(guildId, session).map((r) => JSON.parse(r.track)),
    // Patch semantics: only the given fields change. Returns the stored settings.
    set(guildId, patch) {
      const s = { ...get(guildId), ...patch };
      upsert.run(String(guildId), s.alwaysOn ? 1 : 0, s.voiceChannelId, s.textChannelId, s.voiceStatus ? 1 : 0,
        s.defaultVolume, JSON.stringify(s.djRoleIds), s.autoplay ? 1 : 0);
      return s;
    },
    alwaysOnGuildIds: () => selectAlwaysOn.all().map((r) => r.guild_id),
    close: () => db.close(),
  };
}
