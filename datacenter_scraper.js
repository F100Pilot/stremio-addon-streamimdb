'use strict';
// Fontes que funcionam a partir de IPs de datacenter (Vercel) — só axios,
// sem browser/Puppeteer. Ao contrário do streamimdb.me/Cloudflare Turnstile,
// estas não bloqueiam pedidos server-side.
//
// 1. VixSrc (vixsrc.to)  — extrai master m3u8 via token da página embed
// 2. Vidlink (vidlink.pro) — API que devolve playlist directa
//
// Ambas usam TMDB id, por isso convertemos IMDb → TMDB primeiro.
const axios = require('axios');
const { convertImdbToTmdb } = require('./tmdb');
const prefetch = require('./prefetch');

const TIMEOUT = 10000;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36';

// ── Legendas ─────────────────────────────────────────────────────────────────
const LANG_MAP = {
  english: 'en', portuguese: 'pt', 'portuguese (brazil)': 'pt-BR', 'brazilian portuguese': 'pt-BR',
  brazilian: 'pt-BR', spanish: 'es', 'spanish (latin america)': 'es-419', french: 'fr',
  german: 'de', italian: 'it', dutch: 'nl', russian: 'ru', arabic: 'ar', turkish: 'tr',
  polish: 'pl', romanian: 'ro', japanese: 'ja', korean: 'ko', chinese: 'zh', hindi: 'hi',
};
// ISO 639-2 (códigos de 3 letras do m3u8 do VixSrc) → ISO 639-1.
const ISO3 = {
  eng: 'en', por: 'pt', spa: 'es', fre: 'fr', fra: 'fr', ger: 'de', deu: 'de',
  ita: 'it', dut: 'nl', nld: 'nl', rus: 'ru', ara: 'ar', tur: 'tr', pol: 'pl',
  rum: 'ro', ron: 'ro', jpn: 'ja', kor: 'ko', chi: 'zh', zho: 'zh', hin: 'hi',
  cze: 'cs', ces: 'cs', dan: 'da', gre: 'el', ell: 'el', fin: 'fi', hun: 'hu',
  nor: 'no', swe: 'sv',
};
function normalizeLang(raw) {
  if (!raw) return null;
  const s = String(raw).trim().toLowerCase().replace(/^forced-/, '');
  if (ISO3[s]) return ISO3[s];
  if (LANG_MAP[s]) return LANG_MAP[s];
  if (/^[a-z]{2}(-[a-z0-9]{2,4})?$/i.test(s)) return s;
  for (const [name, code] of Object.entries(LANG_MAP)) if (s.includes(name)) return code;
  return s || null;
}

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
function detectQuality(m3u8) {
  let maxH = 0;
  for (const line of m3u8.split('\n')) {
    const m = line.match(/RESOLUTION=\d+x(\d+)/i);
    if (m) maxH = Math.max(maxH, parseInt(m[1], 10));
  }
  if (!maxH) return null;
  for (const [min, label] of RES_THRESHOLDS) if (maxH >= min) return label;
  return `${maxH}p`;
}

// Busca o master m3u8 uma única vez → qualidade (RESOLUTION) + faixas
// #EXT-X-MEDIA:TYPE=SUBTITLES → { quality, subtitles: [{url, lang}] }.
async function masterInfo(masterUrl, referer) {
  try {
    const res = await axios.get(masterUrl, {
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
    const api = await axios.get(apiUrl, { headers: VIX_HEADERS, timeout: TIMEOUT, validateStatus: s => s < 500 });
    if (api.status !== 200 || !api.data || !api.data.src) {
      console.log('[dc:vixsrc] sem src na API');
      return null;
    }

    // Passo 2: página embed (HTML)
    const embed = await axios.get(VIX_BASE + api.data.src, {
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

    // proxyable:true — na branch Server (Proxmox, IP residencial de casa) é o
    // nosso proxy que tem o IP "bom"; o cliente Stremio pode estar nalgum lado
    // com IP problemático (datacenter, VPN/Tailscale, hotel). Faz mais sentido
    // que o nosso servidor busque a CDN e sirva o cliente via /hls.
    // (Nota: se isto for usado num deploy datacenter — ex. Vercel — o inverso
    // é que se aplica: aí proxyable:false é a escolha certa.)
    // masterBody: o scraper lê dele as línguas do áudio sem voltar a pedir o
    // master ao vixsrc.to (que anda lento: o 2.º pedido custava 4s+).
    return [{ url: masterUrl, quality: info.quality || 'Auto', proxyable: true, referer: masterRef, subtitles, masterBody: info.body }];
  } catch (e) {
    console.log(`[dc:vixsrc] erro: ${e.message}`);
    return null;
  }
}

// ── Vidlink ────────────────────────────────────────────────────────────────
const VIDLINK_REF = 'https://vidlink.pro';

// Ficheiros marcados `requiresProxy:true`: o leitor do site NÃO os pede à CDN
// (que responde 429 a quem vem de fora) — passa-os pelo proxy do Vidlink.
// Réplica de `m(l, base, "mp", e => o.has(e))` do leitor (chunk 3922-*.js):
//   {base}/mp{pathname}?{só auth/expires/hash/key/sign/t/token}&headers={json ordenado}&host={origin}
// O proxy por omissão é o que o leitor usa; VIDLINK_PROXY permite trocá-lo.
const VIDLINK_PROXY = (process.env.VIDLINK_PROXY || 'https://surge.flooderrr.store').replace(/\/+$/, '');
const VIDLINK_KEEP = new Set(['auth', 'expires', 'hash', 'key', 'sign', 't', 'token']);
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

function vidlinkProxyUrl(fileUrl, headers) {
  let u;
  try { u = new URL(fileUrl); } catch { return null; }
  const key = kv => { const k = kv.split('=')[0]; try { return decodeURIComponent(k.replace(/\+/g, ' ')).toLowerCase(); } catch { return k.toLowerCase(); } };
  const pairs = u.search.slice(1).split('&').filter(Boolean);
  if (pairs.some(kv => ['headers', 'host'].includes(key(kv)))) return null;
  const kept = pairs.filter(kv => VIDLINK_KEEP.has(key(kv)));
  const h = headers && typeof headers === 'object' ? headers : {};
  const hdrJson = JSON.stringify(Object.fromEntries(Object.entries(h).sort(([a], [b]) => a.localeCompare(b))));
  const extra = [['headers', hdrJson], ['host', u.origin]].map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
  return `${VIDLINK_PROXY}/mp${u.pathname}?${[kept.join('&'), extra].filter(Boolean).join('&')}`;
}

// O Vidlink dá a língua por extenso e no próprio idioma ("português").
const NATIVE_LANG = {
  'português': 'pt', 'português (br)': 'pt-br', 'français': 'fr', 'español': 'es', 'deutsch': 'de',
  'italiano': 'it', 'русский': 'ru', '中文': 'zh', '日本語': 'ja', '한국어': 'ko', 'हिन्दी': 'hi',
  'বাংলা': 'ben', 'اَلْعَرَبِيَّةُ': 'ar', 'العربية': 'ar', 'اُردُو': 'urd', 'ਪੰਜਾਬੀ': 'pan',
  'indonesian': 'id', 'malay': 'ms', 'filipino': 'fil', 'kiswahili': 'swa', 'türkçe': 'tr', 'tiếng việt': 'vi',
};
// Legendas do próprio Vidlink (`stream.captions`): são as do ficheiro que está a
// tocar, logo em sincronia. Aceita lista ou mapa, com os nomes de campo usuais.
const captionLang = raw => NATIVE_LANG[String(raw || '').trim().toLowerCase()] || normalizeLang(raw);
function vidlinkCaptions(stream) {
  const raw = stream && stream.captions;
  const lista = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? Object.values(raw) : [];
  const vistos = new Set();
  const out = [];
  for (const c of lista) {
    const url = c && (c.url || c.file || c.src);
    if (!/^https?:/.test(url || '') || vistos.has(url)) continue;
    vistos.add(url);
    out.push({ url, lang: captionLang(c.language || c.lang || c.label), referer: VIDLINK_REF + '/' });
  }
  console.log(`[dc:vidlink] ${out.length} legenda(s) própria(s)`);
  return out;
}

async function tryVidlink(tmdbId, type, season, episode) {
  try {
    // Passo 1: encriptar o TMDB id
    const enc = await axios.get(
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
    const res = await axios.get(apiUrl, {
      headers: { 'User-Agent': UA, Referer: pageRef, 'x-playback-environment': process.env.VIDLINK_PLAYBACK_ENV || 'dash-hevc' },
      // A API do Vidlink chega a passar dos 15s. A lista não espera por ela
      // (ver VIDLINK_SOFT_MS): isto só limita o trabalho em segundo plano, cujo
      // resultado fica guardado para a próxima abertura do título.
      timeout: parseInt(process.env.VIDLINK_TIMEOUT_MS, 10) || 30000, validateStatus: s => s < 500,
    });
    const stream = res.data && res.data.stream;
    const playlist = stream && stream.playlist;

    if (stream && stream.deliveryType === 'dash' && playlist) {
      const mpd = stream.requiresProxy === true ? vidlinkDashUrl(playlist, stream.playlistHeaders) : playlist;
      if (!mpd) { console.log('[dc:vidlink] DASH sem cookie para o proxy'); return null; }
      const q = playlist.match(/_(\d{3,4})_(?:h26[45]|hevc|avc)/i);
      const quality = q ? `${q[1]}p` : 'Auto';
      console.log(`[dc:vidlink] ✓ DASH ${quality}: ${mpd.substring(0, 70)}...`);
      return [{ url: mpd, quality, kind: 'dash', proxyable: true, referer: VIDLINK_REF + '/', subtitles: vidlinkCaptions(stream) }];
    }

    // Formato novo (Out/2026): em vez de `playlist` (HLS) vem `type:"file"` com
    // `qualities` — ficheiros .mp4 por resolução, servidos por uma CDN que
    // exige Referer (`requiresProxy`). Fica a melhor resolução; o ficheiro
    // passa pelo nosso proxy /file em vez do /hls.
    if (!playlist && stream && stream.qualities && typeof stream.qualities === 'object') {
      const opts = Object.entries(stream.qualities)
        .map(([q, v]) => ({ q: parseInt(q, 10),
          url: v && v.url && (v.requiresProxy === true ? vidlinkProxyUrl(v.url, v.headers) : v.url) }))
        .filter(o => o.url && /^https?:/.test(o.url) && o.q > 0)
        .sort((a, b) => b.q - a.q);
      if (!opts.length) { console.log('[dc:vidlink] qualities sem URL utilizável'); return null; }
      const best = opts[0];
      console.log(`[dc:vidlink] ✓ ficheiro ${best.q}p (${opts.map(o => o.q).join('/')}): ${best.url.substring(0, 70)}...`);
      return [{ url: best.url, quality: `${best.q}p`, kind: 'file', proxyable: true, referer: VIDLINK_REF + '/', subtitles: vidlinkCaptions(stream) }];
    }
    if (!playlist) {
      console.log('[dc:vidlink] sem playlist — resposta:', JSON.stringify(res.data).slice(0, 160));
      return null;
    }

    console.log(`[dc:vidlink] ✓ playlist: ${playlist.substring(0, 70)}...`);

    // Detecta a qualidade máxima (RESOLUTION) do master, se possível.
    let quality = 'Auto';
    try {
      const m = await axios.get(playlist, {
        headers: { 'User-Agent': UA, Referer: VIDLINK_REF },
        timeout: 8000, responseType: 'text', validateStatus: s => s < 500,
      });
      quality = detectQuality(typeof m.data === 'string' ? m.data : '') || 'Auto';
    } catch (_) { /* mantém 'Auto' */ }

    // proxyable:true — ver nota em tryVixsrc: na branch Server o nosso proxy
    // tem o IP residencial bom, por isso serve melhor de intermediário.
    return [{ url: playlist, quality, proxyable: true, referer: VIDLINK_REF + '/', subtitles: vidlinkCaptions(stream) }];
  } catch (e) {
    console.log(`[dc:vidlink] erro: ${e.message}`);
    return null;
  }
}

// ── Orquestração ─────────────────────────────────────────────────────────────
const VIDLINK_SOFT_MS = parseInt(process.env.VIDLINK_SOFT_MS, 10) || 2000;
const LATE_TTL = 10 * 60 * 1000;
const lateVidlink = new Map();   // resultados do Vidlink que chegaram depois da resposta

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
  // da VixSrc responder espera-se no máximo VIDLINK_SOFT_MS; se o Vidlink não
  // chegar, a resposta segue sem ele (marcada `partial`, para o scraper a
  // guardar pouco tempo) e o resultado dele, quando chegar, fica guardado aqui
  // para a próxima abertura do título — que já o traz sem espera.
  const key = `${tmdbId}:${type}:${season || ''}:${episode || ''}`;
  const memo = lateVidlink.get(key);
  const vidP = memo && Date.now() - memo.ts < LATE_TTL
    ? Promise.resolve(memo.streams)
    : tryVidlink(tmdbId, type, season, episode).catch(e => { console.log('[dc:vidlink] erro:', e.message); return null; });
  let vidDone = false, vid = null;
  vidP.then(r => { vidDone = true; vid = r; });

  const vix = await tryVixsrc(tmdbId, type, season, episode).catch(e => { console.log('[dc:vixsrc] erro:', e.message); return null; });
  if (vix && vix.length) {
    await Promise.race([vidP, new Promise(r => { const t = setTimeout(r, VIDLINK_SOFT_MS); if (t.unref) t.unref(); })]);
  } else {
    await vidP;   // sem VixSrc, o Vidlink é tudo o que há: espera-se por ele
  }
  let partial = false;
  if (!vidDone) {
    partial = true;
    console.log(`[dc:vidlink] lento — a lista segue sem ele; fica guardado para a próxima abertura`);
    vidP.then(r => { if (r && r.length) lateVidlink.set(key, { streams: r, ts: Date.now() }); });
  } else if (memo) {
    lateVidlink.delete(key);
  }

  const streams = [
    ...(vix || []).map(s => ({ ...s, source: 'VixSrc' })),
    ...(vid || []).map(s => ({ ...s, source: 'Vidlink' })),
  ];

  if (!streams.length) return null;
  console.log(`[dc] ${streams.length} stream(s): ${streams.map(s => s.source).join(', ')}${partial ? ' (Vidlink a caminho)' : ''}`);
  if (partial) streams.partial = true;
  return streams;
}

// Teste ponta-a-ponta (até ao master) para o health check.
async function checkVixsrc(tmdbId) {
  const r = await tryVixsrc(tmdbId, 'movie', null, null);
  return { ok: !!(r && r.length), diag: vixDiag };
}

module.exports = { vidlinkCaptions, fetchFromDatacenterSources, vidlinkProxyUrl, vidlinkDashUrl, checkVixsrc, parseVixPage, vixMasterUrl };
