'use strict';
// Próximo episódio preparado antes de o actual acabar.
//
// Ao servir um episódio guardam-se os nomes dos segmentos dos últimos minutos.
// Quando o leitor pede um deles, o servidor resolve o episódio seguinte (fontes,
// legendas, manifestos, chave e 1.os segmentos): ao passar para ele já está tudo
// aqui. É só tráfego CDN → servidor, não gasta upload. NEXT_EPISODE=off desliga.
const scraper = require('./scraper');
const sources = require('./providers');
const prefetch = require('./prefetch');

const ENABLED  = process.env.NEXT_EPISODE !== 'off';
const LEAD_S   = 180;                // quantos segundos antes do fim
const KEEP_MS  = 10 * 60 * 1000;     // quanto tempo o preparado fica pronto
const MAX_TAIL = 20000;              // segmentos finais guardados (~200 episódios)
const MAX_BUSY = 4;                  // com o servidor ocupado, quem pediu está primeiro

const tail  = new Map();   // "host/caminho" do segmento → id do episódio a que pertence
const ready = new Map();   // id de origem ou preparado → validade
const stats = { preparados: 0, usados: 0, semSeguinte: 0, falhas: 0 };   // → /health

const isEpisode = id => /^tt\d+:\d+:\d+$/.test(id || '');
const keyOf = url => { const u = new URL(url); return u.host + u.pathname; };
const leadFor = total => Math.min(LEAD_S, total / 4);

function remember(url, id) {
  try {
    const k = keyOf(url);
    tail.delete(k); tail.set(k, id);
    if (tail.size > MAX_TAIL) tail.delete(tail.keys().next().value);
  } catch { /* URL inválido */ }
}

// Playlist HLS de vídeo ou áudio (com #EXTINF).
function watchHls(body, base, id) {
  if (!ENABLED || !isEpisode(id) || !body.includes('#EXT-X-ENDLIST')) return;
  const segs = [];
  let dur = 0;
  for (const l of body.split('\n')) {
    const t = l.trim();
    if (t.startsWith('#EXTINF:')) dur = parseFloat(t.slice(8)) || 0;
    else if (t && !t.startsWith('#')) segs.push({ t, dur });
  }
  let left = leadFor(segs.reduce((n, s) => n + s.dur, 0));
  for (let i = segs.length - 1; i >= 0 && left > 0; i--) {
    left -= segs[i].dur;
    try { remember(new URL(segs[i].t, base).href, id); } catch { /* ignora */ }
  }
}

// Manifesto DASH: os segmentos são numerados a partir de um molde.
function watchDash(xml, base, id) {
  if (!ENABLED || !isEpisode(id)) return;
  const d = /mediaPresentationDuration="PT(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?"/.exec(xml);
  const total = d ? (+d[1] || 0) * 3600 + (+d[2] || 0) * 60 + (+d[3] || 0) : 0;
  if (!total) return;
  let rep = null;
  for (const [tpl, tag] of xml.matchAll(/<(Representation|SegmentTemplate)\b[^<>]*>/g)) {   // tag a tag: o XML é de terceiros
    if (tag === 'Representation') { rep = /\bid="([^"]+)"/.exec(tpl)?.[1]; continue; }
    if (!rep) continue;
    const attr = k => new RegExp(`\\b${k}="([^"]+)"`).exec(tpl)?.[1];
    const each = +attr('duration') / (+attr('timescale') || 1), media = attr('media');
    if (!(each >= 0.5) || !media) continue;
    const first = +(attr('startNumber') || 1), last = first + Math.ceil(total / each) - 1;
    for (let n = last; n >= first && n > last - leadFor(total) / each; n--) {
      const path = media.split('?')[0].replace('$RepresentationID$', () => rep)
        .replace(/\$Number(?:%0(\d+)d)?\$/, (_, w) => String(n).padStart(+w || 1, '0'));
      try { remember(new URL(path, base).href, id); } catch { /* ignora */ }
    }
  }
}

// O leitor pediu este segmento: se for dos últimos, prepara-se o seguinte.
function onSegment(url, io) {
  const id = tail.size ? tail.get(keyOf(url)) : null;
  if (!id) return;
  const now = Date.now();
  for (const [k, until] of ready) if (until < now) ready.delete(k);
  if (ready.has(`de ${id}`) || scraper.getStatus().activeScrapes >= MAX_BUSY) return;
  ready.set(`de ${id}`, now + KEEP_MS);
  prepareNext(id, io).catch(e => { stats.falhas++; console.log('[seguinte] falhou:', e.message); });
}

async function prepareNext(id, io) {
  const [tt, s, e] = id.split(':');
  // O seguinte, ou o 1.º da temporada a seguir se este era o último.
  for (const [ns, ne] of [[+s, +e + 1], [+s + 1, 1]]) {
    const next = `${tt}:${ns}:${ne}`;
    // Aqui há tempo: espera-se pelas fontes lentas, para a lista sair completa.
    await Promise.all(sources.all().filter(p => p.softMs).map(p => sources.renewSource(next, p.name, '')));
    const r = await scraper.fetchVideoSource(tt, 'series', String(ns), String(ne));
    if (!r?.streams?.length) continue;
    scraper.keepCached(tt, 'series', ns, ne, KEEP_MS);
    ready.set(next, Date.now() + KEEP_MS);
    for (const x of r.streams) {
      if (!x.url) continue;
      const m = await prefetch.takeManifest(x.url) || await io.manifest(x.url, x.referer).catch(() => null);
      if (m?.status !== 200) continue;
      prefetch.putManifest(x.url, m.data, m.finalUrl, KEEP_MS);
      if (x.kind !== 'dash') prefetch.onManifestServed(m.data, m.finalUrl, x.referer || '', 0, io, KEEP_MS);
    }
    stats.preparados++;
    return;
  }
  stats.semSeguinte++;
}

// Um play de `id`: conta-se se já estava preparado.
function onPlay(id) {
  if (ready.get(id) > Date.now()) { stats.usados++; ready.delete(id); }
}

module.exports = { watchHls, watchDash, onSegment, onPlay, nextStats: () => ({ ...stats }) };
