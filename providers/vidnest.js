'use strict';
// VidNest (vidnest.fun): backend em new.vidnest.fun → HLS/MP4.
//
// A resposta pode vir cifrada com um base64 de alfabeto próprio. Depois de
// descodificada, traz URLs de master m3u8 ou MP4 e legendas.
const { web } = require('../net');
const { UA } = require('../config');
const prefetch = require('../prefetch');
const { normalizeLang } = require('../langs');
const { detectQuality } = require('./quality');

const VN_BASE = 'https://new.vidnest.fun';
const VN_REF = 'https://vidnest.fun';
const VN_HEADERS = {
  'User-Agent': UA,
  'Origin': VN_REF,
  'Referer': VN_REF + '/',
};
const TIMEOUT = parseInt(process.env.VIDNEST_TIMEOUT_MS, 10) || 15000;

// Alfabeto próprio do VidNest para o base64.
const VN_ALPHA = 'RB0fpH8ZEyVLkv7c2i6MAJ5u3IKFDxlS1NTsnGaqmXYdUrtzjwObCgQP94hoeW+/=';
const VN_TABLE = Object.create(null);
for (let i = 0; i < VN_ALPHA.length; i++) VN_TABLE[VN_ALPHA[i]] = i;

function decodeVN(data) {
  const input = String(data || '');
  const bytes = [];
  for (let i = 0; i < input.length;) {
    let chunk = input.slice(i, i + 4);
    while (chunk.length < 4) chunk += '=';
    i += 4;
    const l0 = VN_TABLE[chunk[0]] ?? 64;
    const l1 = VN_TABLE[chunk[1]] ?? 64;
    const l2 = VN_TABLE[chunk[2]] ?? 64;
    const l3 = VN_TABLE[chunk[3]] ?? 64;
    bytes.push((l0 << 2) | (l1 >> 4));
    if (l2 !== 64) bytes.push(((l1 & 15) << 4) | (l2 >> 2));
    if (l3 !== 64) bytes.push(((l2 & 3) << 6) | l3);
  }
  return Buffer.from(bytes).toString('utf8');
}

async function vnFetch(url, diag) {
  // Como texto, para não rebentar (ERR_BAD_RESPONSE) quando a resposta não é
  // JSON — é preciso ver o status e o tipo para perceber o que vem.
  const res = await web.get(url, {
    headers: VN_HEADERS, timeout: TIMEOUT, responseType: 'text',
    transformResponse: x => x, validateStatus: s => s < 500,
  });
  const body = typeof res.data === 'string' ? res.data : '';
  if (diag) diag.api = { status: res.status, ct: res.headers?.['content-type'], len: body.length };
  if (res.status !== 200) return null;
  let raw = null;
  if (res.data && typeof res.data === 'object') raw = res.data;   // (testes devolvem objecto)
  else if (body) {
    try { raw = JSON.parse(body); }
    catch { if (diag) diag.api.parse = 'não-JSON: ' + body.slice(0, 16).replace(/\s+/g, ' '); return null; }
  }
  if (!raw) return null;
  if (diag && typeof raw === 'object') diag.api.topo = Object.keys(raw).slice(0, 12);
  if (raw.encrypted && raw.data) {
    try {
      const dec = JSON.parse(decodeVN(raw.data));
      if (diag) diag.decode = { cifrado: true, ok: true, keys: dec && typeof dec === 'object' ? Object.keys(dec).slice(0, 12) : null };
      return dec;
    } catch (e) { if (diag) diag.decode = { cifrado: true, ok: false, erro: e.message }; return null; }
  }
  if (diag) diag.decode = { cifrado: false, keys: typeof raw === 'object' ? Object.keys(raw).slice(0, 12) : null };
  return raw;
}

function extractSources(data) {
  if (!data) return [];
  const out = [];

  // Formato 1: { url, subtitles[] }
  if (data.url && /\.(m3u8|mp4)/i.test(data.url)) {
    const subs = (data.subtitles || [])
      .filter(s => s && (s.url || s.file))
      .map(s => ({ url: s.url || s.file, lang: normalizeLang(s.language || s.lang || s.label) }));
    out.push({
      url: data.url,
      kind: /\.mp4/i.test(data.url) ? 'file' : 'hls',
      subtitles: subs,
    });
  }

  // Formato 2: { sources: [{file, label}], tracks: [{file, kind, label}] }
  if (Array.isArray(data.sources)) {
    const tracks = (data.tracks || []).filter(t => t && t.kind === 'captions' && (t.file || t.url));
    const subs = tracks.map(t => ({ url: t.file || t.url, lang: normalizeLang(t.label || t.language) }));
    for (const s of data.sources) {
      const url = s && (s.file || s.url);
      if (!url || !/^https?:/.test(url)) continue;
      out.push({
        url,
        kind: /\.mp4/i.test(url) ? 'file' : 'hls',
        quality: s.label || '',
        subtitles: subs,
      });
    }
  }

  return out;
}

async function tryVidnest(tmdbId, type, season, episode, diag) {
  try {
    const apiUrl = type === 'series'
      ? `${VN_BASE}/moviebox/tv/${tmdbId}/${season}/${episode}`
      : `${VN_BASE}/moviebox/movie/${tmdbId}`;

    const data = await vnFetch(apiUrl, diag);
    const sources = extractSources(data);
    if (diag) diag.sourceCount = sources.length;
    if (!sources.length) { console.log('[dc:vidnest] sem sources na resposta'); return null; }

    // Escolher o melhor: prefere HLS sobre MP4, e qualidade mais alta.
    const best = sources.sort((a, b) => {
      if (a.kind === 'hls' && b.kind !== 'hls') return -1;
      if (b.kind === 'hls' && a.kind !== 'hls') return 1;
      return (parseInt(b.quality, 10) || 0) - (parseInt(a.quality, 10) || 0);
    })[0];

    // Tentar ler o manifesto para qualidade real (se for HLS).
    let quality = best.quality || 'Auto';
    if (best.kind === 'hls') {
      try {
        const m = await web.get(best.url, {
          headers: { 'User-Agent': UA, Referer: VN_REF + '/' },
          timeout: 8000, responseType: 'text', transformResponse: x => x, validateStatus: () => true,
        });
        const body = String(m.data || '');
        if (m.status === 200 && body.includes('#EXTM3U')) {
          const q = detectQuality(body);
          if (q) quality = q;
          prefetch.putManifest(best.url, body, m.request?.res?.responseUrl, 5 * 60 * 1000);
        }
      } catch { /* fica com a qualidade do campo */ }
    }

    if (diag) diag.ok = true;
    console.log(`[dc:vidnest] ✓ ${best.kind} ${quality}: ${best.url.substring(0, 70)}...`);
    return [{
      url: best.url,
      kind: best.kind,
      quality,
      referer: VN_REF + '/',
      subtitles: (best.subtitles || []).map(s => ({ ...s, referer: VN_REF + '/' })),
    }];
  } catch (e) {
    if (diag) diag.erro = e.code || e.message;
    console.log(`[dc:vidnest] erro: ${e.message}`);
    return null;
  }
}

async function check(tmdbId) {
  const diag = { at: new Date().toISOString(), ok: false };
  const ok = !!(await tryVidnest(tmdbId, 'movie', null, null, diag))?.length;
  return { ok, message: ok ? 'VidNest OK' : 'VidNest: sem stream na resposta', diag };
}

module.exports = {
  name: 'VidNest',
  types: ['movie', 'series'],
  formats: ['hls', 'file'],
  resolve: t => tryVidnest(t.tmdbId, t.type, t.season, t.episode),
  check,
};
