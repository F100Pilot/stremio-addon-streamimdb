'use strict';
// VidRock (vidrock.net): a API recebe o id do TMDB em claro e devolve várias "lanes",
// cada uma com um `url` cifrado (ver gcm.js). A chave vem do bundle JS do site e roda:
// VIDROCK_KEY no .env (hex, 64 caracteres) manda sobre a que está aqui.
const { web } = require('../net');
const { UA } = require('../config');
const { normalizeLang } = require('../langs');
const { heightLabel } = require('./quality');
const { readManifest } = require('./manifest');
const { openGcm } = require('./gcm');
const { registo } = require('./passos');

const BASE = 'https://vidrock.net';
const REF = BASE + '/';
const SUB_BASE = 'https://sub.vdrk.site';
const LIST_HOST = 'hls2.vdrk.site';   // este não dá um manifesto, dá uma lista de resoluções
const PROXY_PREFIX = 'https://proxy.vidrock.store/';
const HEADERS = {
  'User-Agent': UA,
  'Accept': 'application/json, text/javascript, */*; q=0.01',
  'Accept-Language': 'en-US,en;q=0.9',
  'Referer': REF,
  'Origin': BASE,
};
const TIMEOUT = parseInt(process.env.VIDROCK_TIMEOUT_MS, 10) || 15000;
const SUBS_WAIT = 1000;   // quanto o vídeo, já pronto, espera pelas legendas
const DEFAULT_KEY = '7f3e9c2a8b5d1f4e6a9c3b7d2e5f8a1c4b6d9e2f5a8c1b4d7e9f2a5c8b1d4e7f';

const { stats, anota } = registo();
const isUrl = u => /^https?:\/\//i.test(u || '');
const decryptUrl = blob => openGcm(Buffer.from(process.env.VIDROCK_KEY || DEFAULT_KEY, 'hex'), blob);
const pathOf = t => (t.type === 'series' ? `tv/${t.tmdbId}/${t.season}/${t.episode}` : `movie/${t.tmdbId}`);

async function fetchSubtitles(t) {
  try {
    const res = await web.get(`${SUB_BASE}/v2/${pathOf(t)}`, { headers: HEADERS, timeout: 8000, validateStatus: s => s < 500 });
    if (res.status !== 200 || !Array.isArray(res.data)) return [];
    return res.data.filter(s => s && (s.file || s.url))
      .map(s => ({ url: s.file || s.url, lang: normalizeLang(s.label || s.language || s.lang), referer: REF }));
  } catch { return []; }
}

// Uma lane → { url, h, body? } se abrir, ou { status } se não.
async function openLane(url) {
  if (new URL(url).hostname !== LIST_HOST) {
    const m = await readManifest(url, { 'User-Agent': UA, Referer: REF });
    return m.ok && m.body.includes('#EXTM3U') ? { url, h: m.h, body: m.body } : { status: m.ok ? 'sem m3u8' : m.status };
  }
  const res = await web.get(url, { headers: HEADERS, timeout: TIMEOUT, validateStatus: s => s < 500 });
  if (res.status !== 200 || !Array.isArray(res.data)) return { status: res.status };
  const best = res.data.filter(x => x && typeof x.url === 'string')
    .map(x => ({
      url: x.url.startsWith(PROXY_PREFIX) ? decodeURIComponent(x.url.slice(PROXY_PREFIX.length).replace(/^\//, '')) : x.url,
      h: parseInt(x.resolution, 10) || 0,
    }))
    .sort((a, b) => b.h - a.h)[0];
  return best && isUrl(best.url) ? best : { status: 'sem url' };
}

// [stream]; [] se respondeu que não tem o título; null se falhou (vale a pena repetir).
async function umaVez(t, diag, legendas) {
  try {
    const res = await web.get(`${BASE}/api/${pathOf(t)}`, { headers: HEADERS, timeout: TIMEOUT, validateStatus: s => s < 500 });
    diag.status = res.status;
    diag.passo = `API ${res.status}`;
    if (res.status === 404) return [];
    if (res.status !== 200 || !res.data || typeof res.data !== 'object') return null;

    const lanes = Object.values(res.data).map(l => l?.url).filter(u => u && typeof u === 'string');
    const urls = lanes.map(u => (isUrl(u) ? u : decryptUrl(u))).filter(isUrl);
    diag.lanes = lanes.length; diag.abertas = urls.length;
    if (!urls.length) {
      diag.passo = lanes.length ? 'desencriptação falhou' : 'sem lanes';
      console.log(`[dc:vidrock] ${diag.passo}${lanes.length ? ' (a chave rodou?)' : ''}`);
      return lanes.length ? null : [];
    }

    const lidas = await Promise.all(urls.map(u => openLane(u).catch(e => ({ status: e.code || 'erro' }))));
    const best = lidas.filter(l => l.url).sort((a, b) => b.h - a.h)[0];
    if (!best) {
      diag.passo = `lanes ${[...new Set(lidas.map(l => l.status))].sort().join('/')}`;
      console.log(`[dc:vidrock] ${diag.passo}`);
      return null;
    }
    diag.passo = 'ok';
    // O servidor das legendas fica às vezes pendurado: o vídeo não espera por ele (as
    // externas preenchem as línguas em falta).
    let timer;
    const subtitles = await Promise.race([legendas, new Promise(r => { timer = setTimeout(r, SUBS_WAIT, []); })]);
    clearTimeout(timer);

    const quality = best.h ? heightLabel(best.h) : 'Auto';
    console.log(`[dc:vidrock] ✓ ${quality}`);
    return [{ url: best.url, kind: 'hls', quality, referer: REF, subtitles, masterBody: best.body }];
  } catch (e) {
    diag.passo = `API ${e.response?.status || e.code || 'erro'}`;
    console.log(`[dc:vidrock] erro: ${e.message}`);
    return null;
  }
}

// Recusa muitas vezes à primeira e responde em menos de meio segundo: há tempo para outra.
async function tryVidrock(t, diag = {}) {
  const legendas = fetchSubtitles(t);   // em paralelo: nunca rejeita
  const r = await umaVez(t, diag, legendas);
  if (r?.length || !/^(lanes 4|sem lanes)/.test(diag.passo)) return r;
  await new Promise(ok => setTimeout(ok, 500));
  const r2 = await umaVez(t, diag, legendas);
  if (r2?.length) diag.passo = 'ok à 2.ª';
  return r2;
}

async function check(tmdbId) {
  const diag = { at: new Date().toISOString(), chave: process.env.VIDROCK_KEY ? '.env' : 'default' };
  diag.ok = !!(await tryVidrock({ tmdbId, type: 'movie' }, diag))?.length;
  return { ok: diag.ok, message: diag.ok ? 'VidRock OK' : `VidRock: ${diag.passo}`, diag };
}

module.exports = {
  name: 'VidRock',
  types: ['movie', 'series'],
  formats: ['hls'],
  referer: REF,
  segmentType: 'video/MP2T',   // a CDN diz audio/ogg, video/webm, video/mp4… e é sempre TS
  softMs: parseInt(process.env.VIDROCK_SOFT_MS, 10) || 6000,
  confirmed: true,
  async resolve(t) {
    const t0 = Date.now(), diag = {};
    const r = await tryVidrock(t, diag);
    anota(diag.passo, t0);
    return r;
  },
  check,
  stats: () => stats,
  decryptUrl,
};
