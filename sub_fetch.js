'use strict';
// Descarrega o ficheiro de uma legenda para a rota /sub. As contagens por
// servidor e estado vão para o /health — as legendas falhavam em silêncio e só
// se sabia quando alguém reclamava.
const axios = require('axios');

const stats = { ok: 0, falhas: 0, porEstado: {}, ultimaFalha: null };

// → { status, data, why }: `data` só interessa com status 200.
async function fetchSubtitle(url, { browserUA, headers = {}, binary = false, agents = {} }) {
  const res = await axios.get(url, {
    // Só gzip: é o único que a rota sabe descomprimir à mão.
    headers: { 'User-Agent': browserUA, ...(binary ? { 'Accept-Encoding': 'gzip' } : {}), ...headers },
    timeout: 15000, responseType: binary ? 'arraybuffer' : 'text', maxRedirects: 5,
    validateStatus: s => s < 500, ...agents,
    // Sem isto o axios auto-descomprime pelo Content-Encoding e o gunzip
    // manual da rota receberia dados já expandidos.
    ...(binary ? { decompress: false } : {}),
  });
  const k = `${new URL(url).hostname}: ${res.status}`;
  stats.porEstado[k] = (stats.porEstado[k] || 0) + 1;
  if (res.status === 200) { stats.ok++; return { status: 200, data: res.data, why: '' }; }
  const why = Buffer.from(res.data || '').toString('utf8').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
  console.log(`[proxy/sub] upstream ${res.status} para ${url.substring(0, 90)}`);
  stats.falhas++;
  stats.ultimaFalha = { at: new Date().toISOString(), status: res.status, why };
  return { status: res.status, data: null, why };
}

// Há fontes que anunciam legendas já apagadas (Vidlink: 404 NoSuchKey) — a
// faixa ficava seleccionada sem mostrar nada. Só um 4xx claro conta como morta;
// lentidão ou erro de rede não chega para a esconder.
async function subtitleExists(url, referer) {
  try {
    const res = await axios.get(url, {
      headers: { 'User-Agent': 'Mozilla/5.0', Range: 'bytes=0-99', ...(referer ? { Referer: referer } : {}) },
      timeout: 2000, responseType: 'arraybuffer', validateStatus: () => true,
    });
    return ![401, 403, 404, 410].includes(res.status);
  } catch { return true; }
}

module.exports = { subtitleExists, fetchSubtitle, subStats: () => ({ ...stats }) };
