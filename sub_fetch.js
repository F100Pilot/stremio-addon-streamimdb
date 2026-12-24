'use strict';
// Descarrega o ficheiro de uma legenda para a rota /sub.
//
// O OpenSubtitles pode recusar o download (401) a quem se apresenta de forma
// diferente da pesquisa: usa-se primeiro o mesmo User-Agent de subtitles_os.js
// e só depois o de browser. As contagens por estado vão para o /health — as
// legendas falhavam em silêncio e só se sabia quando alguém reclamava.
const axios = require('axios');
const { OS_UA } = require('./subtitles_os');

const stats = { ok: 0, falhas: 0, porEstado: {}, ultimaFalha: null };

function isOpenSubtitles(url) {
  try { return /(^|\.)opensubtitles\.org$/i.test(new URL(url).hostname); } catch { return false; }
}

// → { status, data, why }: `data` só interessa com status 200.
async function fetchSubtitle(url, { browserUA, headers = {}, binary = false, agents = {} }) {
  const externa = isOpenSubtitles(url);
  const tentativas = externa ? [['api', OS_UA], ['browser', browserUA]] : [['browser', browserUA]];
  let res, why = '';
  for (const [nome, ua] of tentativas) {
    res = await axios.get(url, {
      headers: { 'User-Agent': ua, ...headers },
      timeout: 15000, responseType: binary ? 'arraybuffer' : 'text', maxRedirects: 5,
      validateStatus: s => s < 500, ...agents,
      // Sem isto o axios auto-descomprime pelo Content-Encoding e o gunzip
      // manual da rota receberia dados já expandidos.
      ...(binary ? { decompress: false } : {}),
    });
    const k = `${externa ? 'opensubtitles' : 'fonte'}/${nome}: ${res.status}`;
    stats.porEstado[k] = (stats.porEstado[k] || 0) + 1;
    if (res.status === 200) { stats.ok++; return { status: 200, data: res.data, why: '' }; }
    why = Buffer.from(res.data || '').toString('utf8').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
    console.log(`[proxy/sub] upstream ${res.status} (${nome}) para ${url.substring(0, 90)}`);
  }
  stats.falhas++;
  stats.ultimaFalha = { at: new Date().toISOString(), status: res.status, why };
  return { status: res.status, data: null, why };
}

module.exports = { fetchSubtitle, subStats: () => ({ ...stats }) };
