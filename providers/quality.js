'use strict';
// Alturas e rótulos de qualidade ("1080p", "4K").
const THRESHOLDS = [[2160, '4K'], [1440, '1440p'], [1080, '1080p'], [720, '720p'], [480, '480p']];
const heightLabel = h => (THRESHOLDS.find(([min]) => h >= min) || [0, `${h}p`])[1];
// O inverso, para comparar: "4K" → 2160, "720p" → 720, "Auto" → 0.
const labelHeight = q => THRESHOLDS.find(([, l]) => l === q)?.[0] || parseInt(q, 10) || 0;

// Altura máxima anunciada num manifesto HLS ou DASH; 0 se não a disser.
const manifestHeight = body =>
  Math.max(0, ...[...body.matchAll(/\bheight="(\d+)"|RESOLUTION=\d+x(\d+)/gi)].map(m => +(m[1] || m[2])));

module.exports = { heightLabel, labelHeight, manifestHeight };
