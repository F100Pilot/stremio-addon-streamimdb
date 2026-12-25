'use strict';
// Videasy (vidy.st): API em api.wecollege.net → HLS.
//
// Fluxo: seed → pedido encriptado → desencriptação via enc-dec.app (o mesmo
// serviço que o Vidlink já usa) → URL do master m3u8.
const { web } = require('../net');
const { UA } = require('../config');
const prefetch = require('../prefetch');
const { normalizeLang } = require('../langs');
const { detectQuality } = require('./quality');

const VIDEASY_REF = 'https://vidy.st';
const VIDEASY_HEADERS = {
  'User-Agent': UA,
  'Accept': '*/*',
  'Origin': VIDEASY_REF,
  'Referer': VIDEASY_REF + '/',
};

const ENC_DEC_API = 'https://enc-dec.app/api';

// Servidores por ordem de preferência. Cada um pode ter fontes diferentes.
const SERVERS = (process.env.VIDEASY_SERVERS || 'miami,boise').split(',').map(s => s.trim()).filter(Boolean);
const TIMEOUT = parseInt(process.env.VIDEASY_TIMEOUT_MS, 10) || 15000;

// Só o host de um URL, para o diagnóstico (nunca a query, que pode levar tokens).
const hostOf = u => { try { return new URL(u).host; } catch { return null; } };

function parseSources(data) {
  if (!data) return [];
  const out = [];
  const list = Array.isArray(data) ? data : (data.sources || data.streams || [data]);
  for (const entry of list) {
    if (!entry) continue;
    const url = entry.url || entry.file || entry.playlist;
    if (!url || !/^https?:/.test(url)) continue;
    const quality = entry.quality || '';
    const kind = /\.mpd/i.test(url) ? 'dash' : 'hls';
    const subs = [];
    for (const s of (entry.subtitles || entry.tracks || entry.captions || [])) {
      const sUrl = s && (s.url || s.file);
      if (sUrl && /^https?:/.test(sUrl)) {
        subs.push({ url: sUrl, lang: normalizeLang(s.language || s.lang || s.label) });
      }
    }
    out.push({ url, kind, quality, subtitles: subs });
  }
  return out;
}

async function tryVideasy(tmdbId, type, season, episode, title, year, imdbId, diag) {
  try {
    // Passo 1: obter o seed
    const seedRes = await web.get(`https://api.wecollege.net/seed?mediaId=${tmdbId}`, {
      headers: VIDEASY_HEADERS, timeout: TIMEOUT, validateStatus: s => s < 500,
    });
    const seed = seedRes.data && seedRes.data.seed;
    if (diag) {
      // content-type + início do corpo distinguem Cloudflare/geobloqueio de 403 simples.
      const corpo = typeof seedRes.data === 'string' ? seedRes.data : JSON.stringify(seedRes.data || '');
      diag.seed = {
        status: seedRes.status, hasSeed: !!seed,
        ct: seedRes.headers?.['content-type'], server: seedRes.headers?.server,
        inicio: corpo.slice(0, 40).replace(/\s+/g, ' '),
      };
    }
    if (!seed) { console.log('[dc:videasy] sem seed'); return null; }

    // Passo 2: pedir fontes encriptadas a um servidor
    const encTitle = encodeURIComponent(encodeURIComponent(title || ''));
    const qs = type === 'series'
      ? `title=${encTitle}&mediaType=tv&year=${year || ''}&episodeId=${episode}&seasonId=${season}&tmdbId=${tmdbId}&imdbId=${imdbId}&enc=2&seed=${seed}`
      : `title=${encTitle}&mediaType=movie&year=${year || ''}&tmdbId=${tmdbId}&imdbId=${imdbId}&enc=2&seed=${seed}`;

    let decrypted = null;
    if (diag) diag.servers = [];
    for (const server of SERVERS) {
      const passo = diag ? { server } : null;
      if (passo) diag.servers.push(passo);
      try {
        const url = `https://api.wecollege.net/${server}/sources?${qs}`;
        const encRes = await web.get(url, {
          headers: VIDEASY_HEADERS, timeout: TIMEOUT, responseType: 'text',
          transformResponse: x => x, validateStatus: s => s < 500,
        });
        const encText = typeof encRes.data === 'string' ? encRes.data : '';
        if (passo) { passo.sourcesStatus = encRes.status; passo.ct = encRes.headers?.['content-type']; passo.encLen = encText.length; }
        if (!encText || encRes.status !== 200) continue;

        // Passo 3: desencriptar via enc-dec.app
        const decRes = await web.post(`${ENC_DEC_API}/dec-videasy`, {
          text: encText, id: String(tmdbId), seed,
        }, { headers: VIDEASY_HEADERS, timeout: TIMEOUT, validateStatus: s => s < 500 });

        // `status` é o campo que o enc-dec.app devolve (não contém segredos).
        if (passo) { passo.decHttp = decRes.status; passo.decStatus = decRes.data && decRes.data.status; passo.hasResult = !!(decRes.data && decRes.data.result); }
        if (decRes.data && decRes.data.status === 200 && decRes.data.result) {
          decrypted = decRes.data.result;
          break;
        }
      } catch (e) { if (passo) passo.erro = e.code || e.message; console.log(`[dc:videasy] servidor ${server}: ${e.message}`); }
    }

    if (!decrypted) { console.log('[dc:videasy] sem dados de nenhum servidor'); return null; }

    // O resultado pode ser uma string JSON ou já um objecto.
    let parsed = decrypted;
    if (typeof decrypted === 'string') {
      try { parsed = JSON.parse(decrypted); } catch { parsed = null; }
    }

    const streams = parseSources(parsed);
    if (diag) diag.parsed = { tipo: typeof decrypted, keys: parsed && typeof parsed === 'object' ? Object.keys(parsed).slice(0, 12) : null, streamCount: streams.length };
    if (!streams.length) { console.log('[dc:videasy] resposta sem streams válidos'); return null; }

    // Escolher o melhor stream: prefere HLS com qualidade mais alta.
    const best = streams.sort((a, b) => {
      const ha = parseInt(a.quality, 10) || 0;
      const hb = parseInt(b.quality, 10) || 0;
      return hb - ha;
    })[0];

    // Tentar ler o manifesto para obter a qualidade real.
    let quality = best.quality;
    try {
      const m = await web.get(best.url, {
        headers: { 'User-Agent': UA, Referer: VIDEASY_REF + '/' },
        timeout: 8000, responseType: 'text', transformResponse: x => x, validateStatus: () => true,
      });
      const body = String(m.data || '');
      if (m.status === 200 && body.includes('#EXTM3U')) {
        const q = detectQuality(body);
        if (q) quality = q;
        prefetch.putManifest(best.url, body, m.request?.res?.responseUrl, 5 * 60 * 1000);
      }
    } catch { /* fica com a qualidade do campo */ }

    if (diag) diag.ok = true;
    console.log(`[dc:videasy] ✓ ${best.kind} ${quality || 'Auto'}: ${best.url.substring(0, 70)}...`);
    return [{
      url: best.url,
      kind: best.kind,
      quality: quality || 'Auto',
      referer: VIDEASY_REF + '/',
      subtitles: (best.subtitles || []).map(s => ({ ...s, referer: VIDEASY_REF + '/' })),
    }];
  } catch (e) {
    if (diag) diag.erro = e.code || e.message;
    console.log(`[dc:videasy] erro: ${e.message}`);
    return null;
  }
}

async function check(tmdbId) {
  const diag = { at: new Date().toISOString(), ok: false };
  const ok = !!(await tryVideasy(tmdbId, 'movie', null, null, 'The Shawshank Redemption', '1994', 'tt0111161', diag))?.length;
  return { ok, message: ok ? 'Videasy OK' : 'Videasy: sem stream na resposta', diag };
}

module.exports = {
  name: 'Videasy',
  types: ['movie', 'series'],
  formats: ['hls'],
  limited: true,
  resolve: t => tryVideasy(t.tmdbId, t.type, t.season, t.episode, t.title, t.year, t.imdbId),
  check,
};
