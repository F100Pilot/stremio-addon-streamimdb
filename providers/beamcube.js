'use strict';
// Beamcube / Flicx: a API devolve o endereço do master HLS a partir do IMDb id. Sem
// cifra nem Turnstile; o Beamcube é a fachada pública (embed.beamcube.top) do Flicx.
const { web, cdnHeaders } = require('../net');
const { normalizeLang } = require('../langs');
const { heightLabel } = require('./quality');
const { registo } = require('./passos');

const API = 'https://fli.cx';
const REF = 'https://embed.beamcube.top/';
const TIMEOUT = parseInt(process.env.BEAMCUBE_TIMEOUT_MS, 10) || 12000;
const SOFT_MS = parseInt(process.env.BEAMCUBE_SOFT_MS, 10) || 6000;   // a lista não espera mais do que isto
// A Cloudflare do fli.cx recusa 403 à combinação Windows+Chrome do addon; uma UA
// de Linux+Chrome (ou mobile, Firefox, Safari) passa.
const BEAM_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const HEADERS = { ...cdnHeaders(REF), 'User-Agent': BEAM_UA, 'Accept': 'application/json' };

const { stats, anota } = registo();
const query = t => {
  const q = new URLSearchParams({ id: t.imdbId });
  if (t.type === 'series') { q.set('s', t.season); q.set('e', t.episode); }
  return q.toString();
};
const abs = u => (/^https?:/.test(u) ? u : new URL(u, API).href);

async function fetchSubtitles(t) {
  try {
    const res = await web.get(`${API}/api/subs?${query(t)}`, { headers: HEADERS, timeout: 8000, validateStatus: s => s < 500 });
    if (res.status !== 200 || !Array.isArray(res.data?.tracks)) return [];
    return res.data.tracks.filter(s => s?.src).map(s => ({
      url: abs(s.src),
      lang: normalizeLang(s.language || s.label),
      label: s.label + (s.sdh ? ' (SDH)' : ''),
      referer: REF,
      ua: BEAM_UA,   // a Cloudflare do fli.cx recusa a UA Windows+Chrome do addon
    }));
  } catch { return []; }
}

// [stream] se abriu, [] se não tem, null se falhou (vale a pena repetir).
async function tryBeamcube(t, diag = {}) {
  try {
    const legendas = fetchSubtitles(t);   // em paralelo; nunca rejeita
    const res = await web.get(`${API}/api/play?${query(t)}`, { headers: HEADERS, timeout: TIMEOUT, validateStatus: s => s < 500 });
    diag.status = res.status;
    diag.passo = `play ${res.status}`;
    if (res.status === 404) return [];
    if (res.status !== 200 || !res.data || typeof res.data !== 'object') return null;

    const src = Array.isArray(res.data.sources) ? res.data.sources[0] : null;
    if (!src?.file) { diag.passo = 'sem sources'; return []; }
    if (src.type && src.type !== 'hls') { diag.passo = `tipo ${src.type}`; return null; }

    diag.passo = 'ok';
    diag.altura = src.height || 0;
    const subtitles = await legendas;
    const quality = src.height ? heightLabel(src.height) : 'Auto';
    console.log(`[dc:beamcube] ✓ ${quality}`);
    return [{ url: src.file, kind: 'hls', quality, referer: REF, subtitles }];
  } catch (e) {
    diag.passo = `play ${e.response?.status || e.code || 'erro'}`;
    console.log(`[dc:beamcube] erro: ${e.message}`);
    return null;
  }
}

// Para o /health: converte TMDB → IMDb pela própria API do Beamcube, para testar o
// caminho todo. Se o teste falhar aqui, a fonte está mesmo em baixo.
async function imdbFromTmdb(tmdbId, type = 'movie') {
  const path = type === 'series' ? `/embed/tv/${tmdbId}/1/1.json` : `/embed/movie/${tmdbId}.json`;
  const res = await web.get(REF.replace(/\/$/, '') + path, { headers: HEADERS, timeout: 8000, validateStatus: s => s < 500 });
  return res.status === 200 && res.data?.imdb ? res.data.imdb : null;
}

async function check(tmdbId) {
  const diag = { at: new Date().toISOString() };
  try {
    const imdbId = await imdbFromTmdb(tmdbId);
    if (!imdbId) { diag.passo = 'sem imdb'; return { ok: false, message: `Beamcube: ${diag.passo}`, diag }; }
    diag.ok = !!(await tryBeamcube({ imdbId, type: 'movie' }, diag))?.length;
    return { ok: diag.ok, message: diag.ok ? 'Beamcube OK' : `Beamcube: ${diag.passo}`, diag };
  } catch (e) {
    diag.passo = e.code || 'erro';
    return { ok: false, message: `Beamcube: ${diag.passo}`, diag };
  }
}

module.exports = {
  name: 'Beamcube',
  types: ['movie', 'series'],
  formats: ['hls'],
  softMs: SOFT_MS,
  confirmed: true,
  insiste: false,
  referer: REF,
  async resolve(t) {
    const t0 = Date.now(), diag = {};
    const r = await tryBeamcube(t, diag);
    anota(diag.passo, t0);
    return r;
  },
  check,
  stats: () => stats,
};
