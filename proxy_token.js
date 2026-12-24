'use strict';
const crypto = require('crypto');

// PROXY_SECRET deve ser definido em .env. Se não estiver, gera um aleatório
// por processo — e as listas que o Stremio tem guardadas deixam de abrir a cada
// reinício.
const SECRET = process.env.PROXY_SECRET || crypto.randomBytes(32).toString('hex');
const DAY_S = 24 * 60 * 60;
// Até 24/12/2026 os tokens não tinham validade. O Stremio reutiliza listas
// guardadas, por isso os antigos continuam a valer até esta data.
const LEGACY_UNTIL = Date.UTC(2027, 1, 1) / 1000;

const stats = { segredoFixo: !!process.env.PROXY_SECRET, renovados: 0, resolvidosNoPlay: 0, recusados: { assinatura: 0, expirado: 0 } };   // /health
const mac = data => crypto.createHmac('sha256', SECRET).update(data).digest();

function sign(obj, days = 1) {
  // Hora arredondada: o mesmo conteúdo dá o mesmo token durante uma hora.
  const x = (Math.floor(Date.now() / 3600e3) + 1) * 3600 + days * DAY_S;
  const data = Buffer.from(JSON.stringify({ ...obj, x })).toString('base64url');
  return `${data}.${mac(data).toString('base64url')}`;
}

// → { data, state }: 'ok', 'expirado' (é nosso, mas passou do prazo) ou
// 'assinatura' (não é nosso; `data` vem a null).
function read(token) {
  const bad = { data: null, state: 'assinatura' };
  if (typeof token !== 'string') return bad;
  const dot = token.lastIndexOf('.');
  if (dot === -1) return bad;
  const body = token.slice(0, dot);
  const sig = Buffer.from(token.slice(dot + 1), 'base64url');
  const expected = mac(body);
  if (sig.length !== expected.length || !crypto.timingSafeEqual(sig, expected)) return bad;
  try {
    const data = JSON.parse(Buffer.from(body, 'base64url').toString());
    return { data, state: (data.x ?? LEGACY_UNTIL) > Date.now() / 1000 ? 'ok' : 'expirado' };
  } catch {
    return bad;
  }
}

const verify = token => { const r = read(token); return r.state === 'ok' ? r.data : null; };

module.exports = { sign, read, verify, stats };
