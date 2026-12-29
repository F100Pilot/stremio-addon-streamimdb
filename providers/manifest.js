'use strict';
// Lê o manifesto (HLS ou DASH) de uma fonte: diz se é mesmo um manifesto e a altura
// máxima, e deixa-o pronto para o play, que o pede a seguir.
const { web, MAX_MANIFEST } = require('../net');
const prefetch = require('../prefetch');
const { manifestHeight } = require('./quality');

const KEEP_MS = 5 * 60 * 1000;   // como a lista

// → { ok, status, body, h, server }; numa falha de rede `status` é o código do erro.
async function readManifest(url, headers, timeout = 8000) {
  try {
    const res = await web.get(url, {
      headers, timeout, maxContentLength: MAX_MANIFEST, responseType: 'text', transformResponse: x => x, validateStatus: () => true,
    });
    const body = String(res.data || '');
    const ok = res.status === 200 && /<MPD|#EXTM3U/.test(body);
    if (ok) prefetch.putManifest(url, body, res.request?.res?.responseUrl, KEEP_MS);
    return { ok, status: res.status, body, h: ok ? manifestHeight(body) : 0, server: res.headers?.server };
  } catch (e) {
    return { ok: false, status: e.code || 'erro', body: '', h: 0 };
  }
}

module.exports = { readManifest };
