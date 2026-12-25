'use strict';
// Descarrega uma legenda e entrega-a em WebVTT, venha como vier: gzip, Latin-1,
// SRT, ou uma playlist m3u8 a apontar para o ficheiro. As contagens por servidor
// e estado vão para o /health — as legendas falhavam em silêncio e só se sabia
// quando alguém reclamava.
const zlib = require('zlib');
const { web } = require('./net');
const { UA } = require('./config');

const MAX_BYTES = 5 * 1024 * 1024;        // descarregado
const MAX_TEXT  = 10 * 1024 * 1024;       // descomprimido: trava um .gz-bomba

const stats = { ok: 0, falhas: 0, porEstado: {}, ultimaFalha: null };

const refHeaders = referer => {
  try { return referer ? { Referer: referer, Origin: new URL(referer).origin } : {}; } catch { return {}; }
};

// Sempre em bytes: em modo texto uma legenda Latin-1 perdia os acentos antes de
// a podermos descodificar.
async function download(url, referer) {
  const res = await web.get(url, {
    // Só gzip: é o único que descomprimimos à mão.
    headers: { 'User-Agent': UA, 'Accept-Encoding': 'gzip', ...refHeaders(referer) },
    timeout: 15000, responseType: 'arraybuffer', decompress: false,
    maxContentLength: MAX_BYTES, validateStatus: s => s < 500,
  });
  const k = `${new URL(url).hostname}: ${res.status}`;
  if (stats.porEstado[k] || Object.keys(stats.porEstado).length < 40) stats.porEstado[k] = (stats.porEstado[k] || 0) + 1;
  let buf = Buffer.from(res.data || '');
  // Assinatura gzip (1f 8b): pode vir do Content-Encoding ou do próprio ficheiro.
  if (buf[0] === 0x1f && buf[1] === 0x8b) buf = zlib.gunzipSync(buf, { maxOutputLength: MAX_TEXT });
  if (res.status === 200) { stats.ok++; return { status: 200, text: decode(buf) }; }
  const why = buf.toString('utf8').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
  console.log(`[proxy/sub] upstream ${res.status} para ${url.substring(0, 90)}: ${why}`);
  stats.falhas++;
  stats.ultimaFalha = { at: new Date().toISOString(), status: res.status };   // público: sem o texto de terceiros
  return { status: res.status, why };
}

// As legendas em português vêm muitas vezes em Latin-1/CP1252. Se não forem
// UTF-8 válido, relêem-se como CP1252 (que nunca falha, por ser byte-a-byte).
function decode(buf) {
  const utf8 = buf.toString('utf8');
  return utf8.includes('\uFFFD') ? new TextDecoder('windows-1252').decode(buf) : utf8;
}

function srtToVtt(srt) {
  return 'WEBVTT\n\n' + srt.replace(/^\uFEFF/, '').replace(/\r+/g, '').trim() + '\n';
}

// Timestamps na forma completa HH:MM:SS.mmm. A VixSrc serve MM:SS.mmm e o SRT
// usa vírgula; há parsers (o do Stremio) que rejeitam a faixa inteira. Só toca
// em linhas de cue (que contêm "-->").
function normalizeTimestamps(vtt) {
  return vtt.split('\n').map(line => (!line.includes('-->') ? line
    : line.replace(/\d{1,2}:\d{2}(?::\d{2})?[.,]\d{1,3}/g, ts => {
      const t = ts.replace(',', '.');
      return t.split(':').length === 2 ? `00:${t}` : t;
    }))).join('\n');
}

// → { status: 200, vtt } ou { status, why }
async function loadSubtitle(url, referer) {
  let r = await download(url, referer);
  if (r.status !== 200) return r;
  // Faixas SUBTITLES do HLS: playlist → ficheiro .vtt.
  if (r.text.trimStart().startsWith('#EXTM3U')) {
    const seg = r.text.split('\n').map(l => l.trim()).find(l => l && !l.startsWith('#'));
    if (!seg) return { status: 502, why: 'playlist de legenda vazia' };
    url = new URL(seg, url).href;
    r = await download(url, referer);
    if (r.status !== 200) return r;
  }
  const vtt = /^\uFEFF?WEBVTT/.test(r.text) ? r.text : srtToVtt(r.text);
  return { status: 200, vtt: normalizeTimestamps(vtt) };
}

// Há fontes que anunciam legendas já apagadas (Vidlink: 404 NoSuchKey) — a
// faixa ficava seleccionada sem mostrar nada. Só um 4xx claro conta como morta;
// lentidão ou erro de rede não chega para a esconder.
async function subtitleExists(url, referer) {
  try {
    const res = await web.get(url, {
      headers: { 'User-Agent': UA, Range: 'bytes=0-99', ...refHeaders(referer) },
      timeout: 2000, responseType: 'arraybuffer', maxContentLength: MAX_BYTES, validateStatus: () => true,
    });
    return ![401, 403, 404, 410].includes(res.status);
  } catch { return true; }
}

module.exports = { loadSubtitle, subtitleExists, subStats: () => ({ ...stats }) };
