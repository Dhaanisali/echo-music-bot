<p align="center"><img src="logo/discord-banner.png" alt="Echo: a sleepy black cat with headphones" width="720"></p>

<h1 align="center">Echo</h1>

<p align="center">
  <b>A sleepy cat that plays music in your Discord server.</b><br>
  You run it on your own PC, with your own bot. No dashboard, just slash commands and buttons.
</p>

<p align="center"><img src="docs/player.png" alt="Echo's player card: song, artwork, what is up next, and buttons to pause, skip, stop, shuffle, loop, like and see lyrics" width="560"></p>

## What it does
- 🎵 **Plays almost anything:** a song name, your own audio file, or a link from YouTube, SoundCloud, Bandcamp, Spotify, Apple Music or Deezer
- 🎛️ **Effects:** bass boost, nightcore, 8D, speed, pitch and more
- 💜 **Your library:** playlists, liked songs, lyrics, history and top songs
- 🌙 **Keeps going:** 24/7 mode, and autoplay with similar songs
- 🗳️ **Fair for everyone:** vote to skip, and DJ roles

## Get started (Windows)
**1. Install Node.js and ffmpeg.** Paste this into PowerShell:
```powershell
winget install --id OpenJS.NodeJS --exact
winget install --id Gyan.FFmpeg --exact
```
**2. Download Echo.** Choose **Code > Download ZIP** on this page and unzip it.

**3. Make your bot.** In the [Discord Developer Portal](https://discord.com/developers/applications), click **New Application**, then **Bot > Reset Token**, and copy the token. Keep it secret: whoever has it controls your bot.

**4. Double-click `setup.cmd`.** Paste your token when it asks, then open the link it prints to add the bot to your server. If Windows warns you, choose **More info > Run anyway**.

**5. Double-click `start.cmd`.** Join a voice channel and type `/play`. Echo plays as long as that window is open.

On Linux, or want it to start by itself? See the [guide](docs/GUIDE.md).

## First things to try
| Type this | To |
|---|---|
| `/play` | play a song or a link |
| `/search` | pick the exact version |
| `/queue` | see what's next |
| `/skip` | skip, if you're not feeling it |
| `/nightcore` | make it faster and higher |
| `/playlist save` | keep the queue for later |
| `/help` | see everything else |

<table>
  <tr>
    <td valign="top" width="50%"><img src="docs/queue.png" alt="The queue card with the next five songs and the time left"></td>
    <td valign="top" width="50%"><img src="docs/settings.png" alt="The settings card: 24/7, autoplay, voice status, default volume and DJ roles"></td>
  </tr>
  <tr>
    <td align="center"><code>/queue</code></td>
    <td align="center"><code>/config</code></td>
  </tr>
</table>

<p align="center"><sub>Pictures are drawn from Echo's real cards, with made-up songs. Discord may look a little different.</sub></p>

## Give it the Echo look
In the Developer Portal, open **Bot** and upload `logo/discord-avatar.png` and `logo/discord-banner.png`. Changed the code? Then please use your own name and pictures: see [BRANDING.md](BRANDING.md).

## Something wrong?
- **Songs stopped playing:** close Echo, run `npm.cmd run update-ytdlp` in its folder, and start it again. YouTube changes often.
- **Echo can't join or talk:** type `/debug` to see which permission is missing.
- **Something else:** open an issue. Echo is a hobby project, so answers and fixes are not promised.

## Please use it kindly
Playing YouTube audio this way goes against YouTube's terms. Keep your bot private, play only music you have the right to play, and follow the rules of each service and the law where you live. Echo is not connected to Discord, YouTube, Spotify or any other service named here.

## Licence
The code is [MIT](LICENSE). The Echo name, cat and pictures are [all rights reserved](BRANDING.md). Icons are [Dooicons](icons/LICENSE), MIT.
