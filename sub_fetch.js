'use strict';
// Descarrega uma legenda e entrega-a em WebVTT, venha como vier: gzip, Latin-1,
// SRT, ou uma playlist m3u8 a apontar para o ficheiro. As contagens por servidor
// e estado vão para o /health — as legendas falhavam em silêncio e só se sabia
// quando alguém reclamava.
const zlib = require('zlib');
const { web, cdnHeaders } = require('./net');

const MAX_BYTES = 5 * 1024 * 1024;        // descarregado
const MAX_TEXT  = 10 * 1024 * 1024;       // descomprimido: trava um .gz-bomba

const stats = { ok: 0, falhas: 0, porEstado: {}, ultimaFalha: null };

// Sempre em bytes: em modo texto uma legenda Latin-1 perdia os acentos antes de
// a podermos descodificar.
async function download(url, referer, ua, fonte = 'outra') {
  const res = await web.get(url, {
    // Só gzip: é o único que descomprimimos à mão.
    headers: { ...cdnHeaders(referer), ...(ua ? { 'User-Agent': ua } : {}), 'Accept-Encoding': 'gzip' },
    timeout: 15000, responseType: 'arraybuffer', decompress: false,
    maxContentLength: MAX_BYTES, validateStatus: s => s < 500,
  });
  const k = `${fonte}: ${res.status}`;   // a fonte, nunca o servidor: o /health é público
  stats.porEstado[k] = (stats.porEstado[k] || 0) + 1;
  let buf = Buffer.from(res.data || '');
  // Assinatura gzip (1f 8b): pode vir do Content-Encoding ou do próprio ficheiro.
  if (buf[0] === 0x1f && buf[1] === 0x8b) buf = zlib.gunzipSync(buf, { maxOutputLength: MAX_TEXT });
  if (res.status === 200) { stats.ok++; return { status: 200, text: decode(buf) }; }
  const why = buf.toString('utf8', 0, 2000).replace(/<[^<>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
  console.log(`[proxy/sub] upstream ${res.status} para ${url.substring(0, 90)}: ${why}`);
  stats.falhas++;
  stats.ultimaFalha = { at: new Date().toISOString(), status: res.status };   // público: sem o texto de terceiros
  return { status: res.status };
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

// → { status: 200, vtt } ou { status }
async function loadSubtitle(url, referer, ua, fonte) {
  let r = await download(url, referer, ua, fonte);
  if (r.status !== 200) return r;
  // Faixas SUBTITLES do HLS: playlist → ficheiro .vtt.
  if (r.text.trimStart().startsWith('#EXTM3U')) {
    const seg = r.text.split('\n').map(l => l.trim()).find(l => l && !l.startsWith('#'));
    if (!seg) return { status: 502 };
    url = new URL(seg, url).href;
    r = await download(url, referer, ua, fonte);
    if (r.status !== 200) return r;
  }
  const vtt = /^\uFEFF?WEBVTT/.test(r.text) ? r.text : srtToVtt(r.text);
  return { status: 200, vtt: normalizeTimestamps(vtt) };
}

// Há fontes que anunciam legendas já apagadas (Vidlink: 404 NoSuchKey) — a
// faixa ficava seleccionada sem mostrar nada. Só um 4xx claro conta como morta;
// lentidão ou erro de rede não chega para a esconder.
// A resposta guarda-se 10 min: cada lista testava de novo as mesmas legendas.
const LEMBRA_MS = 10 * 60 * 1000;
const testadas = new Map();   // url → { abre, ate }
async function subtitleExists(url, referer) {
  const agora = Date.now(), t = testadas.get(url);
  if (t?.ate > agora) return t.abre;
  try {
    const res = await web.get(url, {
      headers: { ...cdnHeaders(referer), Range: 'bytes=0-99' },
      timeout: 2000, responseType: 'arraybuffer', maxContentLength: MAX_BYTES, validateStatus: () => true,
    });
    const abre = ![401, 403, 404, 410].includes(res.status);
    if (abre && res.status >= 400) return true;   // 429, 5xx: passageiro, não se guarda
    if (testadas.size >= 500) testadas.clear();
    testadas.set(url, { abre, ate: agora + LEMBRA_MS });
    return abre;
  } catch { return true; }
}

module.exports = { loadSubtitle, subtitleExists, subStats: () => ({ ...stats }) };
