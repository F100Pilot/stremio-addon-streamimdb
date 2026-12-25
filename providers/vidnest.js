'use strict';
// VidNest (vidnest.fun): API v2 com AES-GCM → HLS.
//
// O domínio mudou de new.vidnest.fun para promox.vidnest.fun (Dez/2026).
// A API v2 devolve { v:2, n:<nonce>, d:<dados_cifrados> }, onde d é
// base64url(iv(12) ‖ ciphertext ‖ tag(16)), com chave = SHA-256(n|secret).
// O secret vem do bundle JS do vidnest.fun; VIDNEST_SECRET no .env tem prioridade.
const crypto = require('crypto');
const { web } = require('../net');
const { UA } = require('../config');
const prefetch = require('../prefetch');
const { normalizeLang } = require('../langs');
const { detectQuality } = require('./quality');

const VN_API = process.env.VIDNEST_API || 'https://promox.vidnest.fun';
const VN_REF = 'https://vidnest.fun';
const VN_HEADERS = {
  'User-Agent': UA,
  'Origin': VN_REF,
  'Referer': VN_REF + '/',
};
const TIMEOUT = parseInt(process.env.VIDNEST_TIMEOUT_MS, 10) || 15000;
const SERVERS = ['flixhq', 'allmovies', 'yflix'];

const DEFAULT_SECRET = 'K3p8vQ2mX9rL5wZ0fN7bG1sH4tJ6dC9_y8S3wM1nQ5pL2';
function getSecret() { return process.env.VIDNEST_SECRET || DEFAULT_SECRET; }

function makeNonce() {
  return crypto.randomBytes(16).toString('base64url');
}

function decryptV2(payload, diag) {
  if (!payload || payload.v !== 2 || !payload.d || !payload.n) return payload;
  const secret = getSecret();
  const key = crypto.createHash('sha256').update(`${payload.n}|${secret}`).digest();
  const raw = Buffer.from(payload.d.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  if (raw.length < 28) return null;
  const iv = raw.subarray(0, 12);
  const data = raw.subarray(12);
  const tag = data.subarray(data.length - 16);
  const ct = data.subarray(0, data.length - 16);
  try {
    const dec = crypto.createDecipheriv('aes-256-gcm', key, iv);
    dec.setAuthTag(tag);
    const plain = Buffer.concat([dec.update(ct), dec.final()]).toString('utf8');
    if (diag) diag.decrypt = { ok: true };
    try { return JSON.parse(plain); } catch { return plain; }
  } catch (e) {
    if (diag) diag.decrypt = { ok: false, erro: e.message };
    return null;
  }
}

async function fetchServer(server, type, tmdbId, season, episode, diag) {
  const path = type === 'series'
    ? `${server}/tv/${tmdbId}/${season}/${episode}`
    : `${server}/movie/${tmdbId}`;
  const url = `${VN_API}/${path}?_n=${makeNonce()}`;

  let res;
  try {
    res = await web.get(url, {
      headers: VN_HEADERS, timeout: TIMEOUT, responseType: 'text',
      transformResponse: x => x, validateStatus: () => true,
    });
  } catch (e) {
    if (diag) diag[server] = { erro: e.code || e.message };
    return null;
  }
  const body = typeof res.data === 'string' ? res.data : '';
  if (diag) diag[server] = { status: res.status, len: body.length };
  if (res.status !== 200) return null;

  let raw;
  if (res.data && typeof res.data === 'object') raw = res.data;
  else if (body) {
    try { raw = JSON.parse(body); } catch { return null; }
  }
  if (!raw) return null;

  const data = decryptV2(raw, diag);
  if (!data || typeof data !== 'object') return null;

  const streams = Array.isArray(data.streams) ? data.streams : [data];
  for (const s of streams) {
    const streamUrl = s && (s.url || s.file);
    if (!streamUrl || !/^https?:\/\//i.test(streamUrl)) continue;
    const lang = s.language || null;
    if (lang && !['English', 'Original Audio'].includes(lang)) continue;
    const headers = s.headers || data.headers || {};
    const referer = headers.Referer || VN_REF + '/';
    const subs = (s.subtitles || data.subtitles || [])
      .filter(t => t && (t.url || t.file))
      .map(t => ({ url: t.url || t.file, lang: normalizeLang(t.language || t.lang || t.label) }));
    return { url: streamUrl, referer, subtitles: subs, server };
  }
  return null;
}

async function tryVidnest(tmdbId, type, season, episode, diag) {
  try {
    const secretSource = process.env.VIDNEST_SECRET ? '.env' : 'default';
    if (diag) diag.secret = secretSource;

    for (const server of SERVERS) {
      const result = await fetchServer(server, type, tmdbId, season, episode, diag);
      if (!result) continue;

      // Só HLS: um MP4 iria directo para o leitor, com o IP de quem vê e sem o Referer
      // que a CDN pede. Decide o conteúdo, não o nome ("filme.mp4/master.m3u8" é HLS).
      if (/\.mp4$/i.test(new URL(result.url).pathname)) continue;
      let quality;
      try {
        const m = await web.get(result.url, {
          headers: { 'User-Agent': UA, Referer: result.referer },
          timeout: 8000, responseType: 'text', transformResponse: x => x, validateStatus: () => true,
        });
        const body = String(m.data || '');
        if (m.status !== 200 || !body.includes('#EXTM3U')) {
          if (diag) diag[server].master = { status: m.status, hls: false };
          continue;
        }
        quality = detectQuality(body) || 'Auto';
        prefetch.putManifest(result.url, body, m.request?.res?.responseUrl, 5 * 60 * 1000);
      } catch (e) {
        if (diag) diag[server].master = { erro: e.code || e.message };
        continue;
      }

      if (diag) diag.ok = true;
      console.log(`[dc:vidnest] ✓ hls ${quality} (${server})`);
      return [{
        url: result.url,
        kind: 'hls',
        quality,
        referer: result.referer,
        subtitles: (result.subtitles || []).map(s => ({ ...s, referer: result.referer })),
      }];
    }

    console.log('[dc:vidnest] nenhum servidor respondeu com stream');
    return null;
  } catch (e) {
    if (diag) diag.erro = e.code || e.message;
    console.log(`[dc:vidnest] erro: ${e.message}`);
    return null;
  }
}

async function check(tmdbId) {
  const diag = { at: new Date().toISOString(), ok: false };
  const ok = !!(await tryVidnest(tmdbId, 'movie', null, null, diag))?.length;
  return { ok, message: ok ? 'VidNest OK' : `VidNest: ${diag.erro || diag.decrypt?.erro || 'sem stream'}`, diag };
}

module.exports = {
  name: 'VidNest',
  types: ['movie', 'series'],
  formats: ['hls'],
  referer: VN_REF + '/',
  softMs: parseInt(process.env.VIDNEST_SOFT_MS, 10) || 2000,
  resolve: t => tryVidnest(t.tmdbId, t.type, t.season, t.episode),
  check,
  decryptV2,
};
