# StreamIMDb Connector — Stremio Add-on

A Stremio add-on that finds movie and series streams and plays them natively inside
Stremio, served through its own HLS/DASH proxy, with subtitles.

## Features

- **Two sources** per title, labelled with quality and audio languages
- **Subtitles** from the source itself, completed with OpenSubtitles (via the public Stremio add-on)
- **English audio and Portuguese subtitles first** (configurable)
- **Fast start** — playlists, key and first segments are fetched ahead when you press play
- **Health checks** of every source down to the manifest, with email/Telegram/webhook alerts

## Requirements

- [Node.js](https://nodejs.org) v20+
- A free [TMDB API key](https://www.themoviedb.org/settings/api)

## Installation

```bash
git clone -b Server https://github.com/F100Pilot/stremio-addon-streamimdb.git
cd stremio-addon-streamimdb
npm install
cp .env.example .env    # fill in TMDB_API_KEY, SERVER_URL and PROXY_SECRET
node server.js
```

Install in Stremio with `http://localhost:7000/manifest.json`, or open
`http://localhost:7000` for the install page. All options are documented in
[`.env.example`](.env.example). To deploy on Vercel use the `main` branch
([DEPLOY.en.md](DEPLOY.en.md)).

## Development

```bash
npm test                          # the real server against a fake CDN
node diag_geral.js <base-url>     # checks sources, video and subtitles of a running server
```

`GET /health` shows the state of the sources; `GET /plays` shows, step by step, what the
latest players requested.

## Troubleshooting

If a stream does not start on Android, try another player:
Stremio → Settings → Player → **VLC**.
