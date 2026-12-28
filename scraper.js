'use strict';
const { web, cdnHeaders } = require('./net');
const { convertImdbToTmdb } = require('./tmdb');
const { shortLang, toIso3 } = require('./langs');
const sources = require('./providers');
const { heightLabel, manifestHeight } = require('./providers/quality');
const { fetchExternalSubtitles } = require('./subtitles_os');
const { subtitleExists } = require('./sub_fetch');
const { probeStreams, orderStreams, probeStats } = require('./stream_probe');

// Lê o master m3u8 de cada stream, uma só vez, e anota:
//   - `audioLangs` — códigos ISO das faixas #EXT-X-MEDIA:TYPE=AUDIO
//   - `quality`    — resolução máxima, quando a fonte não a soube dizer
//
// Um master SEM faixas TYPE=AUDIO tem o áudio multiplexado no vídeo e a língua
// não é legível no manifesto. Nesses casos usa-se o idioma original do título
// (TMDB) como estimativa, marcada com `audioInferred` — o título mostra-a com
// asterisco para não a fazer passar por leitura directa. É uma estimativa boa
// para releases WEB-DL/BluRay originais, mas erra numa dobragem.
async function annotateStreams(streams, originalLanguage = null) {
  await Promise.all(streams.map(async s => {
    if (!s || s.audioLangs) return;
    s.audioLangs = [];
    // Ainda por resolver: não há nada para ler. Ficheiro MP4: não há manifesto para ler. DASH (Vidlink): o manifesto vem de um proxy lento (até 20s) e o áudio vem
    // com lang="und" — lê-lo só atrasava a lista sem dizer nada. Fica a
    // estimativa do TMDB, como nos outros streams sem língua legível.
    if (s.pending || s.kind === 'dash' || s.kind === 'file') {
      if (originalLanguage) { s.audioLangs = [originalLanguage]; s.audioInferred = true; }
      return;
    }
    try {
      // Reutiliza o master que a fonte já descarregou, se houver.
      let body = typeof s.masterBody === 'string' ? s.masterBody : null;
      delete s.masterBody;   // não fica na cache
      if (body === null) {
        const res = await web.get(s.url, {
          headers: cdnHeaders(s.referer), timeout: 8000, responseType: 'text', validateStatus: () => true,
        });
        body = typeof res.data === 'string' ? res.data : '';
      }
      const langs = [];
      for (const line of body.split('\n')) {
        const t = line.trim();
        if (!/^#EXT-X-MEDIA:.*TYPE=AUDIO/i.test(t)) continue;
        const code = shortLang(t.match(/LANGUAGE="([^"]+)"/i)?.[1] || t.match(/NAME="([^"]+)"/i)?.[1]);
        // A faixa default primeiro: é a que o player vai usar.
        if (code && !langs.includes(code)) {
          if (/DEFAULT=YES/i.test(t)) langs.unshift(code); else langs.push(code);
        }
      }
      s.audioLangs = langs;

      // Qualidade máxima, da mesma leitura do master. Fontes que já a trazem
      // (VixSrc calcula-a em masterInfo) ficam intactas.
      if (!s.quality || s.quality === 'Auto') {
        const h = manifestHeight(body);
        if (h) s.quality = heightLabel(h);
      }
      if (!langs.length && originalLanguage) {
        s.audioLangs = [originalLanguage];
        s.audioInferred = true; // veio do TMDB, não do manifesto
      }
    } catch (e) {
      // Não conseguir ler não significa que o stream não preste: pode ser só a
      // CDN a recusar-nos este pedido. Fica sem rótulo.
      console.log(`[scraper] leitura de áudio falhou (${s.source || '?'}): ${e.message}`);
    }
  }));
}

// Junta legendas externas. As da própria fonte (VixSrc) ficam primeiro e
// intactas, porque estão garantidamente em sincronia; das externas só entram as
// línguas que a fonte não traz — a VixSrc muitas vezes não tem português.
// Qualquer falha aqui é engolida — legendas são um extra, não podem impedir
// o stream de ser devolvido.
async function addExternalSubtitles(streams, imdbId, type, season, episode) {
  const porConfirmar = streams.filter(s => sources.get(s.source)?.deadSubs && s.subtitles && s.subtitles.length);
  const [subs] = await Promise.all([
    fetchExternalSubtitles(imdbId, type, season, episode),
    // Tira as legendas mortas nas línguas que interessam, para as externas
    // ocuparem o lugar delas.
    ...porConfirmar.map(async s => {
      const vivas = await Promise.all(s.subtitles.map(t => !['pt', 'pt-br', 'en'].includes(t.lang) || subtitleExists(t.url, t.referer)));
      s.subtitles = s.subtitles.filter((_, i) => vivas[i]);
    }),
  ]);
  if (!subs.length) return;
  // Só entram as que mesmo abrem. Desde Dez/2026 o dl.opensubtitles.org devolve
  // 401 (anti-robô): apareciam na lista e não carregavam. Testa-se cada uma (em
  // paralelo); as 401/403/404 caem. Erro de rede/timeout fica (benefício da dúvida).
  const vivas = await Promise.all(subs.map(x => subtitleExists(x.url, x.referer)));
  const abrem = subs.filter((_, i) => vivas[i]);
  if (abrem.length < subs.length) console.log(`[subs] externas: ${abrem.length}/${subs.length} abrem`);
  if (!abrem.length) return;
  for (const s of streams) {
    const tem = new Set((s.subtitles || []).map(t => toIso3(t.lang)));
    const novas = abrem.filter(x => !tem.has(x.lang));
    if (!novas.length) continue;
    s.subtitles = [...(s.subtitles || []), ...novas];
    console.log(`[scraper] ${novas.length} legenda(s) externa(s) para ${s.source || '?'}`);
  }
}

// Quanto tempo, ao FIM da resolução, vale a pena esperar pelas medições de
// débito. Elas começam logo que cada fonte resolve e correm em paralelo com o
// resto (TMDB, legendas), por isso normalmente já acabaram. Se não,
// o stream sai sem medição e a medição termina em segundo plano: os objectos
// são os mesmos que estão na cache, e os pedidos seguintes reordenam já com ela.
// STREAM_PROBE_WAIT_MS=0 nunca espera (a 1.ª resposta sai sempre sem medição).
const PROBE_WAIT_MS = Math.max(0, parseInt(process.env.STREAM_PROBE_WAIT_MS || '700', 10) || 0);

async function waitProbes(probes) {
  if (!probes.length) return;
  let timer;
  await Promise.race([
    Promise.all(probes),
    new Promise(r => { timer = setTimeout(r, PROBE_WAIT_MS); }),
  ]);
  clearTimeout(timer);
}

const CACHE_TTL = parseInt(process.env.CACHE_TTL_MS) || 5 * 60 * 1000;
const SUBS_WAIT_MS = parseInt(process.env.SUBS_WAIT_MS, 10) || 3000;
const MAX_QUEUE = parseInt(process.env.MAX_QUEUE)    || 8;

const cache   = new Map();
const pending = new Map();
let activeScrapes = 0;

function cacheKey(imdbId, type, season, episode) {
  return `${imdbId}:${type}:${season || ''}:${episode || ''}`;
}

function getCached(key) {
  const entry = cache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.timestamp > (entry.ttl || CACHE_TTL)) { cache.delete(key); return null; }
  return entry.streams;
}

// `ttl` curto para listas incompletas (uma fonte ainda a caminho): a próxima
// abertura volta a pedir e apanha a que faltava.
function setCached(key, streams, ttl) {
  cache.set(key, { streams, timestamp: Date.now(), ttl });
  // Sem isto os títulos que ninguém reabre ficavam na memória para sempre
  // (visto no servidor: 915 entradas, as mais antigas com 41h, TTL de 5 min).
  for (const [k, e] of cache) if (Date.now() - e.timestamp > (e.ttl || CACHE_TTL)) cache.delete(k);
  console.log(`[cache] Guardado: ${key} (cache size: ${cache.size})`);
}

// Prolonga uma lista já guardada (o episódio seguinte, preparado com antecedência).
function keepCached(imdbId, type, season, episode, ttl) {
  const e = cache.get(cacheKey(imdbId, type, season, episode));
  if (e && !e.ttl) { e.timestamp = Date.now(); e.ttl = ttl; }   // uma incompleta não se prolonga
}

async function fetchVideoSource(imdbId, type = 'movie', season = null, episode = null) {
  if (!imdbId || !imdbId.startsWith('tt')) throw new Error(`ID IMDb inválido: ${imdbId}`);

  const key = cacheKey(imdbId, type, season, episode);

  const cached = getCached(key);
  if (cached) { console.log(`[cache] Hit: ${key}`); return { streams: orderStreams(cached), type: 'direct' }; }

  if (pending.has(key)) {
    console.log(`[cache] Dedup: aguardando fetch em curso para ${key}`);
    const streams = await pending.get(key);
    return streams ? { streams: orderStreams(streams), type: 'direct' } : null;
  }

  if (activeScrapes >= MAX_QUEUE) {
    console.log(`[scraper] Sobrecarga (${activeScrapes} pedidos activos) — a rejeitar`);
    return null;
  }

  activeScrapes++;

  const fetchPromise = (async () => {
    const t0 = Date.now();
    const marca = etapa => console.log(`[tempo] ${key} · ${etapa}: ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    let dcStreams = null, partialList = false;
    try {
      dcStreams = await sources.fetchSources(imdbId, type, season, episode);
      if (dcStreams) console.log('[scraper] fontes OK');
      marca('fontes');
      partialList = !!(dcStreams && dcStreams.partial);
    } catch (e) { console.log('[scraper] fontes falharam:', e.message); }

    // Medição de débito por título. Arranca já, em paralelo com o que se segue
    // (TMDB, legendas) para não acrescentar latência à 1.ª reprodução.
    const probeLabel = cacheKey(imdbId, type, season, episode);
    const probes = [];
    if (dcStreams && dcStreams.length) probes.push(probeStreams(dcStreams, probeLabel));

    // Idioma original do título — estimativa para os streams cujo áudio vem
    // multiplexado (ver `annotateStreams`). Falha em silêncio: sem isto os
    // streams ficam apenas sem rótulo.
    let origLang = null;
    try { origLang = (await convertImdbToTmdb(imdbId))?.originalLanguage || null; }
    catch (e) { console.log('[scraper] idioma original indisponível:', e.message); }

    if (dcStreams) await annotateStreams(dcStreams, origLang);
    marca('idioma do áudio');

    if (dcStreams && dcStreams.length) {
      // As legendas externas (OpenSubtitles) não seguram a lista mais do que
      // SUBS_WAIT_MS: se demorarem, acabam em segundo plano e preenchem os
      // mesmos objectos (que são os que ficam na cache).
      const subsP = addExternalSubtitles(dcStreams, imdbId, type, season, episode)
        .catch(e => console.log('[scraper] legendas externas falharam:', e.message));
      await Promise.race([subsP, new Promise(r => { const t = setTimeout(r, SUBS_WAIT_MS); if (t.unref) t.unref(); })]);
      marca('legendas externas');
      await waitProbes(probes);
      marca('medição de velocidade (total)');
      setCached(key, dcStreams, partialList ? 20 * 1000 : undefined);
      return dcStreams;
    }

    return null;
  })().finally(() => {
    pending.delete(key);
    activeScrapes = Math.max(0, activeScrapes - 1);
  });

  pending.set(key, fetchPromise);
  const streams = await fetchPromise;
  return streams ? { streams: orderStreams(streams), type: 'direct' } : null;
}

function getStatus() {
  return {
    activeScrapes,
    maxQueue: MAX_QUEUE,
    cache: { size: cache.size, ttlSeconds: Math.floor(CACHE_TTL / 1000) },
    probe: probeStats(),
  };
}

module.exports = { fetchVideoSource, keepCached, getStatus, addExternalSubtitles };
