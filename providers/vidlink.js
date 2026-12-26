'use strict';
// Vidlink (vidlink.pro): API que devolve um manifesto DASH.
const { web, hedged } = require('../net');
const { UA } = require('../config');
const { normalizeLang } = require('../langs');
const { heightLabel } = require('./quality');
const { readManifest } = require('./manifest');
const { registo } = require('./passos');

const VIDLINK_REF = 'https://vidlink.pro';

// O leitor do site passa o que vem marcado `requiresProxy:true` pelo proxy do
// Vidlink. VIDLINK_PROXY permite trocá-lo, se o site mudar de proxy.
const VIDLINK_PROXY = (process.env.VIDLINK_PROXY || 'https://surge.flooderrr.store').replace(/\/+$/, '');
// DASH com requiresProxy: réplica de `v()` do leitor. A CDN (CloudFront) pede
// um cookie assinado, que vai em base64url no parâmetro `sc`:
//   {base}/sacdn{pathname}?{query}&host={origin}&sc={base64url(cookie)}
function vidlinkDashUrl(mpdUrl, headers) {
  let u;
  try { u = new URL(mpdUrl); } catch { return null; }
  const cookie = Object.entries(headers && typeof headers === 'object' ? headers : {})
    .find(([k, v]) => k.toLowerCase() === 'cookie' && typeof v === 'string');
  if (!cookie) return null;
  const sc = Buffer.from(cookie[1], 'utf8').toString('base64url');
  const extra = [['host', u.origin], ['sc', sc]].map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
  return `${VIDLINK_PROXY}/sacdn${u.pathname}?${[u.search.slice(1), extra].filter(Boolean).join('&')}`;
}

// Legendas do próprio Vidlink (`stream.captions`): são as do ficheiro que está a
// tocar, logo em sincronia. Aceita lista ou mapa, com os nomes de campo usuais.
function vidlinkCaptions(stream) {
  const raw = stream && stream.captions;
  const lista = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? Object.values(raw) : [];
  const vistos = new Set();
  const out = [];
  for (const c of lista) {
    const url = c && (c.url || c.file || c.src);
    if (!/^https?:/.test(url || '') || vistos.has(url)) continue;
    vistos.add(url);
    out.push({ url, lang: normalizeLang(c.language || c.lang || c.label), referer: VIDLINK_REF + '/' });
  }
  console.log(`[dc:vidlink] ${out.length} legenda(s) própria(s)`);
  return out;
}

// HLS com requiresProxy: réplica de `m(…, "proxy")` do leitor.
//   {base}/proxy{pathname}?{query}&headers={json ordenado}&host={origin}
function vidlinkHlsUrl(m3u8Url, headers) {
  let u;
  try { u = new URL(m3u8Url); } catch { return null; }
  if (u.searchParams.has('headers') || u.searchParams.has('host')) return null;
  const h = JSON.stringify(Object.fromEntries(Object.entries(headers || {}).sort(([a], [b]) => a.localeCompare(b))));
  const extra = `headers=${encodeURIComponent(h)}&host=${encodeURIComponent(u.origin)}`;
  return `${VIDLINK_PROXY}/proxy${u.pathname}?${[u.search.slice(1), extra].filter(Boolean).join('&')}`;
}

// → /health: que resoluções dá, e em que passo ficou cada procura.
const { stats: passos, anota } = registo();
const vidStats = { alturas: {}, ultima: null, pedidos: {}, ...passos };

// A resposta traz um vídeo principal e, às vezes, `alternates`. Lê-se o manifesto
// de cada um: a resolução é a verdadeira (e não "Auto"), fica o melhor, e um que a
// CDN recuse não vai para a lista. O manifesto lido fica pronto para o play.
// Os ficheiros .mp4 (`qualities`) não contam: a CDN recusa-os a toda a gente.
async function bestVidlink(stream, diag) {
  const todos = [
    { type: stream.deliveryType, playlist: stream.playlist, headers: stream.playlistHeaders, requiresProxy: stream.requiresProxy },
    ...Object.values(stream.alternates || {}),
  ].filter(c => c && typeof c.playlist === 'string');
  const lidos = await Promise.all(todos.slice(0, 5).map(async c => {
    const kind = c.type === 'dash' ? 'dash' : 'hls';
    const url = c.requiresProxy !== true ? c.playlist : (kind === 'dash' ? vidlinkDashUrl : vidlinkHlsUrl)(c.playlist, c.headers);
    if (!url) return null;
    const m = await readManifest(url, { 'User-Agent': UA, Referer: VIDLINK_REF + '/', Origin: VIDLINK_REF });
    if (typeof m.status !== 'number') return { kind, status: m.status, url, h: 0 };   // lento não é recusado: fica como "Auto"
    if (!m.ok) return { kind, status: m.status };
    // HLS sem master não traz resolução; o nome do ficheiro sim ("…-0-0-480-956/").
    return { kind, status: 200, url, h: m.h || +(/[-_](360|480|720|1080|2160)[-_]/.exec(c.playlist)?.[1] || 0) };
  }));
  const bons = lidos.filter(c => c && c.url).sort((a, b) => b.h - a.h);
  vidStats.ultima = {
    formato: /^(dash|hls|file)$/.exec(stream.deliveryType)?.[0] || 'outro', lidos: lidos.map(c => c && `${c.kind} ${c.status} ${c.h || ''}`.trim()),
    ficheiros: Object.keys(stream.qualities || {}).filter(q => /^\d{3,4}p?$/.test(q)).join('/'),
  };
  const best = bons[0];
  const recusado = lidos.find(Boolean);
  diag.passo = best ? (best.status === 200 ? 'ok' : 'ok, manifesto lento')
    : recusado ? `manifesto ${recusado.status}` : 'sem playlist utilizável';
  const rotulo = !best ? 'nenhum' : best.h ? `${best.h}p` : 'desconhecida';
  vidStats.alturas[rotulo] = (vidStats.alturas[rotulo] || 0) + 1;
  return best ? { url: best.url, kind: best.kind, quality: best.h ? heightLabel(best.h) : 'Auto' } : null;
}

// O id vai codificado por um serviço externo, que deixa pedidos pendurados: insiste-se a
// cada 1,5 s, até 4 vezes (`pedidos` no /health: qual ganhou). O código dura uns 2 min
// (medido em Dez/2026: com 3 ou mais nunca serviu), por isso só se reutiliza um de há pouco.
const RECENTE = 90 * 1000;
const codigos = new Map();   // tmdbId → { v, at }

async function encodeId(id, diag) {
  for (const [k, c] of codigos) if (Date.now() - c.at > RECENTE) codigos.delete(k);
  if (codigos.has(id)) { diag.guardado = true; return codigos.get(id).v; }
  const fim = Date.now() + 8000;
  let n = 0;
  const { enc, i } = await hedged(async signal => {
    const i = ++n;
    const enc = await web.get(`https://enc-dec.app/api/enc-vidlink?text=${encodeURIComponent(id)}`,
      { timeout: Math.max(1, fim - Date.now()), validateStatus: s => s < 500, signal });
    return { enc, i };
  }, 1500, 4);
  const v = enc.data?.result;
  if (!v) { diag.passo = `enc-dec ${enc.status}${enc.status === 200 ? ' sem resultado' : ''}`; return null; }
  vidStats.pedidos[i] = (vidStats.pedidos[i] || 0) + 1;
  codigos.set(id, { v, at: Date.now() });
  return v;
}

// [stream]; [] se respondeu que não tem vídeo que sirva; null se falhou (vale a pena repetir).
async function tryVidlink(tmdbId, type, season, episode, diag = {}) {
  let onde = 'enc-dec';
  try {
    // Passo 1: encriptar o TMDB id
    const encoded = await encodeId(String(tmdbId), diag);
    if (!encoded) { console.log('[dc:vidlink] encriptação sem resultado'); return null; }

    // Passo 2: API de stream
    const apiUrl = type === 'series'
      ? `${VIDLINK_REF}/api/b/tv/${encoded}/${season}/${episode}?multiLang=0`
      : `${VIDLINK_REF}/api/b/movie/${encoded}?multiLang=0`;
    // `x-playback-environment` diz à API o que o cliente sabe tocar. É o que o
    // browser manda (Brave/Chrome no PC: dash-hevc), e só com ele a API devolve
    // a versão DASH — a única que a CDN serve. Sem ele vêm .mp4 que dão 429
    // a toda a gente, até pelo proxy do próprio Vidlink.
    const pageRef = type === 'series'
      ? `${VIDLINK_REF}/tv/${tmdbId}/${season}/${episode}`
      : `${VIDLINK_REF}/movie/${tmdbId}`;
    onde = 'API';
    const res = await web.get(apiUrl, {
      headers: { 'User-Agent': UA, Referer: pageRef, 'x-playback-environment': process.env.VIDLINK_PLAYBACK_ENV || 'dash-hevc' },
      // A API do Vidlink chega a passar dos 15s. A lista não espera por ela
      // (ver VIDLINK_SOFT_MS): isto só limita o trabalho em segundo plano, cujo
      // resultado fica guardado para a próxima abertura do título.
      timeout: parseInt(process.env.VIDLINK_TIMEOUT_MS, 10) || 30000, validateStatus: s => s < 500,
    });
    const stream = res.data && res.data.stream;
    if (!stream) diag.passo = `API ${res.status}${res.status === 200 ? ' sem stream' : ''}`;
    const best = stream ? await bestVidlink(stream, diag) : null;
    if (!best) {
      console.log('[dc:vidlink] sem vídeo que sirva — resposta:', JSON.stringify(res.data).slice(0, 160));
      // Com um código guardado a culpa pode ser dele.
      return !diag.guardado && /^API 200|^sem playlist/.test(diag.passo) ? [] : null;
    }
    console.log(`[dc:vidlink] ✓ ${best.kind} ${best.quality}: ${best.url.substring(0, 70)}...`);
    return [{ ...best, referer: VIDLINK_REF + '/', subtitles: vidlinkCaptions(stream) }];
  } catch (e) {
    diag.passo = `${onde} ${e.response?.status || e.code || 'erro'}`;
    console.log(`[dc:vidlink] erro: ${e.message}`);
    return null;
  } finally {
    if (diag.guardado) {
      if (/^API (200|4)/.test(diag.passo)) codigos.delete(String(tmdbId));   // recusado
      diag.passo += ', código guardado';
    }
  }
}

async function check(tmdbId) {
  const diag = {};
  const ok = !!(await tryVidlink(tmdbId, 'movie', null, null, diag))?.length;
  return { ok, message: ok ? 'Vidlink OK' : `Vidlink: ${diag.passo}` };
}

module.exports = {
  name: 'Vidlink',
  types: ['movie', 'series'],
  formats: ['dash', 'hls'],
  referer: VIDLINK_REF + '/',
  softMs: parseInt(process.env.VIDLINK_SOFT_MS, 10) || 2000,
  confirmed: true,
  deadSubs: true,
  async resolve(t) {
    const t0 = Date.now(), diag = {};
    const r = await tryVidlink(t.tmdbId, t.type, t.season, t.episode, diag);
    anota(diag.passo, t0);
    return r;
  },
  check,
  stats: () => vidStats,
};
