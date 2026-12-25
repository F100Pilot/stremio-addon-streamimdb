'use strict';
// VidRock (vidrock.net): TMDB id encriptado com AES-CBC → API → HLS.
//
// O id do TMDB (ou tmdbId_season_episode para séries) é encriptado com AES-256-CBC
// e enviado à API em base64url. A resposta traz vários streams por língua, cada um
// com um master HLS. As legendas vêm de sub.vdrk.site.
const crypto = require('crypto');
const { web } = require('../net');
const { UA } = require('../config');
const prefetch = require('../prefetch');
const { normalizeLang } = require('../langs');
const { heightLabel, detectQuality } = require('./quality');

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

// Só o host de um URL, para o diagnóstico (nunca a query, que pode levar tokens).
const hostOf = u => { try { return new URL(u).host; } catch { return null; } };
// Um URL que começa por https?:// é endereço em claro; senão parece um blob cifrado.
const looksPlain = u => /^https?:\/\//i.test(String(u || ''));

// Diagnóstico de uma lane: nomes dos campos e, do campo que parece um
// endereço, se vem em claro (host) ou como blob cifrado (só o comprimento).
// Nunca devolve valores — só nomes, host e tamanhos.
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

// A cifra usa uma chave pública de 32 bytes e IV = primeiros 16 bytes da chave.
const PASSPHRASE = 'x7k9mPqT2rWvY8zA5bC3nF6hJ2lK4mN9';

function encryptId(itemId) {
  const key = Buffer.from(PASSPHRASE, 'utf8');
  const iv = Buffer.from(PASSPHRASE.substring(0, 16), 'utf8');
  const cipher = crypto.createCipheriv('aes-256-cbc', key, iv);
  const enc = Buffer.concat([cipher.update(itemId, 'utf8'), cipher.final()]);
  return enc.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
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
    if (res.status !== 200) return { ok: false, status: res.status, h: 0, body: '' };
    if (body.includes('#EXTM3U') || body.includes('<MPD')) {
      const h = Math.max(0, ...[...body.matchAll(/\bheight="(\d+)"|RESOLUTION=\d+x(\d+)/gi)].map(x => +(x[1] || x[2])));
      prefetch.putManifest(url, body, res.request?.res?.responseUrl, 5 * 60 * 1000);
      return { ok: true, status: 200, h, body };
    }
    return { ok: false, status: res.status, h: 0, body: '' };
  } catch { return { ok: false, status: 'erro', h: 0, body: '' }; }
}

async function tryVidrock(tmdbId, type, season, episode, diag) {
  try {
    const itemId = type === 'series' ? `${tmdbId}_${season}_${episode}` : String(tmdbId);
    const encrypted = encryptId(itemId);
    const apiUrl = `${VIDROCK_BASE}api/${type === 'series' ? 'tv' : 'movie'}/${encrypted}`;

    const res = await web.get(apiUrl, {
      headers: VIDROCK_HEADERS, timeout: TIMEOUT, validateStatus: s => s < 500,
    });
    if (diag) {
      diag.api = { status: res.status, ct: res.headers?.['content-type'], tipo: typeof res.data };
      if (res.data && typeof res.data === 'object') {
        diag.api.keys = Object.keys(res.data).slice(0, 12);
        // Forma de cada lane: nomes dos campos e onde está o endereço (sem valores).
        diag.api.lanes = Object.entries(res.data).slice(0, 8).map(([k, v]) => laneShape(v, k));
      }
    }
    if (res.status !== 200 || !res.data || typeof res.data !== 'object') {
      console.log(`[dc:vidrock] API ${res.status}`);
      return null;
    }

    const entries = Object.values(res.data).filter(e => e && e.url);
    if (!entries.length) { console.log('[dc:vidrock] sem streams na resposta'); return null; }

    // Cada entrada pode ser um master directo ou apontar para hls2.vdrk.site
    // com uma lista de CDNs e resoluções.
    let best = null;
    for (const entry of entries) {
      if (!entry.url) continue;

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

      // Stream directo
      const info = await readManifest(entry.url);
      if (info.ok) {
        const h = info.h || 0;
        if (!best || h > best.h) best = { url: entry.url, h, lang: entry.language };
      }
    }

    if (!best) { if (diag) diag.semAcessivel = true; console.log('[dc:vidrock] nenhum stream acessível'); return null; }

    const quality = best.h ? heightLabel(best.h) : 'Auto';
    const kind = best.url.includes('.mpd') ? 'dash' : 'hls';

    // Legendas
    const subs = await fetchSubtitles(tmdbId, type, season, episode);

    if (diag) diag.ok = true;
    console.log(`[dc:vidrock] ✓ ${kind} ${quality}: ${best.url.substring(0, 70)}...`);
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
  return { ok, message: ok ? 'VidRock OK' : 'VidRock: sem stream na resposta', diag };
}

module.exports = {
  name: 'VidRock',
  types: ['movie', 'series'],
  formats: ['hls'],
  resolve: t => tryVidrock(t.tmdbId, t.type, t.season, t.episode),
  check,
};
