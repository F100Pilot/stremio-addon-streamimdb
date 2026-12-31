'use strict';
// Beamcube / Flicx: a API devolve o endereço do master HLS a partir do IMDb id. Sem
// cifra nem Turnstile; o Beamcube é a fachada pública (embed.beamcube.top) do Flicx.
const { web, cdnHeaders } = require('../net');
const { normalizeLang } = require('../langs');
const { heightLabel } = require('./quality');
const { registo } = require('./passos');
const navegador = require('./browser');

const API = 'https://fli.cx';
const REF = 'https://embed.beamcube.top/';
const TIMEOUT = parseInt(process.env.BEAMCUBE_TIMEOUT_MS, 10) || 12000;
// 10 s: com o resolver por browser, uma procura que acaba em ~6 s falhava a lista por pouco.
const SOFT_MS = parseInt(process.env.BEAMCUBE_SOFT_MS, 10) || 10000;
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

// ── Players externos ──────────────────────────────────────────────────────────
// Para alguns títulos o fli.cx não tem vídeo próprio: só lista players "outside"
// (/api/servers), cada um uma página de embed de outro site. Seguimos essa página
// até ao .m3u8 (directo, ou através de um iframe). Onde houver Turnstile/Cloudflare
// não há volta; onde for um player simples, dá vídeo. Só nomes/tipos vão para o
// /health — nunca hosts, URLs nem tokens.
const palavra = v => (typeof v === 'string' && /^[\w .+-]{1,24}$/.test(v) ? v : typeof v);
const srcDe = s => (s && (s.src || s.url || s.file || s.link || s.playlist)) || '';
const CHALLENGE = /turnstile|challenge-platform|just a moment|checking your browser|cf-browser-verification/i;

// Procura um URL de manifesto HLS no corpo (JSON embutido, JWPlayer, ou solto),
// resolvendo barras escapadas (\/). Devolve o URL absoluto ou null.
function acharM3u8(html, base) {
  const pats = [
    /["'](?:file|source|src|hls|url|playlist)["']?\s*:\s*["']([^"']+?\.m3u8[^"']*)["']/i,
    /(https?:\\?\/\\?\/[^"'\s<>\\]+?\.m3u8[^"'\s<>\\]*)/i,
  ];
  for (const p of pats) {
    const m = html.match(p);
    if (m) { try { return new URL((m[1] || m[0]).replace(/\\\//g, '/'), base).href; } catch { /* ignora */ } }
  }
  return null;
}

// Pistas sanitizadas sobre uma página de embed, para perceber como carrega o vídeo
// quando não há m3u8 à vista: biblioteca de player, caminhos de API que o JS chama
// (identificadores de código, sem hosts), blobs base64 e iframes. Nunca valores nem URLs.
function pistas(html) {
  const p = [];
  const lib = html.match(/jwplayer|playerjs|clappr|hls\.js|dplayer|video\.?js|artplayer|fluidplayer|plyr/i);
  if (lib) p.push(lib[0].toLowerCase().replace(/[^\w]/g, ''));
  const paths = [...new Set(html.match(/\/(?:api|sources?|stream|playlist|getsources?|getvideo|fetch|embed|e|play)[\w/-]{0,24}/gi) || [])].slice(0, 6);
  if (paths.length) p.push(paths.join('|'));
  if (/[A-Za-z0-9+/]{160,}={0,2}/.test(html)) p.push('b64');
  if (/\batob\s*\(/.test(html)) p.push('atob');
  if (/<iframe\b/i.test(html)) p.push('iframe');
  p.push(`${Math.round(html.length / 1024)}k`);
  return p.join(',');
}

// Segue uma página de embed até ao manifesto. `prof` limita os saltos de iframe.
async function seguirEmbed(url, prof = 2) {
  let r;
  const origem = (() => { try { return new URL(url).origin + '/'; } catch { return REF; } })();
  try {
    r = await web.get(url, {
      headers: { ...cdnHeaders(origem), 'User-Agent': BEAM_UA }, timeout: 6000,
      responseType: 'text', transformResponse: x => x, validateStatus: () => true, maxContentLength: 4 * 1024 * 1024,
    });
  } catch (e) { return { resultado: String(e.code || 'erro') }; }
  if (r.status !== 200) return { resultado: `http ${r.status}` };
  const html = String(r.data || '');
  if (CHALLENGE.test(html)) return { resultado: 'challenge' };
  const m3 = acharM3u8(html, url);
  if (m3) return { url: m3, referer: origem, resultado: 'm3u8' };
  if (prof > 0) {
    const ifr = html.match(/<iframe\b[^>]*\bsrc=["']([^"']+)["']/i)?.[1];
    if (ifr) {
      try {
        const sub = await seguirEmbed(new URL(ifr, url).href, prof - 1);
        if (sub.url) return sub;
      } catch { /* ignora */ }
    }
  }
  // O vídeo pode ser montado por um script ou por um endpoint que a página chama
  // (ex.: /api/script). Seguem-se os recursos da MESMA origem e procura-se lá o m3u8.
  let hint = pistas(html);
  const origemUrl = origem.replace(/\/$/, '');
  const extras = new Set();
  for (const m of html.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["']/gi)) extras.add(m[1]);
  for (const m of html.matchAll(/["'`](\/(?:api|source|stream|playlist|get[\w-]*|e)[\w/.?=&-]{0,48})["'`]/gi)) extras.add(m[1]);
  for (const e of [...extras].slice(0, 5)) {
    let eu; try { eu = new URL(e, url); } catch { continue; }
    if (eu.origin !== origemUrl) continue;   // só a mesma origem: nada de saltar para fora
    try {
      const rr = await web.get(eu.href, {
        headers: { ...cdnHeaders(origem), 'User-Agent': BEAM_UA, Accept: '*/*' }, timeout: 5000,
        responseType: 'text', transformResponse: x => x, validateStatus: () => true, maxContentLength: 4 * 1024 * 1024,
      });
      const corpo = String(rr.data || '');
      const m = acharM3u8(corpo, eu.href);
      if (m) return { url: m, referer: origem, resultado: 'm3u8(recurso)' };
      hint += ` ${eu.pathname.slice(0, 24)}:${pistas(corpo)}`;   // só o caminho, nunca o host
    } catch { /* ignora */ }
  }
  return { resultado: `nada(${hint})` };
}

// Pede a lista de servidores e tenta cada um até obter um manifesto.
async function resolverExterno(t, diag) {
  const sv = await web.get(`${API}/api/servers?${query(t)}`, { headers: HEADERS, timeout: 6000, validateStatus: () => true });
  const lista = Array.isArray(sv.data?.sources) ? sv.data.sources : Array.isArray(sv.data) ? sv.data : [];
  const resumo = [];
  diag.extResumo = () => `ext[${sv.status}] ${resumo.join(' ')}`.trim();
  const primeiro = [];
  for (const s of lista.slice(0, 3)) {
    const src = srcDe(s);
    const quem = palavra(s.kind) === 'string' ? palavra(s.name) : palavra(s.kind);
    if (!/^https?:/i.test(src)) { resumo.push(`${quem}:sem-src`); continue; }
    primeiro.push(src);
    const got = await seguirEmbed(src);
    resumo.push(`${quem}:${got.resultado}`);
    if (got.url) return got;
  }
  // Último recurso: o player monta o endereço em JavaScript (aplicação Next.js, por
  // vezes com Turnstile). Abre-se a página num browser e escuta-se o que ela pede.
  if (primeiro.length) {
    const est = navegador.estado();
    if (!est.disponivel) { resumo.push(`browser:${est.motivo}`); return null; }
    const viaBrowser = await navegador.resolve(primeiro[0], { ua: BEAM_UA, referer: REF });
    resumo.push(`browser:${viaBrowser ? 'm3u8' : 'nada'}`);
    if (viaBrowser) return viaBrowser;
  }
  return null;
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
      // Sem vídeo próprio: segue-se o(s) player(es) externo(s) até ao manifesto.
      if (Number(res.data.outside) > 0) {
        const ext = await resolverExterno(t, diag);
        if (ext?.url) {
          diag.passo = 'externo ok';
          console.log('[dc:beamcube] ✓ externo');
          // `efemero`: o endereço do browser é de uso único — não se mede (ver stream_probe.js).
          return [{ url: ext.url, kind: 'hls', quality: 'Auto', referer: ext.referer || REF, efemero: true, subtitles: await legendas }];
        }
      }
      // Nada: só a forma da resposta (nomes de campos), nunca o conteúdo — o /health é público.
      diag.passo = `sem sources ${forma(res.data)}${diag.extResumo ? ` ${diag.extResumo()}` : ''}`;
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
  stats: () => ({ ...stats, browser: navegador.estado() }),
};
