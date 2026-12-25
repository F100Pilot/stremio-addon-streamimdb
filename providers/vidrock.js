'use strict';
// VidRock (vidrock.net): TMDB id em claro → API → lanes cifradas (AES-256-GCM) → HLS.
//
// A API recebe o id do TMDB em claro:
//   /api/movie/{tmdbId}             — filmes
//   /api/tv/{tmdbId}/{s}/{e}        — séries
// Cada lane na resposta traz um `url` cifrado em AES-256-GCM, codificado em base64url:
//   base64url( iv(12) ‖ ciphertext ‖ tag(16) )
// A chave vem do bundle JS do vidrock.net e entra por VIDROCK_KEY no .env (hex, 64 chars).
const crypto = require('crypto');
const { web } = require('../net');
const { UA } = require('../config');
const prefetch = require('../prefetch');
const { normalizeLang } = require('../langs');
const { heightLabel } = require('./quality');

const VIDROCK_BASE = 'https://vidrock.net/';
const VIDROCK_REF = VIDROCK_BASE;
const SUB_BASE = 'https://sub.vdrk.site';
const VIDROCK_HEADERS = {
  'User-Agent': UA,
  'Accept': 'application/json, text/javascript, */*; q=0.01',
  'Accept-Language': 'en-US,en;q=0.9',
  'Referer': VIDROCK_BASE,
  'Origin': VIDROCK_BASE.replace(/\/$/, ''),
};
const TIMEOUT = parseInt(process.env.VIDROCK_TIMEOUT_MS, 10) || 15000;

// Chave AES-256-GCM extraída do bundle JS do vidrock.net (pública, não é segredo).
// VIDROCK_KEY no .env tem prioridade — para quando o site rodar a chave, basta
// actualizar o .env sem esperar por um commit.
const DEFAULT_KEY = '7f3e9c2a8b5d1f4e6a9c3b7d2e5f8a1c4b6d9e2f5a8c1b4d7e9f2a5c8b1d4e7f';
function getKey() {
  const hex = process.env.VIDROCK_KEY || DEFAULT_KEY;
  const buf = Buffer.from(hex, 'hex');
  return buf.length === 32 ? buf : null;
}

// Desencripta um blob AES-256-GCM: base64url( iv(12) ‖ ciphertext ‖ tag(16) ).
function decryptUrl(blob) {
  const key = getKey();
  if (!key) return null;
  try {
    const raw = Buffer.from(blob.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    if (raw.length < 29) return null;
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(raw.length - 16);
    const ct = raw.subarray(12, raw.length - 16);
    const dec = crypto.createDecipheriv('aes-256-gcm', key, iv);
    dec.setAuthTag(tag);
    return Buffer.concat([dec.update(ct), dec.final()]).toString('utf8');
  } catch { return null; }
}

const hostOf = u => { try { return new URL(u).host; } catch { return null; } };
const looksPlain = u => /^https?:\/\//i.test(String(u || ''));

function laneShape(lane, nome) {
  if (!lane || typeof lane !== 'object') return { lane: nome, tipo: typeof lane };
  const campos = Object.keys(lane).slice(0, 12);
  const out = { lane: nome, campos };
  for (const [k, v] of Object.entries(lane)) {
    if (typeof v !== 'string' || v.length < 12) continue;
    if (looksPlain(v)) { out.campoUrl = k; out.claro = true; out.host = hostOf(v); break; }
    if (/^[A-Za-z0-9\-_+/=]+$/.test(v)) { out.campoBlob = k; out.claro = false; out.blobLen = v.length; }
  }
  return out;
}

async function fetchSubtitles(tmdbId, type, season, episode) {
  try {
    const path = type === 'series'
      ? `/v2/tv/${tmdbId}/${season}/${episode}`
      : `/v2/movie/${tmdbId}`;
    const res = await web.get(SUB_BASE + path, {
      headers: VIDROCK_HEADERS, timeout: 8000, validateStatus: s => s < 500,
    });
    if (res.status !== 200 || !Array.isArray(res.data)) return [];
    return res.data
      .filter(s => s && (s.file || s.url))
      .map(s => ({ url: s.file || s.url, lang: normalizeLang(s.label || s.language || s.lang) }));
  } catch { return []; }
}

async function readManifest(url) {
  try {
    const res = await web.get(url, {
      headers: { 'User-Agent': UA, Referer: VIDROCK_REF },
      timeout: 8000, responseType: 'text', transformResponse: x => x, validateStatus: () => true,
    });
    const body = String(res.data || '');
    if (res.status !== 200) return { ok: false, status: res.status, h: 0 };
    if (body.includes('#EXTM3U') || body.includes('<MPD')) {
      const h = Math.max(0, ...[...body.matchAll(/\bheight="(\d+)"|RESOLUTION=\d+x(\d+)/gi)].map(x => +(x[1] || x[2])));
      prefetch.putManifest(url, body, res.request?.res?.responseUrl, 5 * 60 * 1000);
      return { ok: true, status: 200, h };
    }
    return { ok: false, status: res.status, h: 0 };
  } catch { return { ok: false, status: 'erro', h: 0 }; }
}

async function tryVidrock(tmdbId, type, season, episode, diag) {
  try {
    const apiUrl = type === 'series'
      ? `${VIDROCK_BASE}api/tv/${tmdbId}/${season}/${episode}`
      : `${VIDROCK_BASE}api/movie/${tmdbId}`;

    const res = await web.get(apiUrl, {
      headers: VIDROCK_HEADERS, timeout: TIMEOUT, validateStatus: s => s < 500,
    });

    const keySource = process.env.VIDROCK_KEY ? '.env' : 'default';
    if (diag) {
      diag.api = { status: res.status, ct: res.headers?.['content-type'], tipo: typeof res.data };
      diag.chave = keySource;
      if (res.data && typeof res.data === 'object') {
        diag.api.keys = Object.keys(res.data).slice(0, 12);
        diag.api.lanes = Object.entries(res.data).slice(0, 8).map(([k, v]) => laneShape(v, k));
      }
    }
    if (res.status !== 200 || !res.data || typeof res.data !== 'object') {
      console.log(`[dc:vidrock] API ${res.status}`);
      return null;
    }

    const entries = [];
    let cifradas = 0;
    for (const [nome, lane] of Object.entries(res.data)) {
      if (!lane || typeof lane !== 'object' || !lane.url) continue;
      let url = lane.url;
      if (looksPlain(url)) {
        entries.push({ url, language: lane.language, name: nome });
      } else {
        cifradas++;
        const dec = decryptUrl(url);
        if (dec && looksPlain(dec)) {
          entries.push({ url: dec, language: lane.language, name: nome });
        }
      }
    }

    if (!entries.length) {
      const nota = cifradas > 0
        ? 'desencriptação falhou (chave rodou?)'
        : 'sem URL nas lanes';
      if (diag) { diag.lanesComUrl = cifradas; diag.nota = nota; }
      console.log(`[dc:vidrock] sem streams: ${nota}`);
      return null;
    }

    let best = null;
    for (const entry of entries) {
      if (entry.url.includes('hls2.vdrk.site')) {
        try {
          const cdnRes = await web.get(entry.url, {
            headers: VIDROCK_HEADERS, timeout: TIMEOUT, validateStatus: s => s < 500,
          });
          if (cdnRes.status !== 200 || !Array.isArray(cdnRes.data)) continue;
          for (const obj of cdnRes.data) {
            if (!obj || !obj.url) continue;
            let finalUrl = obj.url;
            const proxyPrefix = 'https://proxy.vidrock.store/';
            if (finalUrl.startsWith(proxyPrefix)) {
              finalUrl = decodeURIComponent(finalUrl.slice(proxyPrefix.length).replace(/^\//, ''));
            }
            const h = parseInt(obj.resolution, 10) || 0;
            if (!best || h > best.h) best = { url: finalUrl, h, lang: entry.language };
          }
        } catch (e) { console.log(`[dc:vidrock] CDN: ${e.message}`); }
        continue;
      }

      const info = await readManifest(entry.url);
      if (info.ok) {
        const h = info.h || 0;
        if (!best || h > best.h) best = { url: entry.url, h, lang: entry.language };
      }
    }

    if (!best) { if (diag) diag.semAcessivel = true; console.log('[dc:vidrock] nenhum stream acessível'); return null; }

    const quality = best.h ? heightLabel(best.h) : 'Auto';
    const kind = best.url.includes('.mpd') ? 'dash' : 'hls';
    const subs = await fetchSubtitles(tmdbId, type, season, episode);

    if (diag) diag.ok = true;
    console.log(`[dc:vidrock] ✓ ${kind} ${quality}`);
    return [{
      url: best.url,
      kind,
      quality,
      referer: VIDROCK_REF,
      subtitles: subs.map(s => ({ ...s, referer: VIDROCK_REF })),
    }];
  } catch (e) {
    if (diag) diag.erro = e.code || e.message;
    console.log(`[dc:vidrock] erro: ${e.message}`);
    return null;
  }
}

async function check(tmdbId) {
  const diag = { at: new Date().toISOString(), ok: false };
  const ok = !!(await tryVidrock(tmdbId, 'movie', null, null, diag))?.length;
  return { ok, message: ok ? 'VidRock OK' : `VidRock: ${diag.nota || diag.erro || 'sem stream na resposta'}`, diag };
}

module.exports = {
  name: 'VidRock',
  types: ['movie', 'series'],
  formats: ['hls'],
  referer: VIDROCK_REF,
  softMs: parseInt(process.env.VIDROCK_SOFT_MS, 10) || 2000,
  resolve: t => tryVidrock(t.tmdbId, t.type, t.season, t.episode),
  check,
  decryptUrl,
};
