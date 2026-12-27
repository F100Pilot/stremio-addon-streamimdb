'use strict';
// Endereço privado (opcional): com ACCESS_KEY no .env, o addon só responde em
// /{chave}/manifest.json. O vídeo e as legendas não mudam: já levam tokens assinados, e
// os endereços guardados pelo Stremio têm de continuar a abrir.
const crypto = require('crypto');
const acessos = require('./acessos');

const ABERTAS = /^\/(hls|sg|seg|sub|dash|dseg|health|plays|version-check)(\/|$)/;
const hash = s => crypto.createHash('sha256').update(s).digest();
let recusados = 0;

// → { chave } ou { erro }; {} = desligado.
function lida() {
  const chave = process.env.ACCESS_KEY || '';
  if (!chave) return {};
  return /^[\w-]{16,128}$/.test(chave) ? { chave } : { erro: 'ACCESS_KEY inválida: 16 ou mais letras, números, - ou _' };
}

function middleware(req, res, next) {
  const { chave } = lida();
  if (!chave || ABERTAS.test(req.path)) return next();
  const [, primeiro, resto] = /^\/([^/?]*)(.*)$/s.exec(req.url) || [];
  if (primeiro && crypto.timingSafeEqual(hash(primeiro), hash(chave))) {
    if (!resto.startsWith('/')) return res.redirect(302, `/${chave}/`);
    req.url = resto;   // daqui para a frente é o endereço de sempre
    return next();
  }
  recusados++;
  acessos.recusado(req);
  // Quem ainda tem o endereço antigo vê uma lista vazia, e não um erro.
  res.set('Access-Control-Allow-Origin', '*');
  if (req.path.startsWith('/stream/')) return res.json({ streams: [] });
  res.status(404).type('text/plain').send('Addon privado.');
}

function status() {
  const { chave, erro } = lida();
  return { privado: !!chave, recusados, ...(erro && { erro }) };
}

module.exports = { middleware, status };
