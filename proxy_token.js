'use strict';
const crypto = require('crypto');

// PROXY_SECRET deve ser definido em .env. Se não estiver, gera um aleatório
// por processo — URLs geradas numa sessão são inválidas após reiniciar,
// o que é aceitável (Stremio re-resolve o stream).
const SECRET = process.env.PROXY_SECRET || crypto.randomBytes(32).toString('hex');
// Validade: chega para um filme com pausas longas, e um endereço que se espalhe
// deixa de servir no dia seguinte.
const TTL_S = 24 * 60 * 60;

const mac = data => crypto.createHmac('sha256', SECRET).update(data).digest();

function sign(obj) {
  // Hora arredondada: o mesmo conteúdo dá o mesmo token durante uma hora.
  const x = (Math.floor(Date.now() / 3600e3) + 1) * 3600 + TTL_S;
  const data = Buffer.from(JSON.stringify({ ...obj, x })).toString('base64url');
  return `${data}.${mac(data).toString('base64url')}`;
}

function verify(token) {
  if (typeof token !== 'string') return null;
  const dot = token.lastIndexOf('.');
  if (dot === -1) return null;
  const data = token.slice(0, dot);
  const sig = Buffer.from(token.slice(dot + 1), 'base64url');
  const expected = mac(data);
  if (sig.length !== expected.length || !crypto.timingSafeEqual(sig, expected)) return null;
  try {
    const obj = JSON.parse(Buffer.from(data, 'base64url').toString());
    return obj.x > Date.now() / 1000 ? obj : null;
  } catch {
    return null;
  }
}

module.exports = { sign, verify };
