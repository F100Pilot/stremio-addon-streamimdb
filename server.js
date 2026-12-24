'use strict';
require('dotenv').config();

// Regista erros não tratados sem derrubar o processo.
process.on('unhandledRejection', (err) => {
  console.error('[unhandledRejection]', err && err.message ? err.message : err);
});
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err && err.message ? err.message : err);
});

const express = require('express');
const compression = require('compression');
const axios   = require('axios');
const http    = require('http');
const https   = require('https');
const zlib    = require('zlib');
const { getRouter } = require('stremio-addon-sdk');
const addonInterface = require('./addon');
const { getStatus, fetchVideoSource, invalidateCache, cacheKey, getMfCache } = require('./scraper');
const { startHealthChecks, getHealthStatus } = require('./health');
const { sign, verify } = require('./proxy_token');
const { fetchSubtitle } = require('./sub_fetch');
const prefetch = require('./prefetch');
const plays = require('./plays');

const httpAgent  = new http.Agent({  keepAlive: true, maxSockets: 64 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 64 });

const START_TIME = Date.now();
startHealthChecks();

const PORT = process.env.PORT || 7000;
const SERVER_BASE = (
  process.env.RENDER_EXTERNAL_URL ||
  process.env.SERVER_URL ||
  `http://localhost:${PORT}`
).replace(/\/$/, '');

const app = express();

// Gzip só para texto (manifestos .m3u8, legendas .vtt, landing page).
//
// O /seg NUNCA passa por aqui. Serve segmentos de vídeo, que já são
// comprimidos — gzipá-los não encolhe nada, queima CPU a cada segmento,
// atrasa a entrega (o middleware processa antes de enviar) e troca o
// Content-Length por chunked encoding, o que estraga a estimativa de débito
// do player e atrapalha os pedidos Range.
//
// Não bastava confiar no filtro por content-type: a VixSrc disfarça os
// segmentos com extensão .html e serve-os como text/html, que o filtro
// por omissão considera compressível. Daí a exclusão ser pela rota.
app.use(compression({
  filter: (req, res) => !req.path.startsWith('/seg') && compression.filter(req, res),
}));

app.use(plays.middleware);
app.use(getRouter(addonInterface));

// Os últimos arranques, passo a passo: onde é que cada leitor pára.
app.get('/plays', (req, res) => res.json(plays.recentPlays()));

app.get('/', (req, res) => {
  res.setHeader('content-type', 'text/html');
  res.end(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>StreamIMDb Connector</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      background: #0f0f13; color: #e0e0e0;
      min-height: 100vh; display: flex; flex-direction: column;
      align-items: center; justify-content: center; padding: 24px;
    }
    .card {
      background: #1a1a24; border: 1px solid #2a2a3a; border-radius: 16px;
      padding: 40px; max-width: 520px; width: 100%;
      box-shadow: 0 8px 40px rgba(0,0,0,0.4);
    }
    .logo { width: 72px; height: 72px; border-radius: 16px; margin-bottom: 20px; }
    h1 { font-size: 1.6rem; font-weight: 700; color: #fff; margin-bottom: 6px; }
    .version { font-size: 0.8rem; color: #666; margin-bottom: 12px; }
    p { color: #999; font-size: 0.95rem; line-height: 1.5; margin-bottom: 28px; }
    .btn {
      display: flex; align-items: center; justify-content: center; gap: 8px;
      padding: 12px 22px; border-radius: 10px; font-size: 0.95rem; font-weight: 600;
      text-decoration: none; border: none; cursor: pointer;
      width: 100%; margin-bottom: 12px; transition: opacity 0.2s;
    }
    .btn:hover { opacity: 0.85; }
    .btn-install { background: #7b3fe4; color: #fff; }
    .btn-donate  { background: #003087; color: #fff; }
    .divider { border: none; border-top: 1px solid #2a2a3a; margin: 24px 0; }
    .label { font-size: 0.9rem; font-weight: 600; color: #ccc; margin-bottom: 12px; }
    textarea {
      width: 100%; background: #0f0f13; border: 1px solid #2a2a3a;
      border-radius: 10px; color: #e0e0e0; padding: 12px; font-size: 0.9rem;
      resize: vertical; min-height: 90px; font-family: inherit; margin-bottom: 10px;
    }
    textarea:focus { outline: none; border-color: #7b3fe4; }
    .btn-report { background: #2a2a3a; color: #ccc; font-size: 0.9rem; }
    .tip {
      background: #12121a; border: 1px solid #2a2a3a; border-radius: 10px;
      padding: 12px 14px; font-size: 0.82rem; color: #888; line-height: 1.5; margin-top: 4px;
    }
    .tip strong { color: #bbb; }
    .footer { margin-top: 24px; font-size: 0.75rem; color: #444; text-align: center; }
    .footer a { color: #666; text-decoration: none; }
    .update-banner {
      display: none; align-items: center; gap: 10px;
      background: #1a2e1a; border: 1px solid #2d5a2d; border-radius: 10px;
      padding: 12px 16px; margin-bottom: 16px; font-size: 0.88rem; color: #7ec87e;
    }
    .update-banner a { color: #a8e6a8; font-weight: 600; text-decoration: none; }
    .update-banner a:hover { text-decoration: underline; }
    .update-dot { width: 8px; height: 8px; border-radius: 50%; background: #4caf50; flex-shrink: 0; animation: pulse 2s infinite; }
    @keyframes pulse { 0%,100%{opacity:1} 50%{opacity:0.4} }
  </style>
</head>
<body>
  <div class="card">
    <div class="update-banner" id="update-banner">
      <span class="update-dot"></span>
      <span>New version available: <a id="update-link" href="#" target="_blank"></a> &mdash; <a href="#">reinstall to update</a></span>
    </div>
    <img class="logo" src="https://raw.githubusercontent.com/F100Pilot/stremio-addon-streamimdb/main/icon.png" alt="icon">
    <h1>StreamIMDb Connector</h1>
    <div class="version">v1.5.0 &nbsp;·&nbsp; Movies &amp; Series</div>
    <p>Stream movies and series natively inside Stremio — no browser required.</p>
    <a class="btn btn-install" id="install-btn" href="#">&#9654; Install in Stremio</a>
    <a class="btn btn-donate" href="https://paypal.me/F100Pilot" target="_blank">&#9829; Donate via PayPal</a>
    <hr class="divider">
    <div class="label">Android tip</div>
    <div class="tip">If streams don't play on Android, go to <strong>Stremio → Settings → Player</strong> and switch to <strong>VLC</strong>. ExoPlayer (default) may fail with HLS proxy streams.</div>
    <hr class="divider">
    <div class="label">Report an issue</div>
    <textarea id="msg" placeholder="Describe the issue (e.g. movie title, what happened)..."></textarea>
    <a id="report-btn" class="btn btn-report" href="#">&#9993; Send Report</a>
  </div>
  <div class="footer">
    <a href="/manifest.json">manifest.json</a> &nbsp;·&nbsp;
    <a href="https://github.com/F100Pilot/stremio-addon-streamimdb" target="_blank">GitHub</a>
  </div>
  <script>
    document.getElementById('install-btn').href = 'stremio://' + window.location.host + '/manifest.json';
    fetch('/version-check').then(function(r){ return r.json(); }).then(function(d) {
      if (d.outdated && d.latest) {
        var banner = document.getElementById('update-banner');
        var link   = document.getElementById('update-link');
        link.textContent = 'v' + d.latest;
        link.href = d.url || 'https://github.com/F100Pilot/stremio-addon-streamimdb/releases';
        banner.querySelector('a:last-child').href = 'stremio://' + window.location.host + '/manifest.json';
        banner.style.display = 'flex';
      }
    }).catch(function(){});
    document.getElementById('report-btn').addEventListener('click', function(e) {
      e.preventDefault();
      const msg = document.getElementById('msg').value.trim();
      if (!msg) { alert('Please describe the issue first.'); return; }
      window.location.href = 'mailto:pflm.bet@gmail.com?subject=' + encodeURIComponent('StreamIMDb Report') + '&body=' + encodeURIComponent(msg);
    });
  </script>
</body>
</html>`);
});

// ── Version check ───────────────────────────────────────────────────────────
const CURRENT_VERSION = '1.5.0';
const GH_RELEASES_URL = 'https://api.github.com/repos/F100Pilot/stremio-addon-streamimdb/releases/latest';
let _versionCache = null;
let _versionCacheTs = 0;
const VERSION_CACHE_TTL = 60 * 60 * 1000; // 1h

app.get('/version-check', async (req, res) => {
  res.set('Access-Control-Allow-Origin', '*');
  try {
    const now = Date.now();
    if (!_versionCache || now - _versionCacheTs > VERSION_CACHE_TTL) {
      const ghRes = await axios.get(GH_RELEASES_URL, {
        headers: { 'User-Agent': 'stremio-addon-streamimdb', Accept: 'application/vnd.github+json' },
        timeout: 5000,
      });
      _versionCache = {
        latest: (ghRes.data.tag_name || '').replace(/^v/, ''),
        url: ghRes.data.html_url || 'https://github.com/F100Pilot/stremio-addon-streamimdb/releases',
      };
      _versionCacheTs = now;
    }
    const isOutdated = _versionCache.latest && _versionCache.latest !== CURRENT_VERSION;
    res.json({ current: CURRENT_VERSION, latest: _versionCache.latest, outdated: isOutdated, url: _versionCache.url });
  } catch {
    res.json({ current: CURRENT_VERSION, latest: null, outdated: false, url: null });
  }
});
// ─────────────────────────────────────────────────────────────────────────────

app.get('/health', (req, res) => {
  const mem = process.memoryUsage();
  res.json({
    status: 'ok',
    version: '1.5.0',
    uptimeSeconds: Math.floor((Date.now() - START_TIME) / 1000),
    scraper: getStatus(),
    health: getHealthStatus(),
    prefetch: prefetch.prefetchStats(),
    memory: {
      heapUsedMB: (mem.heapUsed / 1024 / 1024).toFixed(1),
      heapTotalMB: (mem.heapTotal / 1024 / 1024).toFixed(1),
      rssMB: (mem.rss / 1024 / 1024).toFixed(1),
    },
  });
});

// ── HLS proxy ────────────────────────────────────────────────────────────────
// Stremio fetches HLS manifests and segments through these routes so that
// the CDN always receives the required Referer/Origin headers.

const PROXY_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

function decodeProxy(token) {
  return verify(token);
}

function parseRefererMeta(referer) {
  if (!referer) return null;
  const tv = referer.match(/\/embed\/tv\/(tt\d+)\/(\d+)\/(\d+)/);
  if (tv) return { imdbId: tv[1], type: 'series', season: tv[2], episode: tv[3] };
  const mv = referer.match(/\/embed\/movie\/(tt\d+)/);
  if (mv) return { imdbId: mv[1], type: 'movie', season: null, episode: null };
  return null;
}

function originFromReferer(referer) {
  try { return new URL(referer).origin; } catch { return 'https://brightpathsignals.com'; }
}

// Constrói o URL do proxy para uma URI. `asPlaylist` decide a rota:
// - true  → /hls (sub-playlist m3u8: variante de vídeo, faixa de áudio/legenda)
// - false → /seg (segmento de média: .ts, init segment, etc.)
// NÃO usamos a extensão para decidir: o VixSrc serve playlists em formato de
// query (…?type=video&rendition=480p) sem ".m3u8", por isso o contexto da
// playlist (que tag precede a URI) é a única forma fiável de distinguir.
function proxifyUri(rawUri, manifestUrl, base, ref, asPlaylist) {
  let abs; try { abs = new URL(rawUri, manifestUrl).href; } catch { abs = rawUri; }
  const tok = sign({ u: abs, r: ref, b: base });
  // Segmentos de legenda (faixas SUBTITLES do HLS): vão por /sub, que os serve
  // como text/vtt. Pelo /seg saíam com nome .ts e octet-stream, e há leitores
  // que seleccionam a faixa mas não mostram nada.
  if (!asPlaylist && /\.(vtt|webvtt|srt)(\?|$)/i.test(abs)) return `${SERVER_BASE}/sub/${tok}.vtt`;
  return asPlaylist
    ? `${SERVER_BASE}/hls/${tok}.m3u8`
    : `${SERVER_BASE}/seg/${tok}.ts`;
}

// Decide se uma faixa de áudio #EXT-X-MEDIA é inglesa (por LANGUAGE ou NAME).
function audioIsEnglish(line) {
  const lang = (line.match(/LANGUAGE="([^"]+)"/i) || [])[1] || '';
  const name = (line.match(/NAME="([^"]+)"/i) || [])[1] || '';
  return /^en/i.test(lang) || /english|ingl[eê]s/i.test(name);
}
// Prioridade de uma faixa #EXT-X-MEDIA:TYPE=SUBTITLES — quanto menor, mais cedo
// fica listada (PT primeiro, depois EN, depois as restantes pela ordem original).
function subtitlePriority(line) {
  const lang = (line.match(/LANGUAGE="([^"]+)"/i) || [])[1] || '';
  const name = (line.match(/NAME="([^"]+)"/i) || [])[1] || '';
  if (/^por/i.test(lang) || /portugu[eê]s/i.test(name)) return 0;
  if (/^en/i.test(lang) || /english|ingl[eê]s/i.test(name)) return 1;
  return 2;
}
// Define (ou substitui) um atributo sem aspas (DEFAULT=YES/NO) numa linha m3u8.
function setFlag(line, key, value) {
  const re = new RegExp(`${key}=(?:"[^"]*"|[^,]*)`, 'i');
  return re.test(line) ? line.replace(re, `${key}=${value}`) : `${line},${key}=${value}`;
}

// Tecto de resolução. Por stream: o token pode trazer `m` (altura máxima) — é
// assim que a entrada "720p" de uma fonte 1080p é servida (mesma fonte, o
// manifesto só deixa as variantes ≤ m). Global: MAX_STREAM_HEIGHT; por omissão 0 = sem tecto, por
// preferência do utilizador pela definição maior). As CDNs
// actuais entregam o 1080p mais devagar do que o tempo real (medido: segmentos
// de 5s a demorar 6-17s no proxy do Vidlink), e o leitor fica 30s+ a juntar
// reserva antes de arrancar. Só se cortam variantes ACIMA do tecto, e só se
// sobrar pelo menos uma — nunca se deixa um título sem vídeo.
const MAX_HEIGHT = parseInt(process.env.MAX_STREAM_HEIGHT ?? '0', 10) || 0;

function capHlsVariants(body, max = MAX_HEIGHT) {
  if (!max || !body.includes('#EXT-X-STREAM-INF')) return body;
  const lines = body.split('\n');
  const height = l => parseInt((l.match(/RESOLUTION=\d+x(\d+)/i) || [])[1], 10) || 0;
  const infs = lines.filter(l => l.trim().startsWith('#EXT-X-STREAM-INF'));
  if (!infs.some(l => height(l) && height(l) <= max)) return body;
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (t.startsWith('#EXT-X-STREAM-INF') && height(t) > max) {
      // salta a tag e a URI da variante (próxima linha não vazia e não-tag)
      let j = i + 1;
      while (j < lines.length && !lines[j].trim()) j++;
      if (j < lines.length && !lines[j].trim().startsWith('#')) i = j;
      continue;
    }
    out.push(lines[i]);
  }
  return out.join('\n');
}

function capDashRepresentations(xml, max = MAX_HEIGHT) {
  if (!max) return xml;
  const re = /<Representation\b[^>]*\bheight="(\d+)"[^>]*?(?:\/>|>[\s\S]*?<\/Representation>)/g;
  const heights = [...xml.matchAll(re)].map(m => +m[1]);
  if (!heights.some(h => h <= max)) return xml;
  return xml.replace(re, (m, h) => (+h > max ? '' : m));
}

// Reescreve um manifesto HLS inteiro, encaminhando cada URI pelo nosso proxy.
// É sensível ao contexto: numa master playlist as URIs são sub-playlists (→/hls),
// numa media playlist são segmentos (→/seg). A tag anterior desambigua.
function rewriteManifest(body, manifestUrl, base, ref, max) {
  body = capHlsVariants(body, max || MAX_HEIGHT);
  const lines = body.split('\n');
  let prevTag = '';

  // Pré-passagem: que GROUP-IDs de áudio têm faixa inglesa? Só nesses é que
  // forçamos o inglês como DEFAULT — grupos sem inglês mantêm o seu default
  // original (não queremos deixar um grupo sem default nenhum).
  const groupsWithEn = new Set();
  for (const l of lines) {
    if (/#EXT-X-MEDIA/i.test(l) && /TYPE=AUDIO/i.test(l) && audioIsEnglish(l)) {
      groupsWithEn.add((l.match(/GROUP-ID="([^"]+)"/i) || [])[1] || '');
    }
  }
  const enDefaultDone = new Set(); // GROUP-IDs onde já marcámos o inglês default

  const mapped = lines.map(line => {
    const t = line.trim();
    if (!t) return line;

    // Tags #EXT-X-MEDIA (áudio/legendas) → sub-playlists → /hls
    if (t.startsWith('#EXT-X-MEDIA') && /URI="([^"]+)"/.test(t)) {
      prevTag = t;
      let out = t.replace(/URI="([^"]+)"/, (_, uri) => `URI="${proxifyUri(uri, manifestUrl, base, ref, true)}"`);
      // Forçar inglês como áudio por defeito (preferência do utilizador no Android).
      if (/TYPE=AUDIO/i.test(t)) {
        const group = (t.match(/GROUP-ID="([^"]+)"/i) || [])[1] || '';
        if (groupsWithEn.has(group)) {
          if (audioIsEnglish(t) && !enDefaultDone.has(group)) {
            out = setFlag(setFlag(out, 'DEFAULT', 'YES'), 'AUTOSELECT', 'YES');
            enDefaultDone.add(group);
          } else {
            out = setFlag(out, 'DEFAULT', 'NO');
          }
        }
      }
      return out;
    }
    // #EXT-X-MAP:URI="..." → init segment → /seg (bytes, não playlist)
    if (t.startsWith('#EXT-X-MAP') && /URI="([^"]+)"/.test(t)) {
      prevTag = t;
      return t.replace(/URI="([^"]+)"/, (_, uri) => `URI="${proxifyUri(uri, manifestUrl, base, ref, false)}"`);
    }
    // #EXT-X-KEY / #EXT-X-SESSION-KEY → chave de desencriptação AES (bytes).
    // Sem isto, o URI relativo (ex.: "/storage/enc.key") resolveria contra o
    // NOSSO domínio → 404 → o player fica preso a carregar (não desencripta).
    if ((t.startsWith('#EXT-X-KEY') || t.startsWith('#EXT-X-SESSION-KEY')) && /URI="([^"]+)"/.test(t)) {
      prevTag = t;
      return t.replace(/URI="([^"]+)"/, (_, uri) => `URI="${proxifyUri(uri, manifestUrl, base, ref, false)}"`);
    }
    if (t.startsWith('#')) { prevTag = t; return line; }

    // Linha de URI: variante de vídeo (precedida de #EXT-X-STREAM-INF) → /hls;
    // caso contrário é um segmento de média (após #EXTINF, etc.) → /seg.
    const isVariant = prevTag.startsWith('#EXT-X-STREAM-INF') || prevTag.startsWith('#EXT-X-I-FRAME');
    prevTag = '';
    return proxifyUri(t, manifestUrl, base, ref, isVariant);
  });

  // Reordenar as faixas de áudio: inglês primeiro. Alguns players (Stremio
  // Android/ExoPlayer) ignoram o DEFAULT=YES e escolhem a primeira faixa
  // listada. Mantém-se a ordem relativa das restantes (sort estável no V8).
  const audioIdx = [];
  for (let i = 0; i < mapped.length; i++) {
    if (/^#EXT-X-MEDIA:.*TYPE=AUDIO/i.test(mapped[i].trim())) audioIdx.push(i);
  }
  if (audioIdx.length > 1) {
    const audioLines = audioIdx.map(i => mapped[i]);
    audioLines.sort((a, b) =>
      audioIsEnglish(a) === audioIsEnglish(b) ? 0 : (audioIsEnglish(a) ? -1 : 1));
    audioIdx.forEach((idx, k) => { mapped[idx] = audioLines[k]; });
  }

  // Reordenar as faixas de legendas embutidas: PT primeiro, depois EN, depois
  // as restantes — mesmo raciocínio do áudio (o Stremio Android escolhe/baralha
  // pela ordem de listagem e ignora a selecção manual do utilizador).
  const subIdx = [];
  for (let i = 0; i < mapped.length; i++) {
    if (/^#EXT-X-MEDIA:.*TYPE=SUBTITLES/i.test(mapped[i].trim())) subIdx.push(i);
  }
  if (subIdx.length > 1) {
    const subLines = subIdx.map(i => mapped[i]);
    subLines.sort((a, b) => subtitlePriority(a) - subtitlePriority(b));
    subIdx.forEach((idx, k) => { mapped[idx] = subLines[k]; });
  }

  return mapped.join('\n');
}

function fetchManifest(url, referer) {
  return axios.get(url, {
    headers: {
      'User-Agent': PROXY_UA,
      ...(referer ? { Referer: referer, Origin: originFromReferer(referer) } : {}),
    },
    timeout: 10000, responseType: 'text', maxRedirects: 5,
    validateStatus: s => s < 500,
    httpAgent, httpsAgent,
  });
}

// ── Segment retry: fresh base URL cache ──────────────────────────────────────
const FRESH_BASE_TTL = 60 * 1000; // 60s
const freshBases = new Map();

async function refreshBase(imdbId, type, season, episode, referer) {
  const key = cacheKey(imdbId, type, season, episode);

  // Cleanup stale entries if cache grows too large
  if (freshBases.size > 50) {
    const now = Date.now();
    for (const [k, v] of freshBases) {
      if (now - v.timestamp > FRESH_BASE_TTL) freshBases.delete(k);
    }
  }

  // Check fresh base cache
  const cached = freshBases.get(key);
  if (cached && Date.now() - cached.timestamp < FRESH_BASE_TTL) {
    console.log(`[proxy/seg] freshBase cache hit: ${key}`);
    return cached.base;
  }

  // Invalidate scraper cache and get fresh stream URL
  invalidateCache(imdbId, type, season, episode);
  const fresh = await fetchVideoSource(imdbId, type, season, episode);
  const streamUrl = fresh?.streams?.[0]?.url;
  if (!streamUrl) return null;

  // Fetch the manifest to determine the base
  let manifestUrl = streamUrl;
  let manifestRes;
  try {
    manifestRes = await fetchManifest(manifestUrl, referer);
  } catch { return null; }

  if (manifestRes.status !== 200) return null;

  const body = typeof manifestRes.data === 'string' ? manifestRes.data : '';

  // If it's a master playlist, fetch the best variant sub-playlist
  if (body.includes('#EXT-X-STREAM-INF:')) {
    const lines = body.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;
      const urlLine = lines[i + 1]?.trim();
      if (!urlLine || urlLine.startsWith('#')) continue;
      let variantUrl; try { variantUrl = new URL(urlLine, manifestUrl).href; } catch { variantUrl = urlLine; }
      try {
        const variantRes = await fetchManifest(variantUrl, referer);
        if (variantRes.status === 200) {
          const newBase = variantUrl.substring(0, variantUrl.lastIndexOf('/') + 1);
          freshBases.set(key, { base: newBase, timestamp: Date.now() });
          console.log(`[proxy/seg] freshBase refreshed (variant): ${key}`);
          return newBase;
        }
      } catch { /* try next variant */ }
    }
    return null;
  }

  // Media playlist — base is the directory of the manifest URL
  const newBase = manifestUrl.substring(0, manifestUrl.lastIndexOf('/') + 1);
  freshBases.set(key, { base: newBase, timestamp: Date.now() });
  console.log(`[proxy/seg] freshBase refreshed (media): ${key}`);
  return newBase;
}
// ─────────────────────────────────────────────────────────────────────────────

// Proxy an HLS manifest (.m3u8): fetches with Referer, rewrites URIs back through us.
// On upstream failure (5xx/timeout) tries one cache-invalidating refresh via the scraper.
app.all('/hls/:encoded.m3u8', async (req, res) => {
  if (req.method === 'HEAD' || req.method === 'OPTIONS') {
    res.set('Content-Type', 'application/x-mpegURL');
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    res.set('Access-Control-Allow-Headers', 'Range, Content-Type');
    return res.status(200).end();
  }
  const data = decodeProxy(req.params.encoded);
  if (!data?.u) { console.log('[proxy/hls] token inválido'); return res.status(400).send('Bad request'); }
  console.log(`[proxy/hls] ⇢ ${req.method} ${data.u.substring(0, 80)}`);

  let manifestUrl = data.u;
  let upstream = null;

  const cachedBody = getMfCache(manifestUrl);
  if (cachedBody) {
    console.log('[proxy/hls] manifest servido do mfCache');
    const base = manifestUrl.substring(0, manifestUrl.lastIndexOf('/') + 1);
    const ref  = data.r || '';
    const body = rewriteManifest(cachedBody, manifestUrl, base, ref, data.m);
    res.set('Content-Type', 'application/x-mpegURL');
    res.set('Cache-Control', 'no-cache');
    res.set('Access-Control-Allow-Origin', '*');
    return res.send(body);
  }

  try {
    upstream = await prefetch.takeManifest(manifestUrl) || await fetchManifest(manifestUrl, data.r);
  } catch (err) {
    console.error('[proxy/hls] upstream falhou:', err.message);
    const meta = parseRefererMeta(data.r);
    if (meta) {
      invalidateCache(meta.imdbId, meta.type, meta.season, meta.episode);
      try {
        const fresh = await fetchVideoSource(meta.imdbId, meta.type, meta.season, meta.episode);
        const url = fresh?.streams?.[0]?.url;
        if (url && url !== manifestUrl) {
          console.log('[proxy/hls] refresh ok — novo URL adquirido');
          manifestUrl = url;
          upstream = await fetchManifest(manifestUrl, data.r).catch(e => {
            console.error('[proxy/hls] refresh upstream falhou:', e.message);
            return null;
          });
        }
      } catch (e) {
        console.error('[proxy/hls] refresh erro:', e.message);
      }
    }
    if (!upstream) return res.status(502).send('Proxy error');
  }

  if (upstream.status !== 200) {
    console.log(`[proxy/hls] ✗ CDN ${upstream.status} para ${manifestUrl.substring(0, 70)}`);
    return res.status(upstream.status).send('CDN error');
  }

  // URL efectivo após redirects: URIs relativas (ex.: a chave AES "/storage/enc.key")
  // têm de resolver contra a CDN final, não contra o URL vixsrc.to original.
  const effectiveUrl = upstream.finalUrl || finalUrlOf(upstream, manifestUrl);
  const base = effectiveUrl.substring(0, effectiveUrl.lastIndexOf('/') + 1);
  const ref  = data.r || '';
  const body = rewriteManifest(upstream.data, effectiveUrl, base, ref, data.m);
  console.log(`[proxy/hls] ✓ ${body.length} bytes${upstream.finalUrl ? ' (pré-carregado)' : ''}`);

  res.set('Content-Type', 'application/x-mpegURL');
  res.set('Cache-Control', 'no-cache');
  res.set('Access-Control-Allow-Origin', '*');
  res.send(body);
  prefetch.onManifestServed(String(upstream.data), effectiveUrl, ref, data.m, prefetchIO);
});

function finalUrlOf(r, url) {
  return r.request?.res?.responseUrl || r.request?.responseURL || url;
}
// Como o prefetch.js vai à CDN: os mesmos cabeçalhos das rotas /hls e /seg.
const prefetchIO = {
  manifest: async (url, ref) => {
    const r = await fetchManifest(url, ref);
    return { status: r.status, data: r.data, finalUrl: finalUrlOf(r, url) };
  },
  media: async (url, ref, maxBytes) => {
    const r = await axios.get(url, {
      headers: {
        'User-Agent': PROXY_UA, 'Accept-Encoding': 'identity',
        ...(ref ? { Referer: ref, Origin: originFromReferer(ref) } : {}),
      },
      timeout: 20000, responseType: 'arraybuffer', maxRedirects: 5, maxContentLength: maxBytes,
      httpAgent, httpsAgent,
    });
    return { data: Buffer.from(r.data), type: r.headers['content-type'] };
  },
};

// Proxy an HLS segment (.ts / .aac / etc.): streams bytes from CDN with Referer.
// On upstream failure (5xx/timeout/403), tries one refresh via scraper to get a
// fresh CDN base URL and retries the segment with the new token.
// A mesma rotina serve /seg (segmentos HLS) e /file (ficheiros .mp4 inteiros do
// Vidlink): ambas reencaminham bytes com Referer e respeitam Range.
async function proxyMedia(req, res, label, defaultType, preset) {
  if (req.method === 'OPTIONS' || (req.method === 'HEAD' && label === 'seg')) {
    res.set('Content-Type', defaultType);
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    res.set('Access-Control-Allow-Headers', 'Range, Content-Type');
    res.set('Accept-Ranges', 'bytes');
    return res.status(200).end();
  }
  const data = preset || decodeProxy(req.params.encoded);
  if (!data?.u) { console.log(`[proxy/${label}] token inválido`); return res.status(400).send('Bad request'); }
  console.log(`[proxy/${label}] ⇢ ${req.method} ${data.u.substring(0, 80)}`);

  if (label === 'seg' && req.method === 'GET' && !req.headers.range) {
    const pronto = await prefetch.takeMedia(data.u);
    if (pronto) {
      res.set('Content-Type', pronto.type || defaultType);
      res.set('Content-Length', String(pronto.data.length));
      res.set('Accept-Ranges', 'bytes');
      res.set('Access-Control-Allow-Origin', '*');
      return res.end(pronto.data);
    }
  }

  const MAX_SEG_RETRIES = parseInt(process.env.MAX_SEG_RETRIES) || 1;
  let segmentUrl = data.u;
  const referer  = data.r || '';
  const oldBase  = data.b || '';

  for (let attempt = 0; attempt <= MAX_SEG_RETRIES; attempt++) {
    try {
      // Num ficheiro inteiro o player faz HEAD para saber o tamanho antes de
      // pedir Ranges: passa-se o HEAD à CDN em vez de responder às cegas.
      const upstream = await axios.request({
        method: req.method === 'HEAD' ? 'HEAD' : 'GET',
        url: segmentUrl,
        headers: {
          'User-Agent': PROXY_UA,
          ...(referer ? { Referer: referer, Origin: originFromReferer(referer) } : {}),
          ...(req.headers.range ? { Range: req.headers.range } : {}),
          'Accept-Encoding': 'identity',   // vídeo não comprime; e evita o Content-Length errado abaixo
        },
        timeout: 30000, responseType: 'stream', maxRedirects: 5, decompress: false,
        httpAgent, httpsAgent,
      });
      res.status(upstream.status);
      ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified', 'cache-control'].forEach(h => {
        if (upstream.headers[h]) res.set(h, upstream.headers[h]);
      });
      // Se a CDN comprimir mesmo assim, descomprime-se aqui e tira-se o
      // Content-Length (é o do corpo COMPRIMIDO): com ele o player esperava
      // bytes que nunca chegam e ficava a carregar para sempre.
      let body = upstream.data;
      const enc = String(upstream.headers['content-encoding'] || '').toLowerCase();
      const unzip = enc.includes('br') ? zlib.createBrotliDecompress()
                  : /gzip|deflate/.test(enc) ? zlib.createUnzip() : null;
      if (unzip) { res.removeHeader('content-length'); body = upstream.data.pipe(unzip); }
      if (!upstream.headers['accept-ranges']) res.set('Accept-Ranges', 'bytes');
      res.set('Access-Control-Allow-Origin', '*');
      if (req.method === 'HEAD') { upstream.data.destroy(); return res.end(); }

      let closed = false;
      // Só a RESPOSTA diz se o cliente desligou: no Node >=16 o 'close' do req
      // dispara assim que o pedido acaba de ser lido — destruía o download antes
      // do 1.º byte e o player ficava pendurado.
      res.on('close', () => { if (!res.writableFinished) { closed = true; upstream.data.destroy(); } });
      const onErr = (e) => {
        if (closed) return;
        console.error('[proxy/seg] upstream stream error:', e.message);
        if (!res.headersSent) res.status(502).end();
        else res.end();
      };
      upstream.data.on('error', onErr);
      if (body !== upstream.data) body.on('error', onErr);
      body.pipe(res);
      return; // success
    } catch (err) {
      const status = err.response?.status;
      const retryable = !status || status === 403 || status >= 502;
      console.error(`[proxy/${label}] attempt ${attempt + 1}/${MAX_SEG_RETRIES + 1} failed (${status || 'network'}): ${err.message}`);

      if (attempt < MAX_SEG_RETRIES && retryable && oldBase && segmentUrl.startsWith(oldBase)) {
        const meta = parseRefererMeta(referer);
        if (meta) {
          try {
            const newBase = await refreshBase(meta.imdbId, meta.type, meta.season, meta.episode, referer);
            if (newBase && newBase !== oldBase) {
              const relativePath = segmentUrl.slice(oldBase.length);
              segmentUrl = newBase + relativePath;
              console.log(`[proxy/seg] retry ${attempt + 1} with refreshed base`);
              continue;
            }
          } catch (e) {
            console.error('[proxy/seg] refreshBase failed:', e.message);
          }
        }
      }

      if (!res.headersSent) res.status(502).send('Proxy error');
      return;
    }
  }
}
app.all('/seg/:encoded.ts',   (req, res) => proxyMedia(req, res, 'seg',  'video/MP2T'));
app.all('/file/:encoded.mp4', (req, res) => proxyMedia(req, res, 'file', 'video/mp4'));

// ── DASH (Vidlink) ───────────────────────────────────────────────────────────
// O manifesto vem do proxy do Vidlink e só é servido com Referer/Origin dele;
// os segmentos são templates ($RepresentationID$, $Number$) com caminho
// absoluto ("/sacdn/...?host=...&sc=..."), por isso não dá para assinar cada
// URL como no HLS. Em vez disso, cada caminho absoluto passa a apontar para
// /dseg/{token}/..., onde o token assinado fixa a ORIGEM (o proxy do Vidlink) e
// o Referer; o /dseg só aceita caminhos /sacdn/ dessa origem — não serve de
// proxy aberto.
function rewriteMpd(xml, mpdUrl, ref, max) {
  const origin = new URL(mpdUrl).origin;
  const tok = sign({ o: origin, r: ref });
  const pre = `${SERVER_BASE}/dseg/${tok}`;
  const fix = v => {
    if (v.startsWith('/')) return pre + v;
    if (v.startsWith(origin + '/')) return pre + v.slice(origin.length);
    return v;   // relativo: resolve-se contra o URL do manifesto, que já é nosso
  };
  // A faixa de áudio do Vidlink vem com lang="und" e o leitor do Stremio no
  // Android não a activa (o Nuvio activa). Marca-se como a língua pedida.
  const lang = process.env.DASH_AUDIO_LANG || 'en';
  xml = capDashRepresentations(xml, max || MAX_HEIGHT);
  return xml
    .replace(/(<AdaptationSet\b[^>]*contentType="audio"[^>]*\blang=")(und|)(")/g, `$1${lang}$3`)
    .replace(/<AdaptationSet\b(?![^>]*\blang=)([^>]*contentType="audio"[^>]*)>/g, `<AdaptationSet lang="${lang}"$1>`)
    .replace(/\b(initialization|media|sourceURL)="([^"]+)"/g, (_, a, v) => `${a}="${fix(v)}"`)
    .replace(/<BaseURL>([^<]+)<\/BaseURL>/g, (_, v) => `<BaseURL>${fix(v.trim())}</BaseURL>`);
}

app.get('/dash/:encoded.mpd', async (req, res) => {
  const data = decodeProxy(req.params.encoded);
  if (!data?.u) { console.log('[proxy/dash] token inválido'); return res.status(400).send('Bad request'); }
  console.log(`[proxy/dash] ⇢ GET ${data.u.substring(0, 80)}`);
  try {
    const up = await axios.get(data.u, {
      headers: { 'User-Agent': PROXY_UA, ...(data.r ? { Referer: data.r, Origin: originFromReferer(data.r) } : {}) },
      timeout: 20000, responseType: 'text', transformResponse: x => x, httpAgent, httpsAgent,
    });
    const body = rewriteMpd(String(up.data), data.u, data.r || '', data.m);
    console.log(`[proxy/dash] ✓ ${body.length} bytes`);
    res.set('Content-Type', 'application/dash+xml');
    res.set('Cache-Control', 'no-cache');
    res.set('Access-Control-Allow-Origin', '*');
    res.send(body);
  } catch (e) {
    console.error(`[proxy/dash] falhou (${e.response?.status || 'network'}): ${e.message}`);
    if (!res.headersSent) res.status(502).send('Proxy error');
  }
});

app.all(/^\/dseg\/([^/]+)(\/sacdn\/.+)$/, (req, res) => {
  const t = verify(req.params[0]);
  if (!t?.o) { console.log('[proxy/dseg] token inválido'); return res.status(400).send('Bad request'); }
  const q = req.originalUrl.indexOf('?');
  const target = t.o + req.params[1] + (q >= 0 ? req.originalUrl.slice(q) : '');
  const type = /\.m4s(\?|$)/.test(req.params[1]) ? 'video/iso.segment' : 'video/mp4';
  return proxyMedia(req, res, 'dseg', type, { u: target, r: t.r });
});

// Descodifica os bytes de uma legenda para texto.
//
// As legendas do OpenSubtitles (sobretudo PT/PT-BR) vêm quase sempre em
// Latin-1/CP1252, não em UTF-8. Ler tudo como UTF-8 dá caracteres de
// substituição (�) em cada acento — "ajudá-la" vira "ajud?-la" — e o
// player pode rejeitar a faixa inteira.
//
// Heurística: tenta UTF-8; se aparecer o caractere de substituição, os bytes
// não eram UTF-8 válido e relê-se como Latin-1 (que nunca falha, por ser
// byte-a-byte). A seguir corrigem-se os caracteres do intervalo 0x80-0x9F,
// onde CP1252 (aspas curvas, travessões) difere de Latin-1.
const CP1252_EXTRA = {
  0x80: '€', 0x82: '‚', 0x83: 'ƒ', 0x84: '„', 0x85: '…', 0x86: '†', 0x87: '‡',
  0x88: 'ˆ', 0x89: '‰', 0x8a: 'Š', 0x8b: '‹', 0x8c: 'Œ', 0x8e: 'Ž', 0x91: '‘',
  0x92: '’', 0x93: '“', 0x94: '”', 0x95: '•', 0x96: '–', 0x97: '—', 0x98: '˜',
  0x99: '™', 0x9a: 'š', 0x9b: '›', 0x9c: 'œ', 0x9e: 'ž', 0x9f: 'Ÿ',
};
function decodeSubtitle(buf) {
  const utf8 = buf.toString('utf8');
  if (!utf8.includes('�')) return utf8;

  let out = buf.toString('latin1');
  out = out.replace(/[\u0080-\u009F]/g, c => CP1252_EXTRA[c.charCodeAt(0)] || c);
  console.log('[proxy/sub] não era UTF-8 — descodificado como CP1252/Latin-1');
  return out;
}

// Converte SRT → WebVTT (Stremio aceita ambos, mas servimos sempre VTT).
function srtToVtt(srt) {
  const body = srt
    .replace(/\r+/g, '')
    .replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2'); // vírgula → ponto nos timestamps
  return 'WEBVTT\n\n' + body.trim() + '\n';
}

// Normaliza os timestamps das cues para a forma completa HH:MM:SS.mmm.
// Algumas fontes (VixSrc) servem VTT com timestamps curtos MM:SS.mmm
// (ex.: "00:01.168 --> 00:03.712"). Parsers estritos — incluindo o do Stremio —
// rejeitam a faixa inteira sem a componente das horas → "erro ao carregar
// legendas". Só toca em linhas de cue (que contêm "-->").
function normalizeVttTimestamps(vtt) {
  return vtt.split('\n').map(line => {
    if (!line.includes('-->')) return line;
    return line.replace(/(\d{1,2}:\d{2}(?::\d{2})?[.,]\d{1,3})/g, ts => {
      let t = ts.replace(',', '.');
      if (((t.match(/:/g) || []).length) === 1) t = '00:' + t; // MM:SS.mmm → 00:MM:SS.mmm
      return t;
    });
  }).join('\n');
}

// Proxy de legendas (.vtt/.srt): busca com Referer, converte SRT→VTT, devolve VTT.
app.all('/sub/:encoded.vtt', async (req, res) => {
  if (req.method === 'HEAD' || req.method === 'OPTIONS') {
    res.set('Content-Type', 'text/vtt; charset=utf-8');
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    res.set('Access-Control-Allow-Headers', 'Range, Content-Type');
    return res.status(200).end();
  }
  const data = decodeProxy(req.params.encoded);
  if (!data?.u) return res.status(400).send('Bad request');
  const referer = data.r || '';

  // O OpenSubtitles serve as legendas comprimidas (.gz). Nesse caso é preciso
  // pedir bytes crus e descomprimir — em modo 'text' o axios devolveria lixo
  // binário. Por isso a escolha do responseType depende do URL.
  // As outras também vão em bytes: em modo 'text' uma legenda Latin-1 (há-as no
  // Vidlink) já chegava com os acentos perdidos, sem o decodeSubtitle poder agir.
  const isGz = true;

  try {
    const upstream = await fetchSubtitle(data.u, {
      browserUA: PROXY_UA, binary: isGz, agents: { httpAgent, httpsAgent },
      headers: referer ? { Referer: referer, Origin: originFromReferer(referer) } : {},
    });
    if (upstream.status !== 200) {
      return res.status(upstream.status).type('text/plain').send(`Subtitle error: ${upstream.why}`);
    }

    let txt;
    if (isGz) {
      const buf = Buffer.from(upstream.data);
      // Assinatura gzip (1f 8b): há servidores que já entregam descomprimido,
      // e aí o gunzip rebentaria.
      const gz = buf.length > 2 && buf[0] === 0x1f && buf[1] === 0x8b;
      txt = decodeSubtitle(gz ? zlib.gunzipSync(buf) : buf);
      console.log(`[proxy/sub] ${gz ? 'gunzip' : 'sem compressão'} → ${txt.length}b`);
    } else {
      txt = typeof upstream.data === 'string' ? upstream.data : '';
    }
    let srcUrl = data.u;

    // As faixas SUBTITLES do HLS (ex.: VixSrc) são playlists m3u8 que apontam
    // para o(s) segmento(s) .vtt. Se vier um m3u8, resolve até ao .vtt real.
    if (txt.trimStart().startsWith('#EXTM3U')) {
      const seg = txt.split('\n').map(l => l.trim())
        .find(l => l && !l.startsWith('#') && /\.(vtt|srt)(\?|$)/i.test(l))
        || txt.split('\n').map(l => l.trim()).find(l => l && !l.startsWith('#'));
      if (!seg) { console.log('[proxy/sub] m3u8 de legenda sem segmento'); return res.status(502).send('No subtitle segment'); }
      let segUrl; try { segUrl = new URL(seg, srcUrl).href; } catch { segUrl = seg; }
      console.log(`[proxy/sub] m3u8 → segmento: ${segUrl.substring(0, 80)}`);
      const segRes = await axios.get(segUrl, {
        headers: { 'User-Agent': PROXY_UA, ...(referer ? { Referer: referer, Origin: originFromReferer(referer) } : {}) },
        timeout: 15000, responseType: 'text', maxRedirects: 5, httpAgent, httpsAgent, validateStatus: s => s < 500,
      });
      if (segRes.status !== 200) return res.status(segRes.status).send('Subtitle segment error');
      txt = typeof segRes.data === 'string' ? segRes.data : '';
      srcUrl = segUrl;
    }

    const head = txt.slice(0, 60).replace(/\n/g, '\\n');
    console.log(`[proxy/sub] ${txt.length} bytes — início: ${head}`);

    const isVtt = /^﻿?WEBVTT/.test(txt) || /\.vtt(\?|$)/i.test(srcUrl);
    if (!isVtt) txt = srtToVtt(txt);
    txt = normalizeVttTimestamps(txt); // garante HH:MM:SS.mmm (Stremio é estrito)

    res.set('Content-Type', 'text/vtt; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=3600');
    res.set('Access-Control-Allow-Origin', '*');
    res.send(txt);
  } catch (err) {
    console.error('[proxy/sub] falhou:', err.message);
    if (!res.headersSent) res.status(502).send('Proxy error');
  }
});
// ─────────────────────────────────────────────────────────────────────────────

const server = app.listen(PORT, () => {
  console.log(`Add-on disponível em http://localhost:${PORT}/manifest.json`);
  console.log(`HTTP addon accessible at: http://127.0.0.1:${PORT}/manifest.json`);
});

// Cloudflare Tunnel reuses upstream TCP connections. Node's default 5s
// keepAliveTimeout can cause connection resets and visible first-request delay.
// Increased for remote connections to prevent premature resets.
server.keepAliveTimeout = 90000;
server.headersTimeout = 95000;
