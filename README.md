# Echo

![Echo: half asleep, never off beat](logo/discord-banner.png)

A private music app for your Discord server. It runs entirely on a free Cloudflare Worker: no PC left on, no server, no FFmpeg, no yt-dlp.

It replaces the first Echo, which ran on your own PC, and keeps its commands, queue, votes, playlists and effects.

![The Echo player: the song picture wears cat ears and headphones, and the headphone cable is the progress bar](docs/player.png)

The song's picture is Echo. The ears and headphones move with the bass, and the headphone cable is the progress bar. Pause, and Echo falls asleep.

| Paused | Midnight theme and playlists | Sound and effects |
|---|---|---|
| ![Paused: Echo's sleeping face covers the picture](docs/asleep.png) | ![The player in the dark Midnight theme with a list of saved playlists](docs/midnight.png) | ![Sound window with sliders for volume, bass, treble, vocals, speed and pitch, and effect switches](docs/sound.png) |

## How it is different from the first Echo

The first Echo sat in the voice channel and played into it. A Worker cannot do that: Cloudflare has no UDP, which Discord voice needs. So Echo is now a **Discord Activity**, a player that opens inside the voice channel.

- Everyone who wants to listen opens the player. Type `/play`, or click **Open player** on the card.
- All players stay in step, so you hear the same moment of the same song.
- Everyone has their own volume, better sound than voice chat, and lyrics that follow the song.
- People in the channel who do not open the player hear nothing.

## Set it up (about 10 minutes, free)

You need [Node.js](https://nodejs.org) 22 or newer and a free [Cloudflare account](https://dash.cloudflare.com/sign-up). No card is needed.

**1. Make the Discord app.** Open the [Developer Portal](https://discord.com/developers/applications), press **New Application** and name it. Then:
- **Bot** page: press **Reset Token** and copy the token.
- **OAuth2** page: press **Reset Secret** and copy the client secret.
- **Activities → Settings** page: switch on **Enable Activities**.

**2. Get a YouTube search key.** Optional, but searching by name is much better with it. YouTube refuses searches from Cloudflare's addresses, and this is its official way in: 100 searches a day, free.
- Open the [Google Cloud console](https://console.cloud.google.com/apis/library/youtube.googleapis.com), make a project and press **Enable**.
- **Credentials → Create credentials → API key**. Limit the key to *YouTube Data API v3* and copy it.

**3. Run setup.** Double-click `setup.cmd`, or run `npm install` and `npm run setup`. It asks for the token, the secret and the key, and sends them straight to Cloudflare. They are not saved on your PC. The first time, a browser opens to sign in to Cloudflare.

**4. Two clicks in the portal.** Setup prints the exact links and values:
- **Activities → URL Mappings**: prefix `/`, target `echo-plus.<you>.workers.dev`
- **OAuth2 → Redirects**: `https://127.0.0.1`

**5. Invite it** with the link setup prints. Join a voice channel and type `/play`.

Only share the invite link with people you trust. To be sure nobody else can add the app, switch off **Public Bot** on the Bot page (set **Installation → Install Link** to None first).

## What works

| | |
|---|---|
| **Links** | YouTube songs, playlists, channels, mixes and live radio · SoundCloud · Spotify, Apple Music and Deezer (played from YouTube) |
| **Search** | By name. With a key from YouTube, else from SoundCloud, which has more covers and remixes. Results are remembered for 30 days, so repeats do not count |
| **When YouTube refuses** | YouTube sometimes asks Cloudflare to prove it is not a bot. Echo does not dodge that: it plays the same song from SoundCloud if it is there, else it moves on. After two refusals in a row it waits and keeps the queue, instead of skipping it |
| **Files** | Audio up to 50 MB with `/playfile` |
| **Not working** | Bandcamp links. Bandcamp only answers real browsers |

Links, playlists, mixes and autoplay do not use the 100 searches. Every song from a Spotify, Apple Music or Deezer link uses one when it is about to play.

All commands: `/help`. The rules: the person who requested the song, DJs, or anyone when two or fewer people listen can control it. Others vote to skip. When everyone leaves, the song waits for 3 minutes, or as long as you like with `/247`.

## Is it really free?

Yes, for a group of friends. The free plan gives 100,000 requests a day, and a song costs each listener about five. If you ever pass the limit, Cloudflare stops the app until the next day. It does not send a bill.

## Good to know

- **Playing from YouTube this way is against YouTube's terms**, as it is for every music bot. Keep it private. YouTube can change something or start refusing Cloudflare at any time. When songs stop working, look at the top of `src/youtube.js` first.
- **Voice channel status** needs the *Manage Channels* permission. Without it everything else works.
- **Name and look**: changed the code? Then use your own name and pictures: set `APP_NAME` in `wrangler.jsonc`, replace the `echo-*.svg` files and `icon.svg` in `public/`, and run `npm run deploy`. See [BRANDING.md](BRANDING.md).
- **Something broken?** `/debug` shows the last problem. `npx wrangler tail` shows what the Worker does.
- **Remove it**: `npx wrangler delete`, then delete the app in the Developer Portal.

## Working on it

| Command | What it does |
|---|---|
| `npm run try` | The player at `http://localhost:8787/?perms=32`, without Discord |
| `npm run deploy` | Puts your changes online |

| File | What it does |
|---|---|
| `src/worker.js` | The front door |
| `src/room.js` | One per server: queue, timing, votes, history |
| `src/library-store.js` | One per person: playlists |
| `src/commands.js`, `src/cards.js` | Commands, buttons and messages |
| `src/youtube.js`, `src/sources.js`, `src/search.js` | Finding songs |
| `src/stream.js` | Sends the audio to the players |
| `client/` | The player |

## Thanks

The code is [MIT](LICENSE). The Echo name, cat and lettering are [all rights reserved](BRANDING.md). Icons by [Dooicons](icons/LICENSE) (MIT). Fonts: Gochi Hand and Nunito (OFL, licences in `public/fonts` after a build). Lyrics from [LRCLIB](https://lrclib.net). The screenshots show open films by the [Blender Foundation and Blender Studio](https://studio.blender.org/films/) (CC BY).
