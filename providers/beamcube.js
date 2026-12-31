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

// Resumo estrutural de uma resposta JSON, para o /health: só nomes de campos (palavras
// curtas) e contagens, nunca valores — sem títulos, URLs nem texto de terceiros.
function forma(d, prof = 0) {
  if (Array.isArray(d)) return `[${d.length}]` + (d.length && prof < 3 ? forma(d[0], prof + 1) : '');
  if (d === null) return ':null';
  // Para uma string classifica-se só o formato (m3u8/mp4/url), nunca o host nem o caminho.
  if (typeof d === 'string') return /\.m3u8(\?|$)/i.test(d) ? ':m3u8' : /\.mp4(\?|$)/i.test(d) ? ':mp4' : /^https?:/i.test(d) ? ':url' : ':str';
  if (typeof d !== 'object') return `:${typeof d}`;
  const parts = Object.keys(d).filter(k => /^\w{1,20}$/.test(k)).slice(0, 10)
    .map(k => k + (prof < 3 ? forma(d[k], prof + 1) : ''));
  return `{${parts.join(',')}}`;
}

// Sondagem de diagnóstico: quando a API não dá vídeo próprio mas conta players
// "outside", tenta-se descobrir qual é a chamada que os traz. Só corre no servidor
// (que alcança o fli.cx), uma vez por título a cada 10 min, e regista no /health
// apenas o caminho tentado (escolhido por nós), o status e a FORMA da resposta —
// nunca valores, URLs, hosts ou texto de terceiros.
const sondados = new Map();
const palavra = (v, re = /^[\w .-]{1,24}$/) => (typeof v === 'string' && re.test(v) ? v : typeof v);
const srcDe = s => s && (s.src || s.url || s.file || s.link || s.playlist || '');

// Assinatura da resposta de um `src`: diz se é manifesto, embed ou outra coisa, sem
// o corpo, o host nem a URL — só status, content-type e o tipo pelo início do corpo.
async function assinatura(url) {
  try {
    const r = await web.get(url, {
      headers: { ...cdnHeaders(REF), 'User-Agent': BEAM_UA }, timeout: 5000,
      responseType: 'text', transformResponse: x => x, validateStatus: () => true, maxContentLength: 2 * 1024 * 1024,
    });
    const b = String(r.data || '').trimStart().slice(0, 300);
    const ct = String(r.headers?.['content-type'] || '').split(';')[0];
    const tipo = /^#EXTM3U/.test(b) ? 'hls' : /^(<MPD|<\?xml)/.test(b) ? 'dash'
      : /^<(!doctype|html)/i.test(b) ? 'html' : /^[{[]/.test(b) ? 'json' : 'outro';
    return `${r.status} ${ct || '?'} ${tipo}`;
  } catch (e) { return String(e.code || 'erro'); }
}

// Quando há players "outside" mas nenhum vídeo próprio: pede-se a lista de servidores
// (/api/servers) e, para cada um, vê-se o que o seu `src` devolve. Assim sabe-se se é um
// manifesto directo (que se pode ligar) ou um embed de outro site (que não compensa).
// Corre só no servidor, uma vez por título a cada 10 min, e regista no /health apenas
// tipos e assinaturas — nunca URLs, hosts, tokens nem títulos.
function sondaOutside(t, n) {
  const id = `${t.imdbId}:${t.season || ''}:${t.episode || ''}`;
  if (Date.now() - (sondados.get(id) || 0) < 10 * 60 * 1000) return;
  sondados.set(id, Date.now());
  if (sondados.size > 50) sondados.clear();
  (async () => {
    const sv = await web.get(`${API}/api/servers?${query(t)}`, { headers: HEADERS, timeout: 5000, validateStatus: () => true });
    const lista = Array.isArray(sv.data?.sources) ? sv.data.sources : Array.isArray(sv.data) ? sv.data : [];
    const servidores = [];
    for (const s of lista.slice(0, 4)) {
      const src = srcDe(s);
      const fmt = /\.m3u8(\?|$)/i.test(src) ? 'm3u8' : /\.mp4(\?|$)/i.test(src) ? 'mp4' : /^https?:/i.test(src) ? 'url' : '?';
      servidores.push({
        kind: palavra(s.kind), name: palavra(s.name), group: palavra(s.group),
        srcFmt: fmt, resp: /^https?:/i.test(src) ? await assinatura(src) : 'sem src',
      });
    }
    stats.sonda = { n, at: new Date().toISOString(), serversStatus: sv.status, servidores };
  })().catch(e => { stats.sonda = { n, at: new Date().toISOString(), erro: e.code || e.message }; });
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

    // A API já mudou o nome do campo noutras alturas: aceita-se file/url/link/src,
    // e sources/source/streams/stream, para um só título não desaparecer por isso.
    const lista = res.data.sources || res.data.source || res.data.streams || res.data.stream;
    const arr = Array.isArray(lista) ? lista : (lista ? [lista] : []);
    const fich = s => s && (s.file || s.url || s.link || s.src || s.playlist || '');
    const ehHls = s => { const f = fich(s); return f && (s.type === 'hls' || s.kind === 'hls' || !s.type || /\.m3u8(\?|$)/i.test(f)); };
    const src = arr.filter(ehHls).sort((a, b) => (b.height || 0) - (a.height || 0))[0];
    if (!src) {
      // Só a forma da resposta (nomes de campos e contagem), nunca o conteúdo: o /health é público.
      diag.passo = `sem sources ${forma(res.data)}`;
      // Há players "outside" mas nenhum vídeo próprio: sonda-se como chegar a eles.
      const n = Number(res.data.outside) || 0;
      if (n > 0) sondaOutside(t, n);
      return [];
    }

    diag.passo = 'ok';
    diag.altura = src.height || 0;
    const subtitles = await legendas;
    const quality = src.height ? heightLabel(src.height) : 'Auto';
    console.log(`[dc:beamcube] ✓ ${quality}`);
    return [{ url: fich(src), kind: 'hls', quality, referer: REF, subtitles }];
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
