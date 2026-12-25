'use strict';
// Detecta a qualidade máxima do master a partir de RESOLUTION=WxH
// (#EXT-X-STREAM-INF). Devolve um rótulo tipo "1080p"/"4K", ou null se
// o master não tiver variantes com RESOLUTION (ex.: playlist única).
const RES_THRESHOLDS = [[2160, '4K'], [1440, '1440p'], [1080, '1080p'], [720, '720p'], [480, '480p']];
const heightLabel = h => (RES_THRESHOLDS.find(([min]) => h >= min) || [0, `${h}p`])[1];
function detectQuality(m3u8) {
  const h = Math.max(0, ...[...m3u8.matchAll(/RESOLUTION=\d+x(\d+)/gi)].map(m => +m[1]));
  return h ? heightLabel(h) : null;
}

// O inverso, para comparar alturas: "4K" → 2160, "720p" → 720, "Auto" → 0.
const labelHeight = q => RES_THRESHOLDS.find(([, l]) => l === q)?.[0] || parseInt(q, 10) || 0;

module.exports = { heightLabel, labelHeight, detectQuality };
