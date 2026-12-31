'use strict';
// Resolver por browser, com Chromium a sério: a página só monta o endereço do vídeo
// em JavaScript — é exactamente o caso que nenhuma extracção estática apanha.
process.env.NODE_ENV = 'test';
process.env.ALLOW_PRIVATE = '1';          // o servidor de teste está em 127.0.0.1
process.env.BROWSER_TIMEOUT_MS = '8000';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const http = require('http');

const navegador = require('../providers/browser');
let srv, base;
const pedidos = [];

before(async () => {
  srv = http.createServer((req, res) => {
    pedidos.push(req.url);
    if (req.url.startsWith('/hls/')) { res.writeHead(200, { 'Content-Type': 'application/x-mpegURL' }); return res.end('#EXTM3U\n'); }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    // Sem m3u8 no HTML: só aparece depois de o JS correr.
    res.end('<html><body><script>setTimeout(function(){fetch("/hls/master.m3u8?t=1")},150)</script></body></html>');
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${srv.address().port}`;
});
after(async () => { await navegador.fechar(); srv.close(); });

test('o resolver por browser apanha o m3u8 que só o JavaScript pede', async () => {
  const est = navegador.estado();
  assert.ok(est.disponivel, `browser indisponível: ${est.motivo}`);
  const r = await navegador.resolve(`${base}/embed`, { ua: 'Mozilla/5.0 (X11; Linux x86_64)', referer: 'https://exemplo.test/' });
  assert.ok(r, 'devia ter encontrado o manifesto');
  assert.match(r.url, /\/hls\/master\.m3u8\?t=1$/);
  assert.equal(r.referer, `${base}/`);
  assert.ok(pedidos.some(u => u.startsWith('/hls/')), 'a página chegou mesmo a pedir o manifesto');
  assert.equal(navegador.estado().achados, 1);
});
