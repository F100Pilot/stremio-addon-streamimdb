'use strict';
// A protecção da rede de casa: o browser não pode ser usado para chegar a IPs privados.
// (Sem ALLOW_PRIVATE, ao contrário do outro ficheiro.)
process.env.NODE_ENV = 'test';
process.env.BROWSER_TIMEOUT_MS = '4000';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const http = require('http');

const navegador = require('../providers/browser');
let srv, base;
const pedidos = [];

before(async () => {
  srv = http.createServer((req, res) => { pedidos.push(req.url); res.writeHead(200).end('<html></html>'); });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${srv.address().port}`;
});
after(async () => { await navegador.fechar(); srv.close(); });

test('o browser recusa a rede local: nenhum pedido lá chega', async () => {
  assert.ok(navegador.estado().disponivel, 'browser indisponível');
  const r = await navegador.resolve(`${base}/embed`, { ua: 'x' });
  assert.equal(r, null);
  assert.deepEqual(pedidos, [], 'o servidor local não devia ter recebido nada');
});
