# MyTV: a personal IPTV web player

A self-hosted IPTV app that runs in any browser (PC, phone, tablet, smart-TV browser) and can be installed as an app.

**Features**
- **Xtream Codes** accounts: Live TV, Movies (VOD) and Series with seasons and episodes
- **M3U playlists**, including one-click presets for free, legal channels from [iptv-org](https://github.com/iptv-org/iptv) (all channels, or by country)
- **TV guide (EPG)**: what's on now in the channel list, plus a full schedule with a progress bar. Xtream accounts use the provider's guide; M3U playlists use any XMLTV URL (`.xml` or `.xml.gz`).
- **Catch-up TV**: on channels your provider archives (marked ⏪), switch the guide to an earlier day and tap any past show to watch it. "Back to live" returns to the live stream. This works with Xtream timeshift and with M3U `catchup` tags (`shift`, `append`, `default` with `catchup-source` templates, `flussonic`, `xc`).
- **Favorites** per profile (channels, movies, series) and **search** and **category filters**
- **Multiple profiles**: save several accounts or playlists and switch between them from the top bar
- Remembers your last channel and the last episode you watched in each series
- Keyboard: `Ctrl+↑/↓` or `PageUp/PageDown` changes channel, `f` toggles full screen, `/` jumps to search

## Run it

### Option A: Node.js (18 or newer)
```bash
npm install
npm start            # → http://localhost:8080
```

### Option B: Docker
```bash
docker build -t mytv .
docker run -d --name mytv -p 8080:8080 --restart unless-stopped mytv
```

Then open `http://localhost:8080`. From your phone or TV on the same Wi-Fi, use `http://<your-pc-ip>:8080`. In Chrome or Edge you can choose **Install app** to get a standalone window.

### Settings (environment variables)
| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `8080` | Port to listen on |
| `HOST` | `0.0.0.0` | Use `127.0.0.1` to allow access from this computer only |
| `APP_PASSWORD` | *(none)* | Requires a login (any username plus this password). Set it before exposing the app beyond your home network. |
| `USER_AGENT` | Chrome UA | User-Agent sent to providers |

## How it works
`server.js` is a small server with no dependencies. It serves the web app and relays requests to your provider. Browsers block a page from reading most IPTV servers directly, because those servers use plain HTTP and don't send CORS headers. The relay rewrites HLS playlists so every segment also goes through it, and it supports seeking in movies.

Video plays with **hls.js** (`.m3u8`) or **mpegts.js** (`.ts`). If a live channel has no HLS stream, playback falls back to MPEG-TS automatically.

Your profiles and favorites are stored in your browser's local storage. Credentials are only sent to your own server and then to your provider.

## Limitations
- Browsers can only decode some codecs. H.264 and AAC work everywhere. HEVC/H.265 and AC3 audio may not play, depending on your browser and device. MKV movies usually play in Chrome and Edge but not in Safari or Firefox.
- Every stream passes through the server, so run the server on your home network, close to your devices.
- Catch-up only works if your provider records the channel. How many days are available depends on the provider (Xtream `tv_archive_duration`, M3U `catchup-days`). Some providers use a different timeshift link format, so tell me if catch-up fails on yours.

Use this app only with services and playlists you are entitled to watch.
