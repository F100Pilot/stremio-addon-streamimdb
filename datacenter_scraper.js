'use strict';
// As fontes de vídeo, só por HTTP.
//
// 1. VixSrc (vixsrc.to)  — extrai master m3u8 via token da página embed
// 2. Vidlink (vidlink.pro) — API que devolve um manifesto DASH
//
// Ambas usam TMDB id, por isso convertemos IMDb → TMDB primeiro.
const { web } = require('./net');
const { UA } = require('./config');
const { convertImdbToTmdb } = require('./tmdb');
const prefetch = require('./prefetch');
const { normalizeLang } = require('./langs');

const TIMEOUT = 10000;

// Extrai legendas do HTML embed do VixSrc. O player guarda-as num array JSON
// (ex.: "subtitles":[{"url":"...","lang":"English"}] ou playerjs tracks).
// Scan abrangente + log p/ diagnóstico do formato real.
// VTTs que NÃO são legendas (miniaturas/storyboard de pré-visualização).
const NOT_A_SUB_RE = /thumbnail|storyboard|sprite|preview|seek|chapters?/i;

function extractSubsFromHtml(html, baseUrl) {
  const subs = new Map();
  if (!html) return [];
  const add = (rawUrl, lang) => {
    let abs; try { abs = new URL(rawUrl.replace(/\\\//g, '/'), baseUrl).href; } catch { abs = rawUrl; }
    if (NOT_A_SUB_RE.test(abs)) return; // ignora thumbnails/storyboard .vtt
    if (!subs.has(abs)) subs.set(abs, { url: abs, lang: normalizeLang(lang) });
  };

  // 1. Objectos JSON com url + lang/label/language (vários formatos).
  const objRe = /\{[^{}]*?["']?(?:url|file|src)["']?\s*:\s*["']([^"']+\.(?:vtt|srt)[^"']*)["'][^{}]*?\}/gi;
  let m;
  while ((m = objRe.exec(html))) {
    const lang = m[0].match(/["']?(?:lang|language|label|name|srclang)["']?\s*:\s*["']([^"']+)["']/i)?.[1];
    add(m[1], lang);
  }

  // 2. Fallback: quaisquer URLs .vtt/.srt soltas no HTML.
  const urlRe = /["'(]((?:https?:)?\/\/[^"'()\s]+\.(?:vtt|srt)(?:\?[^"'()\s]*)?)["')]/gi;
  while ((m = urlRe.exec(html))) add(m[1], null);

  const out = [...subs.values()];
  if (out.length) console.log(`[dc:vixsrc] ${out.length} legenda(s) extraída(s) do embed`);
  return out;
}

// Detecta a qualidade máxima do master a partir de RESOLUTION=WxH
// (#EXT-X-STREAM-INF). Devolve um rótulo tipo "1080p"/"4K", ou null se
// o master não tiver variantes com RESOLUTION (ex.: playlist única).
const RES_THRESHOLDS = [[2160, '4K'], [1440, '1440p'], [1080, '1080p'], [720, '720p'], [480, '480p']];
const heightLabel = h => (RES_THRESHOLDS.find(([min]) => h >= min) || [0, `${h}p`])[1];
function detectQuality(m3u8) {
  const h = Math.max(0, ...[...m3u8.matchAll(/RESOLUTION=\d+x(\d+)/gi)].map(m => +m[1]));
  return h ? heightLabel(h) : null;
}

// Busca o master m3u8 uma única vez → qualidade (RESOLUTION) + faixas
// #EXT-X-MEDIA:TYPE=SUBTITLES → { quality, subtitles: [{url, lang}] }.
async function masterInfo(masterUrl, referer) {
  try {
    const res = await web.get(masterUrl, {
      headers: { 'User-Agent': UA, ...(referer ? { Referer: referer } : {}) },
      timeout: TIMEOUT, responseType: 'text', maxRedirects: 5, validateStatus: s => s < 500,
    });
    const body = typeof res.data === 'string' ? res.data : '';
    if (res.status !== 200 || !body.includes('#EXTM3U')) {
      return { ok: false, status: res.status, quality: null, subtitles: [], body: '',
        why: body.slice(0, 120).replace(/\s+/g, ' '), server: res.headers && res.headers.server };
    }
    const quality = detectQuality(body);
    const subtitles = [];
    if (body.includes('#EXT-X-MEDIA')) {
      for (const line of body.split('\n')) {
        const t = line.trim();
        if (!/^#EXT-X-MEDIA:.*TYPE=SUBTITLES/i.test(t)) continue;
        const uri = t.match(/URI="([^"]+)"/)?.[1];
        if (!uri) continue;
        const name = t.match(/NAME="([^"]+)"/i)?.[1];
        const langAttr = t.match(/LANGUAGE="([^"]+)"/i)?.[1];
        let abs; try { abs = new URL(uri, masterUrl).href; } catch { abs = uri; }
        subtitles.push({ url: abs, lang: normalizeLang(langAttr || name), name: name || null });
      }
      if (subtitles.length) console.log(`[dc:vixsrc] ${subtitles.length} legenda(s) no master m3u8`);
    }
    // O play pede este mesmo master a seguir: fica pronto no /hls (5 min, como a lista).
    prefetch.putManifest(masterUrl, body, res.request?.res?.responseUrl, 5 * 60 * 1000);
    return { ok: true, status: 200, quality, subtitles, body };
  } catch (e) { console.log('[dc:vixsrc] masterInfo erro:', e.message); return { ok: false, status: e.code || 'erro', quality: null, subtitles: [], body: '' }; }
}

// ── VixSrc ─────────────────────────────────────────────────────────────────
const VIX_BASE = 'https://vixsrc.to';
const VIX_HEADERS = {
  'User-Agent': UA,
  'Accept': 'application/json, text/javascript, */*; q=0.01',
  'Accept-Language': 'en-US,en;q=0.9',
  'Referer': VIX_BASE,
  'Origin': VIX_BASE,
};

// Formas de pedir o master, por ordem de preferência. A 1.ª é a do leitor do
// site: TODOS os `params` da página (token, expires, asn, …) e `h=1` só quando
// a página diz `canPlayFHD = true`. As outras são as que já funcionaram noutras
// alturas — a VixSrc muda isto de vez em quando e um 403 no master deixava a
// fonte morta sem ninguém dar por isso (Dez/2026: 1308 falhas em 41h).
const VIX_FORMS = [
  { nome: 'leitor',          fhd: 'page',   lang: true,  ref: 'embed' },
  { nome: 'leitor sem lang', fhd: 'page',   lang: false, ref: 'embed' },
  { nome: 'h=1 sempre',      fhd: 'always', lang: true,  ref: 'site' },
  { nome: 'sem h',           fhd: 'never',  lang: true,  ref: 'site' },
];
const VIX_RETRY_ALL_MS = 10 * 60 * 1000;
let vixForm = 0;            // última forma que funcionou
let vixAllFailedAt = 0;     // para não insistir com todas em cada título
let vixDiag = null;         // resumo da última tentativa (sem tokens) → /health

function parseVixPage(html) {
  const bloco = html.match(/masterPlaylist\s*=\s*\{[\s\S]*?params\s*:\s*\{([\s\S]*?)\}/)?.[1] || '';
  const params = {};
  for (const m of bloco.matchAll(/["']?([\w-]+)["']?\s*:\s*["']([^"']*)["']/g)) params[m[1]] = m[2];
  // Rede de segurança: a extracção antiga, se o bloco mudar de forma.
  if (!params.token)   params.token   = html.match(/token["']\s*:\s*["']([^"']+)/)?.[1];
  if (!params.expires) params.expires = html.match(/expires["']\s*:\s*["']([^"']+)/)?.[1];
  return {
    params,
    playlist: html.match(/url\s*:\s*["']([^"']+)/)?.[1],
    fhd: /canPlayFHD\s*=\s*true/.test(html),
  };
}

function vixMasterUrl(page, form, lang) {
  const u = new URL(page.playlist);
  for (const [k, v] of Object.entries(page.params)) if (v) u.searchParams.set(k, v);
  if (form.fhd === 'always' || (form.fhd === 'page' && page.fhd)) u.searchParams.set('h', '1');
  if (form.lang) u.searchParams.set('lang', lang);
  return u.toString();
}

// Pede o master até uma forma dar um manifesto → { masterUrl, referer, info } ou null.
async function openVixMaster(page, embedUrl, lang) {
  const insistir = Date.now() - vixAllFailedAt > VIX_RETRY_ALL_MS;
  const ordem = [vixForm, ...VIX_FORMS.keys()].filter((v, i, a) => a.indexOf(v) === i);
  const tentativas = [];
  const vistos = new Set();
  for (const i of insistir ? ordem : ordem.slice(0, 1)) {
    const form = VIX_FORMS[i];
    const masterUrl = vixMasterUrl(page, form, lang);
    const referer = form.ref === 'embed' ? embedUrl : VIX_BASE + '/';
    if (vistos.has(masterUrl + referer)) continue;
    vistos.add(masterUrl + referer);
    const info = await masterInfo(masterUrl, referer);
    tentativas.push({ forma: form.nome, status: info.status, ...(info.ok ? {} : { corpo: info.why, server: info.server }) });
    if (info.ok) {
      vixForm = i; vixAllFailedAt = 0;
      vixDiag = { ok: true, at: new Date().toISOString(), qualidade: info.quality, fhd: page.fhd, params: Object.keys(page.params), tentativas };
      return { masterUrl, referer, info };
    }
  }
  if (insistir) {
    vixAllFailedAt = Date.now();
    vixDiag = {
      ok: false, at: new Date().toISOString(), fhd: page.fhd,
      params: Object.entries(page.params).map(([k, v]) => (v ? k : `${k}(vazio)`)),
      noUrl: [...new URL(page.playlist).searchParams.keys()], tentativas,
    };
    console.log('[dc:vixsrc] ✗ nenhuma forma do master funcionou:', JSON.stringify(tentativas));
  }
  return null;
}

async function tryVixsrc(tmdbId, type, season, episode) {
  const apiUrl = type === 'series'
    ? `${VIX_BASE}/api/tv/${tmdbId}/${season}/${episode}`
    : `${VIX_BASE}/api/movie/${tmdbId}`;

  try {
    // Passo 1: API → { src: "/embed/..." }
    const api = await web.get(apiUrl, { headers: VIX_HEADERS, timeout: TIMEOUT, validateStatus: s => s < 500 });
    if (api.status !== 200 || !api.data || !api.data.src) {
      console.log('[dc:vixsrc] sem src na API');
      return null;
    }

    // Passo 2: página embed (HTML)
    const embed = await web.get(VIX_BASE + api.data.src, {
      headers: { ...VIX_HEADERS, Accept: 'text/html,application/xhtml+xml,*/*' },
      timeout: TIMEOUT, responseType: 'text', validateStatus: s => s < 500,
    });
    if (embed.status !== 200) { console.log('[dc:vixsrc] embed HTTP', embed.status); return null; }
    const html = typeof embed.data === 'string' ? embed.data : '';

    // Passo 3: parâmetros da página (token, expires, …) e URL do playlist
    const page = parseVixPage(html);
    if (!page.params.token || !page.params.expires || !page.playlist) { console.log('[dc:vixsrc] token/playlist não encontrados'); return null; }
    if (parseInt(page.params.expires, 10) * 1000 - 60000 < Date.now()) { console.log('[dc:vixsrc] token expirado'); return null; }

    // Passo 4: master
    // `lang` pede à VixSrc a versão na língua indicada. A VixSrc é uma fonte
    // italiana e por defeito serve o áudio italiano — daí toda a ginástica de
    // DEFAULT/reordenação em rewriteManifest. Pedir lang=en à cabeça resolve o
    // problema na origem (a reescrita fica como rede de segurança).
    // Configurável por VIXSRC_LANG.
    const aberto = await openVixMaster(page, VIX_BASE + api.data.src, process.env.VIXSRC_LANG || 'en');
    // Sem master não há vídeo: não se mostra uma entrada que nunca vai tocar.
    if (!aberto) { console.log('[dc:vixsrc] master recusado — fonte fora da lista'); return null; }
    const { masterUrl, referer: masterRef, info } = aberto;
    console.log(`[dc:vixsrc] ✓ master: ${masterUrl.substring(0, 70)}...`);

    // Legendas: tenta o HTML embed e, se nada, o master m3u8 (#EXT-X-MEDIA).
    let subtitles = extractSubsFromHtml(html, VIX_BASE);
    if (!subtitles.length) subtitles = info.subtitles;
    subtitles = subtitles.map(s => ({ ...s, referer: VIX_BASE + '/' }));
    if (!subtitles.length) console.log('[dc:vixsrc] sem legendas (nem embed nem master) — fonte pode não ter');

    // masterBody: o scraper lê dele as línguas do áudio sem voltar a pedir o
    // master ao vixsrc.to (que anda lento: o 2.º pedido custava 4s+).
    return [{ url: masterUrl, quality: info.quality || 'Auto', referer: masterRef, subtitles, masterBody: info.body }];
  } catch (e) {
    console.log(`[dc:vixsrc] erro: ${e.message}`);
    return null;
  }
}

// ── Vidlink ────────────────────────────────────────────────────────────────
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
  const sc = Buffer.from(cookie[1], 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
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

const vidStats = { alturas: {}, ultima: null };   // → /health: que resoluções dá

// A resposta traz um vídeo principal e, às vezes, `alternates`. Lê-se o manifesto
// de cada um: a resolução é a verdadeira (e não "Auto"), fica o melhor, e um que a
// CDN recuse não vai para a lista. O manifesto lido fica pronto para o play.
// Os ficheiros .mp4 (`qualities`) não contam: a CDN recusa-os a toda a gente.
async function bestVidlink(stream) {
  if (!stream) return null;
  const todos = [
    { type: stream.deliveryType, playlist: stream.playlist, headers: stream.playlistHeaders, requiresProxy: stream.requiresProxy },
    ...Object.values(stream.alternates || {}),
  ].filter(c => c && typeof c.playlist === 'string');
  const lidos = await Promise.all(todos.slice(0, 5).map(async c => {
    const kind = c.type === 'dash' ? 'dash' : 'hls';
    const url = c.requiresProxy !== true ? c.playlist : (kind === 'dash' ? vidlinkDashUrl : vidlinkHlsUrl)(c.playlist, c.headers);
    if (!url) return null;
    try {
      const m = await web.get(url, {
        headers: { 'User-Agent': UA, Referer: VIDLINK_REF + '/', Origin: VIDLINK_REF },
        timeout: 8000, responseType: 'text', transformResponse: x => x, validateStatus: () => true,
      });
      const body = String(m.data || '');
      if (m.status !== 200 || !/<MPD|#EXTM3U/.test(body)) return { kind, status: m.status };
      const h = Math.max(0, ...[...body.matchAll(/\bheight="(\d+)"|RESOLUTION=\d+x(\d+)/gi)].map(x => +(x[1] || x[2])))
        // HLS sem master não traz resolução; o nome do ficheiro sim ("…-0-0-480-956/").
        || +(/[-_](360|480|720|1080|2160)[-_]/.exec(c.playlist)?.[1] || 0);
      prefetch.putManifest(url, body, m.request?.res?.responseUrl, 5 * 60 * 1000);
      return { kind, status: 200, url, h };
    } catch (e) {
      return { kind, status: e.code || 'erro', url, h: 0 };   // lento não é recusado: fica como "Auto"
    }
  }));
  const bons = lidos.filter(c => c && c.url).sort((a, b) => b.h - a.h);
  vidStats.ultima = {
    formato: stream.deliveryType, lidos: lidos.map(c => c && `${c.kind} ${c.status} ${c.h || ''}`.trim()),
    ficheiros: Object.keys(stream.qualities || {}).join('/'),
  };
  const best = bons[0];
  const rotulo = !best ? 'nenhum' : best.h ? `${best.h}p` : 'desconhecida';
  vidStats.alturas[rotulo] = (vidStats.alturas[rotulo] || 0) + 1;
  return best ? { url: best.url, kind: best.kind, quality: best.h ? heightLabel(best.h) : 'Auto' } : null;
}

async function tryVidlink(tmdbId, type, season, episode) {
  try {
    // Passo 1: encriptar o TMDB id
    const enc = await web.get(
      `https://enc-dec.app/api/enc-vidlink?text=${encodeURIComponent(String(tmdbId))}`,
      { timeout: 15000, validateStatus: s => s < 500 },
    );
    const encoded = enc.data && enc.data.result;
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
    const res = await web.get(apiUrl, {
      headers: { 'User-Agent': UA, Referer: pageRef, 'x-playback-environment': process.env.VIDLINK_PLAYBACK_ENV || 'dash-hevc' },
      // A API do Vidlink chega a passar dos 15s. A lista não espera por ela
      // (ver VIDLINK_SOFT_MS): isto só limita o trabalho em segundo plano, cujo
      // resultado fica guardado para a próxima abertura do título.
      timeout: parseInt(process.env.VIDLINK_TIMEOUT_MS, 10) || 30000, validateStatus: s => s < 500,
    });
    const stream = res.data && res.data.stream;
    const best = await bestVidlink(stream);
    if (!best) {
      console.log('[dc:vidlink] sem vídeo que sirva — resposta:', JSON.stringify(res.data).slice(0, 160));
      return null;
    }
    console.log(`[dc:vidlink] ✓ ${best.kind} ${best.quality}: ${best.url.substring(0, 70)}...`);
    return [{ ...best, referer: VIDLINK_REF + '/', subtitles: vidlinkCaptions(stream) }];
  } catch (e) {
    console.log(`[dc:vidlink] erro: ${e.message}`);
    return null;
  }
}

// ── Orquestração ─────────────────────────────────────────────────────────────
const VIDLINK_SOFT_MS = parseInt(process.env.VIDLINK_SOFT_MS, 10) || 2000;

// Procuras de UMA fonte, feitas ou a decorrer: "id|fonte" → { p, until }. Serve a
// lista (o Vidlink que chegou tarde), o play de uma entrada ainda por resolver e a
// renovação de endereços guardados. Os leitores repetem o pedido várias vezes
// seguidas: respondem todos com a mesma procura.
const SOURCES = { VixSrc: tryVixsrc, Vidlink: tryVidlink };
const searches = new Map();
function search(id, source, tmdbId, ttl) {
  const key = `${id}|${source}`;
  for (const [k, e] of searches) if (e.until < Date.now()) searches.delete(k);
  let e = searches.get(key);
  if (!e) {
    const [, season, episode] = id.split(':');
    e = { until: Date.now() + ttl };
    e.p = SOURCES[source](tmdbId, season ? 'series' : 'movie', season, episode)
      .then(r => (r && r[0]) || null).catch(() => null)
      .then(r => { if (!r) e.until = Math.min(e.until, Date.now() + 60 * 1000); return r; });
    searches.set(key, e);
  }
  return e.p;
}

async function fetchFromDatacenterSources(imdbId, type, season, episode) {
  const tmdb = await convertImdbToTmdb(imdbId);
  if (!tmdb) { console.log('[dc] falha ao converter IMDb → TMDB (TMDB_API_KEY?)'); return null; }
  const tmdbId = tmdb.id;
  console.log(`[dc] IMDb ${imdbId} → TMDB ${tmdbId}`);

  // Tenta TODAS as fontes e devolve todas as que resolverem, em vez de parar
  // na primeira. Nem todas têm as mesmas faixas de áudio — a VixSrc é italiana
  // e há títulos em que só traz italiano/alemão. Dando as duas opções ao
  // Stremio, o utilizador escolhe a que tem a língua que quer.
  //
  // A API do Vidlink chega a demorar 10s+. Não se segura a lista por ela: depois
  // da VixSrc responder espera-se no máximo VIDLINK_SOFT_MS. Se não chegar, a
  // entrada aparece na mesma, por resolver (`pending`), e é o play que espera pela
  // procura já a decorrer. Só falta na lista quando respondeu que não tem o título.
  const id = type === 'series' ? `${imdbId}:${season}:${episode}` : imdbId;
  const vidP = search(id, 'Vidlink', tmdbId, 10 * 60 * 1000);
  let vid;
  vidP.then(r => { vid = r; });

  const vix = await tryVixsrc(tmdbId, type, season, episode).catch(e => { console.log('[dc:vixsrc] erro:', e.message); return null; });
  if (vix && vix.length) {
    await Promise.race([vidP, new Promise(r => { const t = setTimeout(r, VIDLINK_SOFT_MS); if (t.unref) t.unref(); })]);
  } else {
    await vidP;   // sem VixSrc, o Vidlink é tudo o que há: espera-se por ele
  }
  const partial = vid === undefined;
  if (partial) vid = { url: '', kind: 'dash', quality: '⏳', referer: VIDLINK_REF + '/', pending: true };

  const streams = [
    ...(vix || []).map(s => ({ ...s, source: 'VixSrc' })),
    ...(vid ? [{ ...vid, source: 'Vidlink' }] : []),
  ];

  if (!streams.length) return null;
  console.log(`[dc] ${streams.length} stream(s): ${streams.map(s => s.source).join(', ')}${partial ? ' (Vidlink a caminho)' : ''}`);
  if (partial) streams.partial = true;
  return streams;
}

// Procura UMA fonte de um título: para um endereço guardado que já não serve, ou
// para uma entrada que foi para a lista por resolver. `badUrl` é o que falhou.
async function renewSource(id, source, badUrl) {
  const m = /^(tt\d+)(?::\d+:\d+)?$/.exec(id || '');
  if (!m || !Object.hasOwn(SOURCES, source)) return null;
  const tmdb = await convertImdbToTmdb(m[1]).catch(() => null);
  if (!tmdb) return null;
  const r = await search(id, source, tmdb.id, 60 * 1000);
  if (!r || r.url !== badUrl) return r;
  searches.delete(`${id}|${source}`);   // o que estava guardado é o próprio que falhou
  return search(id, source, tmdb.id, 60 * 1000);
}

// Teste ponta-a-ponta (até ao master) para o health check.
async function checkVixsrc(tmdbId) {
  const r = await tryVixsrc(tmdbId, 'movie', null, null);
  return { ok: !!(r && r.length), diag: vixDiag };
}
async function checkVidlink(tmdbId) {
  const r = await tryVidlink(tmdbId, 'movie', null, null);
  return { ok: !!(r && r.length) };
}

module.exports = { fetchFromDatacenterSources, renewSource, checkVixsrc, checkVidlink, detectQuality, vidlinkStats: () => vidStats };
