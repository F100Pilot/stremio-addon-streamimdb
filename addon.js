'use strict';
const { addonBuilder } = require('stremio-addon-sdk');
const { fetchVideoSource } = require('./scraper');
const { sign } = require('./proxy_token');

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
  const h = parseInt(q, 10);
  return max && h > max ? `${max}p` : q;
}

function makeHlsProxyUrl(streamUrl, referer, maxH) {
  const token = sign({ u: streamUrl, r: referer, ...(maxH ? { m: maxH } : {}) });
  return `${SERVER_BASE}/hls/${token}.m3u8`;
}

// Manifesto DASH (.mpd, Vidlink): /dash reescreve-o para os segmentos também
// passarem por nós (a CDN exige Referer, que o Stremio não manda).
function makeDashProxyUrl(mpdUrl, referer, maxH) {
  const token = sign({ u: mpdUrl, r: referer, ...(maxH ? { m: maxH } : {}) });
  return `${SERVER_BASE}/dash/${token}.mpd`;
}

// O Stremio só reconhece (e agrupa/pré-selecciona) línguas em ISO 639-2: com
// "pt" ou "en" a legenda aparece com o código em bruto ou fora do sítio.
const ISO1_TO_ISO3 = {
  en: 'eng', pt: 'por', 'pt-pt': 'por', 'pt-br': 'pob', es: 'spa', fr: 'fre', de: 'ger',
  it: 'ita', nl: 'dut', ru: 'rus', ar: 'ara', tr: 'tur', pl: 'pol', ro: 'rum', ja: 'jpn',
  ko: 'kor', zh: 'chi', hi: 'hin', sv: 'swe', da: 'dan', no: 'nor', nb: 'nor', fi: 'fin',
  cs: 'cze', el: 'gre', hu: 'hun', he: 'heb', uk: 'ukr', bg: 'bul', hr: 'hrv', sk: 'slo',
  id: 'ind', ms: 'may', th: 'tha', vi: 'vie',
};
function toIso3(lang) {
  const l = String(lang || 'und').toLowerCase();
  return ISO1_TO_ISO3[l] || l;
}

function makeSubProxyUrl(subUrl, referer) {
  const token = sign({ u: subUrl, r: referer });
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
        const h = parseInt(s.quality, 10);
        const capavel = ALT_H && h > ALT_H;
        return capavel ? [s, { ...s, quality: `${ALT_H}p`, maxH: ALT_H, alt: true }] : [s];
      });
      const streams = expanded.map(s => {
        const streamUrl = (s.kind === 'dash' ? makeDashProxyUrl : makeHlsProxyUrl)(s.url, s.referer, s.maxH);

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
          return { id, lang, url: makeSubProxyUrl(t.url, ref) };
        });

        return {
          url:   streamUrl,
          name:  'StreamIMDb',
          title: `${titlePrefix}${capQuality(s.quality)}${srcInfo}${audioInfo}${speedInfo}`,
          ...(subtitles.length ? { subtitles } : {}),
          behaviorHints: type === 'series' ? { bingeGroup: `streamimdb-${imdbId}` } : undefined,
        };
      });
      return { streams };
    }

    return { streams: [] };
  } catch (err) {
    console.error(`[handler] Erro inesperado: ${err.message}`);
    return { streams: [] };
  }
});

module.exports = builder.getInterface();
