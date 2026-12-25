'use strict';
const crypto = require('crypto');

// base64url( iv(12) ‖ cifrado ‖ tag(16) ) em AES-256-GCM → texto, ou null se a chave
// não servir ou os dados vierem estragados.
function openGcm(key, blob) {
  try {
    const raw = Buffer.from(blob, 'base64url');
    if (raw.length < 29) return null;
    const dec = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
    dec.setAuthTag(raw.subarray(-16));
    return Buffer.concat([dec.update(raw.subarray(12, -16)), dec.final()]).toString('utf8');
  } catch { return null; }
}

module.exports = { openGcm };
