'use strict';
// VidNest (vidnest.fun): tem vários servidores, e fica-se com o primeiro que abrir.
// A API responde { v: 2, n: <nonce>, d: <cifrado> } (ver gcm.js), com a chave
// SHA-256(n|segredo). O segredo vem do bundle JS do site: VIDNEST_SECRET no .env
// manda sobre o que está aqui, e VIDNEST_API serve para quando mudarem de domínio.
const crypto = require('crypto');
const { web } = require('../net');
const { UA } = require('../config');
const { normalizeLang } = require('../langs');
const { heightLabel } = require('./quality');
const { readManifest } = require('./manifest');
const { openGcm } = require('./gcm');
const { registo } = require('./passos');

const API = process.env.VIDNEST_API || 'https://promox.vidnest.fun';
const SITE = 'https://vidnest.fun';
const REF = SITE + '/';
const HEADERS = { 'User-Agent': UA, Origin: SITE, Referer: REF };
const TIMEOUT = parseInt(process.env.VIDNEST_TIMEOUT_MS, 10) || 15000;
const SERVERS = ['flixhq', 'allmovies', 'yflix'];   // da melhor qualidade para a pior
const LANGS = ['English', 'Original Audio'];
const DEFAULT_SECRET = 'K3p8vQ2mX9rL5wZ0fN7bG1sH4tJ6dC9_y8S3wM1nQ5pL2';

const { stats, anota } = registo();

// Uma resposta sem cifra passa tal como veio.
function decryptV2(payload) {
  if (payload?.v !== 2 || !payload.d || !payload.n) return payload;
  const key = crypto.createHash('sha256').update(`${payload.n}|${process.env.VIDNEST_SECRET || DEFAULT_SECRET}`).digest();
  return JSON.parse(openGcm(key, payload.d));   // null → null
}

// Só HLS: um MP4 iria directo para o leitor, com o IP de quem vê e sem o Referer que a
// CDN pede. Quem decide é o conteúdo: "filme.mp4/master.m3u8" é HLS.
const usable = s => /^https?:\/\//i.test(s?.url || '') && !/\.mp4$/i.test(new URL(s.url).pathname)
  && (!s.language || LANGS.includes(s.language));

async function fetchServer(server, t) {
  const path = t.type === 'series' ? `tv/${t.tmdbId}/${t.season}/${t.episode}` : `movie/${t.tmdbId}`;
  const res = await web.get(`${API}/${server}/${path}`, {
    params: { _n: crypto.randomBytes(16).toString('base64url') },
    headers: HEADERS, timeout: TIMEOUT, responseType: 'text', transformResponse: x => x, validateStatus: () => true,
  });
  if (res.status !== 200) return { status: res.status };
  const data = decryptV2(JSON.parse(res.data));
  if (!data) return { status: 'desencriptação falhou (o segredo rodou?)' };
  const s = (Array.isArray(data.streams) ? data.streams : [data]).find(usable);
  if (!s) return { status: 'sem HLS' };

  const referer = (s.headers || data.headers)?.Referer || REF;
  const m = await readManifest(s.url, { 'User-Agent': UA, Referer: referer });
  if (!m.ok || !m.body.includes('#EXTM3U')) return { status: `manifesto ${m.status}` };
  const subtitles = (s.subtitles || data.subtitles || []).filter(x => x && (x.url || x.file))
    .map(x => ({ url: x.url || x.file, lang: normalizeLang(x.language || x.lang || x.label), referer }));
  return { status: 200, stream: { url: s.url, kind: 'hls', quality: m.h ? heightLabel(m.h) : 'Auto', referer, subtitles, masterBody: m.body } };
}

// [stream]; [] se todos responderam que não têm o título; null se algum falhou.
const NAO_TEM = [404, 'sem HLS'];
async function tryVidnest(t, diag = {}) {
  for (const server of SERVERS) {
    const r = await fetchServer(server, t).catch(e => ({ status: e.code || e.name }));
    diag[server] = r.status;
    if (!r.stream) continue;
    console.log(`[dc:vidnest] ✓ ${r.stream.quality} (${server})`);
    return [r.stream];
  }
  console.log('[dc:vidnest] nenhum servidor serviu:', JSON.stringify(diag));
  return Object.values(diag).every(x => NAO_TEM.includes(x)) ? [] : null;
}

async function check(tmdbId) {
  const servidores = {};
  const ok = !!(await tryVidnest({ tmdbId, type: 'movie' }, servidores))?.length;
  const diag = { at: new Date().toISOString(), ok, segredo: process.env.VIDNEST_SECRET ? '.env' : 'default', servidores };
  return { ok, message: ok ? 'VidNest OK' : `VidNest: ${Object.values(servidores).join(' / ')}`, diag };
}

module.exports = {
  name: 'VidNest',
  types: ['movie', 'series'],
  formats: ['hls'],
  referer: REF,
  pauses429: [400, 800, 1500, 2500],   // a CDN recusa muitos segmentos seguidos
  softMs: parseInt(process.env.VIDNEST_SOFT_MS, 10) || 6000,
  confirmed: true,
  async resolve(t) {
    const t0 = Date.now(), diag = {};
    const r = await tryVidnest(t, diag);
    anota(Object.entries(diag).map(([s, x]) => (x === 200 ? `ok ${s}` : `${s} ${x}`)).join(' / '), t0);
    return r;
  },
  check,
  stats: () => stats,
  decryptV2,
};
