'use strict';
// Pré-carregamento para o arranque do HLS.
//
// Ao carregar no play o leitor pede tudo em fila: master → variante → áudio →
// chave → 1.º segmento, cada passo à espera do anterior e com a latência da CDN
// (~0,5s) somada. Aqui, quando o master é servido, o servidor vai logo buscar o
// resto em paralelo; quando o leitor pede, já cá está ou vem a caminho.
//
// Só acontece com um play a sério (o master só é pedido aí), e só do lado
// CDN → servidor: não gasta upload de casa. PREFETCH=off desliga.
const ENABLED   = process.env.PREFETCH !== 'off';
const TTL_MS    = 60 * 1000;
const MAX_BYTES = 60 * 1024 * 1024;   // tecto de memória para segmentos
const MAX_SEG   = 6 * 1024 * 1024;

const manifests = new Map();   // url → { p, exp }   p → { status, data, finalUrl } | null
const media     = new Map();   // url → { p, exp, size }   p → { data, type } | null
let bytes = 0;
const stats = { manifestos: 0, segmentos: 0 };   // pedidos servidos daqui

function drop(url) {
  const e = media.get(url);
  if (e) { bytes -= e.size; media.delete(url); }
}
function purge() {
  const now = Date.now();
  for (const [k, e] of manifests) if (e.exp < now) manifests.delete(k);
  for (const [k, e] of media) if (e.exp < now) drop(k);
}

function putManifest(url, data, finalUrl, ttl = TTL_MS) {
  if (!ENABLED) return;
  purge();
  manifests.set(url, { p: Promise.resolve({ status: 200, data, finalUrl: finalUrl || url }), exp: Date.now() + ttl });
}

async function takeManifest(url) {
  const e = manifests.get(url);
  if (!e || e.exp < Date.now()) return null;
  const r = await e.p;
  if (r) stats.manifestos++;
  return r;
}
async function takeMedia(url) {
  const e = media.get(url);
  if (!e || e.exp < Date.now()) return null;
  const r = await e.p;
  if (r) stats.segmentos++;
  return r;
}

function warmManifest(url, ref, io, ttl) {
  const e = manifests.get(url);
  if (e && e.exp > Date.now()) return e.p;
  const p = io.manifest(url, ref)
    .then(r => (r && r.status === 200 && String(r.data).includes('#EXTM3U') ? r : null)).catch(() => null);
  manifests.set(url, { p, exp: Date.now() + ttl });
  return p;
}
function warmMedia(url, ref, io, ttl) {
  const e = media.get(url);
  if ((e && e.exp > Date.now()) || bytes > MAX_BYTES) return;
  drop(url);
  const entry = { p: null, exp: Date.now() + ttl, size: 0 };
  entry.p = io.media(url, ref, MAX_SEG).then(r => {
    if (media.get(url) === entry) { entry.size = r.data.length; bytes += entry.size; }
    return r;
  }).catch(() => { if (media.get(url) === entry) media.delete(url); return null; });
  media.set(url, entry);
}

const abs = (u, base) => { try { return new URL(u, base).href; } catch { return null; } };
function parseMedia(body, base) {
  const key = body.match(/#EXT-X-KEY:[^\n]*URI="([^"]+)"/)?.[1];
  const segs = [];
  for (const l of body.split('\n')) {
    const t = l.trim();
    if (t && !t.startsWith('#')) { const u = abs(t, base); if (u) segs.push(u); }
    if (segs.length >= 3) break;
  }
  return { key: key && abs(key, base), segs };
}

// Chamado depois de servir um manifesto. `body` é o ORIGINAL da CDN.
function onManifestServed(body, finalUrl, ref, max, io, ttl = TTL_MS) {
  if (!ENABLED) return;
  purge();
  if (!body.includes('#EXT-X-STREAM-INF')) {
    // O leitor escolheu esta variante: adianta os segmentos seguintes.
    if (!/#EXTINF/.test(body) || /\.(vtt|srt)(\?|\s)/i.test(body)) return;
    const { key, segs } = parseMedia(body, finalUrl);
    for (const u of [key, ...segs]) if (u) warmMedia(u, ref, io, ttl);
    return;
  }
  const lines = body.split('\n').map(l => l.trim());
  const variantes = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith('#EXT-X-STREAM-INF')) continue;
    const h = parseInt(lines[i].match(/RESOLUTION=\d+x(\d+)/i)?.[1], 10) || 0;
    if (lines[i + 1] && !lines[i + 1].startsWith('#') && (!max || h <= max)) variantes.push({ h, url: abs(lines[i + 1], finalUrl) });
  }
  const audios = lines.filter(l => /^#EXT-X-MEDIA:.*TYPE=AUDIO/i.test(l));
  const audio = (audios.find(l => /LANGUAGE="en/i.test(l)) || audios.find(l => /DEFAULT=YES/i.test(l)) || audios[0])?.match(/URI="([^"]+)"/)?.[1];
  const alvos = variantes.sort((a, b) => b.h - a.h).slice(0, 3).map(v => v.url);
  if (audio) alvos.push(abs(audio, finalUrl));
  for (const url of alvos.filter(Boolean)) {
    warmManifest(url, ref, io, ttl).then(r => {
      if (!r) return;
      const { key, segs } = parseMedia(String(r.data), r.finalUrl);
      for (const u of [key, segs[0]]) if (u) warmMedia(u, ref, io, ttl);
    });
  }
}

module.exports = { putManifest, takeManifest, takeMedia, onManifestServed, prefetchStats: () => ({ ...stats, emMemoriaKB: Math.round(bytes / 1024) }) };
