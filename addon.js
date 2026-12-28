'use strict';
const { addonBuilder } = require('stremio-addon-sdk');
const { fetchVideoSource } = require('./scraper');
const { sign } = require('./proxy_token');
const { toIso3 } = require('./langs');
const { labelHeight } = require('./providers/quality');
const { SERVER_BASE, VERSION } = require('./config');

const manifest = {
  id: 'org.local.streamimdb',
  version: VERSION,
  name: 'StreamIMDb Connector',
  description: 'Stream movies and series natively inside Stremio.',
  logo: 'https://raw.githubusercontent.com/F100Pilot/stremio-addon-streamimdb/main/icon.png',
  types: ['movie', 'series'],
  catalogs: [],
  resources: ['stream'],
  idPrefixes: ['tt']
};

const builder = new addonBuilder(manifest);

// O título mostra a resolução que o leitor vai mesmo receber: o servidor corta
// as variantes acima de MAX_STREAM_HEIGHT (ver hls_rewrite.js).
function capQuality(q) {
  const max = parseInt(process.env.MAX_STREAM_HEIGHT ?? '0', 10) || 0;
  return max && labelHeight(q) > max ? `${max}p` : q;
}

// O endereço leva o título (`i`) e a fonte (`f`): o Stremio guarda as listas e
// volta a usá-las horas ou dias depois, e assim o servidor consegue renovar um
// endereço que já passou do prazo (ver openMaster em server.js).
function makeVideoUrl(s, id) {
  if (s.kind === 'file') return s.url;   // origem pública, sem Referer: não gasta o nosso upload
  const token = sign({ u: s.url, r: s.referer, i: id, f: s.source, ...(s.maxH ? { m: s.maxH } : {}) });
  return s.kind === 'dash' ? `${SERVER_BASE}/dash/${token}.mpd` : `${SERVER_BASE}/hls/${token}.m3u8`;
}

// 30 dias: as legendas vêm na mesma lista guardada e não se renovam.
function makeSubProxyUrl(subUrl, referer, ua) {
  const token = sign({ u: subUrl, r: referer, ...(ua ? { a: ua } : {}) }, 30);
  return `${SERVER_BASE}/sub/${token}.vtt`;
}

builder.defineStreamHandler(async (args) => {
  try {
    // O id entra nos URLs das fontes: só passa o formato certo.
    const id = /^(tt\d{1,12})(?::(\d{1,4}):(\d{1,5}))?$/.exec(args.id);
    if (!id) return { streams: [] };
    const [, imdbId, season = null, episode = null] = id;
    const type = season ? 'series' : 'movie';

    let result = null;
    try {
      result = await fetchVideoSource(imdbId, type, season, episode);
    } catch (scraperErr) {
      console.error(`[handler] Erro no scraper: ${scraperErr.message}`);
    }
    // Sem retry cego aqui: re-executaria toda a cadeia e amplificava a carga.
    // A dedup/cache do scraper trata dos casos transitórios.

    if (result && result.type === 'direct') {
      // Cada fonte acima de 720p aparece duas vezes: na resolução máxima e numa
      // entrada "720p" (mesma fonte; o servidor só deixa no manifesto as
      // variantes ≤720, que arrancam muito mais depressa nestas CDNs).
      const ALT_H = parseInt(process.env.STREAM_ALT_HEIGHT ?? '720', 10) || 0;
      const expanded = result.streams.flatMap(s => {
        const capavel = ALT_H && labelHeight(s.quality) > ALT_H && s.kind !== 'file';   // um ficheiro não tem variantes
        return capavel ? [s, { ...s, quality: `${ALT_H}p`, maxH: ALT_H, alt: true }] : [s];
      });
      const streams = expanded.map(s => {
        const streamUrl = makeVideoUrl(s, args.id);

        // Idiomas de ÁUDIO (faixas do master m3u8, anotadas em scraper.js).
        // É esta a informação que interessa para escolher o stream — a VixSrc
        // é italiana e há títulos que só traz em ita/ger. Vazio quando o áudio
        // vem multiplexado no vídeo: aí a língua não é determinável sem
        // descarregar segmentos, e é preferível não mostrar rótulo nenhum a
        // mostrar um que pode estar errado.
        // O asterisco marca idioma inferido do TMDB (áudio multiplexado, sem
        // faixas legíveis no manifesto) — distingue-o de um valor lido.
        const audio = (s.audioLangs || []).map(l => l.toUpperCase());
        const audioInfo = audio.length
          ? ` · 🔊 ${audio.join('/')}${s.audioInferred ? '*' : ''}`
          : '';

        // Aviso só nas entradas que a medição de débito (stream_probe.js) diz que
        // vão parar para carregar — as boas ficam como estão, sem ruído. Os
        // lentos só vão para o fim da lista, não desaparecem: continua a poder
        // escolher-se um se for a única com a língua pretendida.
        // STREAM_SPEED_LABEL=off desliga o aviso.
        const k = s.alt ? null : s.probe?.klass;   // a medição foi feita à resolução máxima
        const speedInfo = process.env.STREAM_SPEED_LABEL === 'off' ? ''
          : k === 'lento' ? ' · 🐌 lenta'
          : k === 'erro'  ? ' · ✗ falhou'
          : '';

        const titlePrefix = type === 'series' ? `S${season}E${episode} · ` : '';
        // A fonte vai no título porque cada uma traz faixas diferentes — assim
        // dá para escolher a certa na lista do Stremio.
        const srcInfo = s.source ? ` · ${s.source}` : '';

        // Legendas ligadas a ESTE stream. Cada fonte é um encode diferente, e
        // as legendas de uma não sincronizam com o vídeo da outra — por isso
        // vão aqui e não no recurso global `subtitles`, que não sabe qual dos
        // streams está a tocar e servia sempre as mesmas.
        const seen = new Set();
        const subtitles = (s.subtitles || []).map((t, i) => {
          const lang = toIso3(t.lang);
          // O `id` é o que o Stremio mostra na lista de legendas.
          let id = t.name ? `${lang} · ${t.name}` : `${lang}-${i}`;
          while (seen.has(id)) id = `${id}_`;
          seen.add(id);
          // As legendas externas não precisam (nem devem levar) o referer da
          // CDN de vídeo — vêm de outro sítio.
          const ref = t.name ? null : (t.referer || s.referer);
          return { id, lang, url: makeSubProxyUrl(t.url, ref, t.name ? null : t.ua) };
        });

        return {
          url:   streamUrl,
          name:  'StreamIMDb',
          title: `${titlePrefix}${capQuality(s.quality)}${srcInfo}${audioInfo}${speedInfo}`,
          ...(subtitles.length ? { subtitles } : {}),
          behaviorHints: type === 'series' ? { bingeGroup: `streamimdb-${imdbId}` } : undefined,
        };
      });
      // Pede-se ao Stremio que não reutilize a lista por muito tempo.
      return { streams, cacheMaxAge: streams.length ? 5 * 60 : 0 };
    }

    return { streams: [], cacheMaxAge: 0 };
  } catch (err) {
    console.error(`[handler] Erro inesperado: ${err.message}`);
    return { streams: [] };
  }
});

module.exports = builder.getInterface();
