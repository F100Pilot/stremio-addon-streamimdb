'use strict';
// Leitura de playlists HLS, para a medição (stream_probe.js) e o prefetch.
const abs = (u, base) => { try { return new URL(u, base).href; } catch { return null; } };

// Variantes do master, da melhor para a pior (altura, depois bandwidth).
function parseMaster(body, base) {
  const lines = body.split('\n').map(l => l.trim());
  const out = [];
  lines.forEach((l, i) => {
    const uri = lines[i + 1];
    if (!/^#EXT-X-STREAM-INF/i.test(l) || !uri || uri.startsWith('#')) return;
    const url = abs(uri, base);
    if (url) out.push({
      url,
      bandwidth: parseInt(l.match(/[^-]BANDWIDTH=(\d+)/i)?.[1], 10) || 0,
      height: parseInt(l.match(/RESOLUTION=\d+x(\d+)/i)?.[1], 10) || 0,
    });
  });
  return out.sort((a, b) => (b.height - a.height) || (b.bandwidth - a.bandwidth));
}

// Primeiros `n` segmentos, com a duração, e a chave AES. O init segment (#EXT-X-MAP)
// fica de fora: não é vídeo a consumir.
function parseMedia(body, base, n) {
  const key = body.match(/#EXT-X-KEY:[^\n#]*URI="([^"]+)"/)?.[1];
  const segs = [];
  let dur = 0;
  for (const raw of body.split('\n')) {
    const l = raw.trim();
    if (l.startsWith('#EXTINF:')) dur = parseFloat(l.slice(8)) || 0;
    if (!l || l.startsWith('#')) continue;
    const url = abs(l, base);
    if (url) segs.push({ url, dur });
    dur = 0;
    if (segs.length >= n) break;
  }
  return { key: key ? abs(key, base) : null, segs };
}

module.exports = { abs, parseMaster, parseMedia };
