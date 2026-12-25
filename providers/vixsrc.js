'use strict';
// VixSrc (vixsrc.to): API → página embed → master HLS.
const { web } = require('../net');
const { UA } = require('../config');
const prefetch = require('../prefetch');
const { normalizeLang } = require('../langs');
const { detectQuality } = require('./quality');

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
  const tentativas = [], corpos = [];   // os corpos vão só para o log: o /health é público
  const vistos = new Set();
  for (const i of insistir ? ordem : ordem.slice(0, 1)) {
    const form = VIX_FORMS[i];
    const masterUrl = vixMasterUrl(page, form, lang);
    const referer = form.ref === 'embed' ? embedUrl : VIX_BASE + '/';
    if (vistos.has(masterUrl + referer)) continue;
    vistos.add(masterUrl + referer);
    const info = await masterInfo(masterUrl, referer);
    tentativas.push({ forma: form.nome, status: info.status, ...(info.ok ? {} : { server: info.server }) });
    if (!info.ok) corpos.push(info.why);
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
    console.log('[dc:vixsrc] ✗ nenhuma forma do master funcionou:', JSON.stringify(tentativas), corpos);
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

// Teste ponta-a-ponta para o health check. Até ao master: em Dez/2026 a API dava
// 200 com `src` enquanto o master dava 403 em todos os títulos.
async function check(tmdbId) {
  const ok = !!(await tryVixsrc(tmdbId, 'movie', null, null))?.length;
  const st = vixDiag && !vixDiag.ok ? vixDiag.tentativas.map(t => t.status).join('/') : 'sem resposta útil';
  return { ok, message: ok ? 'VixSrc OK' : `VixSrc: master recusado (${st})`, diag: vixDiag };
}

module.exports = {
  name: 'VixSrc',
  types: ['movie', 'series'],
  formats: ['hls'],
  resolve: t => tryVixsrc(t.tmdbId, t.type, t.season, t.episode),
  check,
};
