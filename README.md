<p align="center"><img src="logo/discord-banner.png" alt="Echo: a sleepy black cat with headphones" width="680"></p>

# Echo

*half asleep. never off beat.*

A Discord music bot that you run on your own computer, with your own bot token. It plays YouTube, SoundCloud and Bandcamp links, YouTube search text, and Spotify, Apple Music and Deezer links (the last three play a YouTube match). It also plays audio files you upload. There is no dashboard: everything is a slash command or a button.

> **Your responsibility:** playing YouTube audio this way goes against YouTube's terms. Use Echo privately, only with music you have the right to play, and follow the rules of each service and the law where you live. Echo is not connected to Discord, YouTube, Spotify or any other service it names.

## Set it up on Windows
**1. Install Node.js and ffmpeg.** In PowerShell:
```
winget install --id OpenJS.NodeJS --exact
winget install --id Gyan.FFmpeg --exact
```
**2. Download Echo.** On the GitHub page choose **Code > Download ZIP**. Unzip it into a folder where it can stay.

**3. Create your bot.** Go to https://discord.com/developers/applications, click **New Application** and give it a name. Open **Bot**, click **Reset Token** and copy the token. Never share it: anyone who has it controls your bot.

**4. Double-click `setup.cmd`.** It installs the packages, downloads yt-dlp, asks for your token, and prints a link that adds the bot to your server. If Windows warns about the file, choose **More info > Run anyway**.

**5. Double-click `start.cmd`.** When it says `Slash commands registered`, join a voice channel and type `/play`. The bot works while this window is open.

On Linux, install Node.js 24.2 or newer and ffmpeg, then run `node setup.js` and `npm start`. See [Host on Linux](#host-on-linux-ubuntu) to run it as a service.

### Give it the Echo look
Discord keeps the pictures with your application, so they do not come with the code. In the Developer Portal, open **Bot** and upload `logo/discord-avatar.png` as the icon and `logo/discord-banner.png` as the banner. Using the Echo look is fine on an unchanged copy. If you change the code, please use your own name and pictures: see [BRANDING.md](BRANDING.md).

### By hand, without the setup file
Run `npm ci`, put [yt-dlp](https://github.com/yt-dlp/yt-dlp/releases/latest) in a folder called `bin`, copy `.env.example` to `.env` and fill in `DISCORD_TOKEN`. To invite the bot, open **OAuth2 > URL Generator** in the portal and tick the scopes `bot` and `applications.commands`, and the permissions View Channels, Send Messages, Connect, Speak and **Set Voice Channel Status**.

## Good to know
- Commands register on startup and work in every server the bot is in.
- Settings, playlists and listening history are kept in `data/bot.db`, created on first run. If that file cannot be opened, the bot logs one line and exits, so settings are never lost silently.
- Never share your `.env` file or your `data` folder. Git ignores both.

## Start by itself on Windows
This is optional. A scheduled task starts the bot when you sign in to Windows, with no window. If the bot crashes, it starts again after 2 minutes. The task runs `run-echo.cmd` in this folder, so do not move or rename the folder afterwards.

Close `start.cmd` first. Then open PowerShell **in this folder** and paste the whole block:
```powershell
$me = "$env:USERDOMAIN\$env:USERNAME"
$action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\conhost.exe" -Argument '--headless cmd.exe /c run-echo.cmd' -WorkingDirectory $PWD.Path
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $me
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -Priority 5
Register-ScheduledTask 'Echo music bot' -Action $action -Trigger $trigger -Settings $settings -User $me
Start-ScheduledTask 'Echo music bot'
```
If it says "Access is denied", open PowerShell as administrator, `cd` to the folder and paste it again.

**Do not run `start.cmd` or `npm start` while the task is running**, or two bots use the same token. Before you start the task by hand, close the terminal the bot runs in. In PowerShell:
```
Start-ScheduledTask "Echo music bot"
Stop-ScheduledTask "Echo music bot"
Get-ScheduledTask "Echo music bot"
Get-Content data\echo.log -Tail 30 -Wait
Unregister-ScheduledTask "Echo music bot"
```
In order: start, stop, check (`Running` or `Ready`), see the log (run it in this folder, Ctrl+C leaves it), and remove the task. Stop lasts until you next sign in. After a stop, wait 5 seconds before you start again. Stop the task before you remove it.

## Host on Linux (Ubuntu)
Works on Ubuntu with an x86_64 or ARM64 (aarch64) processor. Use the same token only on one computer at a time: stop the bot on your PC before the server starts it. If your PC has the `Echo music bot` task, stop and remove it too, or the PC starts a second bot at your next sign-in. The commands below run in a terminal on the server, logged in as a normal user (not root). `sudo` asks for that user's password.

**1. Install the tools**
```
sudo apt update
sudo apt install -y ffmpeg curl ca-certificates
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt install -y nodejs
node --version
```
`node --version` must print v24.2.0 or newer (the bot checks `import.meta.main`, added in 24.2).

**2. Copy the project**
On your Windows PC, stop the bot. In the folder that contains `discord-music-bot`, make an archive without the parts the server makes itself:
```
tar -czf discord-music-bot.tar.gz --exclude=node_modules --exclude=bin --exclude=data --exclude=.env discord-music-bot
scp discord-music-bot.tar.gz ubuntu@SERVER_ADDRESS:
```
Replace `ubuntu` and `SERVER_ADDRESS` with your user and server. On the server:
```
tar -xzf discord-music-bot.tar.gz
cd discord-music-bot
```
To keep your playlists and settings, copy them too, while the bot is still stopped on your PC. Leave out `bot.db-wal` or `bot.db-shm` if that file is not on your PC. On the PC, from the project folder:
```
ssh ubuntu@SERVER_ADDRESS "mkdir -p discord-music-bot/data"
scp data/bot.db data/bot.db-wal data/bot.db-shm ubuntu@SERVER_ADDRESS:discord-music-bot/data/
```

**3. Install the packages**
```
npm ci --omit=dev
```

**4. Download yt-dlp**
Check your processor with `uname -m`. It prints `x86_64` or `aarch64`.
```
mkdir -p bin
curl -fL -o bin/yt-dlp https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux
chmod +x bin/yt-dlp
bin/yt-dlp --version
```
On `aarch64`, use `yt-dlp_linux_aarch64` at the end of the download link instead.

**5. Add your settings**
```
cp .env.example .env
nano .env
chmod 600 .env
```
In nano, fill in `DISCORD_TOKEN`, then press Ctrl+O, Enter, and Ctrl+X.

**6. Check that YouTube works, before you start the service**
```
bin/yt-dlp --ignore-config --js-runtimes "node:$(command -v node)" --no-playlist -f bestaudio -o - "https://www.youtube.com/watch?v=jNQXAC9IVRw" > /dev/null
echo $?
```
`0` means it works. If the message says "Sign in to confirm you're not a bot", YouTube blocks this server's address, and the bot cannot play YouTube from it.

**7. Run it as a service**
This starts the bot at boot and restarts it if it stops. The file is filled in for you, so paste the block as it is:
```
sudo tee /etc/systemd/system/discord-music-bot.service > /dev/null <<EOF
[Unit]
Description=Discord music bot
After=network-online.target
Wants=network-online.target

[Service]
User=$USER
WorkingDirectory=$HOME/discord-music-bot
ExecStart=/usr/bin/node --env-file-if-exists=.env index.js
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload
sudo systemctl enable --now discord-music-bot
```

**8. Logs and updates**
```
sudo systemctl status discord-music-bot
sudo journalctl -u discord-music-bot -f
```
`journalctl -f` shows the live log. Ctrl+C leaves the log, and the bot keeps running.

When YouTube breaks, update yt-dlp on the server:
```
sudo systemctl stop discord-music-bot
npm run update-ytdlp
sudo systemctl start discord-music-bot
```
After you change the code, run `sudo systemctl restart discord-music-bot`.

## Commands
**Play**
- `/play query`: text search or a link. Playlists and sets add up to 100 tracks.
- `/playnext query`, `/playnow query`: DJs only. Next, or now (the song that was playing is not put back).
- `/search query`: pick the exact version from a menu. The "Added" reply also has a **Wrong song? Pick another** button, which swaps the song where it is.
- `/playfile file`: an audio file up to 50 MB. Uploads cannot be saved to playlists or history, because Discord's links to them expire.
- `/lyrics song:[name]`: lyrics from LRCLIB, for the current song or any song. Only you see them.

**Queue**
- `/queue`: 10 songs a page, with Previous and Next buttons, the total and the time left
- `/np`: what is playing, and how far in it is
- `/move track to`, `/remove track`, `/duplicates` (same YouTube video, or same link)
- `/clear queue|filters`: empty the queue, or reset every filter and the volume

**Library**
- `/playlist play|save|add|remove|list|view|rename|delete|share|import`: your own playlists, up to 50 with 500 songs each. They follow you, not the server. `share` posts a card with a **Save a copy** button. `import` reads a playlist or album link (first 100 songs).
- The **Like** button on the player card saves the song to your "Liked songs" playlist. Press it again to remove it.
- `/top period play:[true]`: most played songs and artists in this server
- `/history list`, `/history play number`: the last 10 listening sessions (30 minutes of silence starts a new one). History is kept for a year.

**Controls**
- `/pause`, `/resume`, `/stop` (stops and clears; with 24/7 the bot stays in the channel)
- `/skip to:[position]`: skip, or vote to skip. `/forceskip to:[position]`: DJs only, and the songs it skips over are dropped (`/skip` keeps them at the end)
- `/previous`, `/replay`, `/seek time` (`1:28`, `1:02:03`, `1m 28s` or `88`)
- `/loop disable|current|all`

**Effects**
- `/volume` (1 to 200, 100 is normal; no value returns to the server's default volume), `/bassboost`, `/trebleboost`, `/vocalboost` (1 to 500, 100 is off), `/speed` and `/pitch` (25 to 400, 100 is normal): leave the value empty to turn one off
- `/nightcore`, `/demon`: toggle faster-and-higher or slower-and-deeper (they replace each other)
- `/8d hz` (0.1 to 10), `/tremolo frequency depth`, `/vibrato frequency depth`

**Settings** (Manage Server)
- `/247 enable:true|false`: stay in your voice channel with an empty queue and nobody listening. When nobody is listening the bot pauses, and resumes when someone joins (unless someone paused it). After a restart it rejoins the saved channel.
- `/autoplay enable:true|false` (DJs): when the queue ends, keep playing similar songs from YouTube while someone is listening. A song you request always goes first. Off by default.
- `/config`: one settings card. Toggles for 24/7, autoplay and voice channel status, the default volume, and up to 10 DJ roles.

**Other**
- `/help`: a menu of categories with clickable commands (or `/help command:play` for one command), `/ping`, `/debug` (voice connection, missing permissions, tool versions; only you see it)

## Who can do what
- **DJs** are members with a DJ role from `/config`. With no DJ roles set, anyone with Manage Messages, Kick Members or Ban Members is a DJ. Administrators and Manage Server always count.
- **DJ only:** `/playnext`, `/playnow`, `/forceskip`, `/autoplay`.
- **DJs, the person who requested the current song, or anyone when 2 or fewer people are listening:** pause, resume, stop, shuffle, loop, move, remove, duplicates, clear, previous, replay, seek, volume and all effects. `/remove` also works for the person who queued that song.
- **Skipping:** DJs, the requester, or 2 or fewer listeners skip at once. Otherwise it is a vote: half of the people in the channel (rounded up) must agree, one vote each, and only people still in the channel count. Votes reset on each new song, and the vote is checked again when someone leaves. The Skip button works the same way. With no DJ roles set, anyone can press Skip and Stop.
- **Settings and 24/7:** Manage Server only, checked on every button and menu too.
- Everyone must be in the bot's voice channel to control playback.

Effects and volume stay on across tracks while the bot is in the channel. Seeking and effect changes need a song with a known length under about 150 minutes. Livestreams and very long audio can be played but not changed.

The player card has Pause/Resume, Skip, Stop, Shuffle and Queue buttons, and a second row with Previous, Loop (shows the mode), Replay, Like and Lyrics. Its edge takes the colour of the artwork. While a song plays, the voice channel's status shows its title and artist (when the bot has Set Voice Channel Status).

## When YouTube breaks
Stop the bot, run `npm run update-ytdlp`, then start it again. yt-dlp is in `bin/` and is not updated automatically.

## Speed
- The bot keeps yt-dlp started and waiting, and downloads the next song while the current one plays.
- For the first song it asks YouTube in two ways and plays whichever answers first, usually within 4 to 11 seconds.
- Plain playback does not use ffmpeg. Volume, effects and seeking do, and the change can take a few seconds. The song keeps playing meanwhile.

## Limits
- Spotify, Apple Music and Deezer links play a YouTube search match, which can be a different version.
- Downloading YouTube audio goes against YouTube's terms. Keep your bot private: in the portal, turn off **Bot > Public Bot**.
- Lyrics searches send the song's title and artist to lrclib.net. Not every song has lyrics.
- Titles and artists come from the source metadata. A missing artwork just shows text.

## For developers
| File | What it does |
|---|---|
| `index.js` | Discord login, all commands and buttons, the queue and playback |
| `ui.js` | Every card: player, queue, help, settings |
| `audio.js`, `filters.js` | Gets the sound with yt-dlp and ffmpeg; volume and effects |
| `proc.js` | Starts yt-dlp and ffmpeg off the main thread. Start programs only through it, or the music freezes for seconds |
| `sources.js` | Turns links and search text into songs |
| `library.js`, `store.js` | Playlists and history; the database |
| `rules.js` | Who may do what (DJ, vote skip) |
| `color.js` | Card edge colour from the album art |
| `setup.js` | First-time setup |

## Support
Echo is a hobby project, shared as it is. Bug reports are welcome, but answers and fixes are not promised. When songs stop playing, update yt-dlp first (see above).

## Licence
- **Code:** [MIT](LICENSE).
- **Echo name, cat, logos, avatar and banner:** all rights reserved. See [BRANDING.md](BRANDING.md).
- **Icons:** [Dooicons](icons/LICENSE), MIT.
