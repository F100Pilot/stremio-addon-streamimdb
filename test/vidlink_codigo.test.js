'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { web } = require('../net');
const vidlink = require('../providers/vidlink');

const pendura = o => new Promise((_, no) => {
  const fim = () => no(Object.assign(new Error('x'), { code: 'ECONNABORTED' }));
  setTimeout(fim, o.timeout); o.signal.addEventListener('abort', fim);
});
const enc = () => ({ status: 200, data: { result: 'segredo' } });
const bom = { status: 200, data: { stream: { deliveryType: 'dash', playlist: 'https://c.h/i.mpd' } } };
async function corre(tmdbId, encs, api = bom) {
  let n = 0;
  web.get = async (u, o) => {
    if (u.includes('enc-dec')) return (encs[n++] || pendura)(o);
    return u.includes('/api/b/') ? api : { status: 200, data: '<MPD><Representation height="480"/></MPD>' };
  };
  const r = await vidlink.resolve({ tmdbId, type: 'series', season: 1, episode: 1 });
  return { ok: !!r, n, ...vidlink.stats().recentes[0] };
}

test('Vidlink: insiste até 4 vezes no enc-dec e desiste aos 8s', async () => {
  const [a, b] = [await corre(71, [pendura, pendura, pendura, enc]), await corre(72, [])];
  assert.deepEqual([a.ok, a.n], [true, 4]); assert.ok(a.ms < 5500, `${a.ms}ms`);
  assert.deepEqual([b.ok, b.n, b.passo], [false, 4, 'enc-dec ECONNABORTED']); assert.ok(b.ms < 8600, `${b.ms}ms`);
  assert.equal(vidlink.stats().pedidos[4], 1, 'o /health diz qual dos pedidos ganhou');
});

test('Vidlink: com o enc-dec pendurado usa o código guardado do título', async () => {
  await corre(73, [enc]);
  let r = await corre(73, []);
  assert.deepEqual([r.ok, r.passo], [true, 'ok, código guardado']); assert.ok(r.ms < 3600, `${r.ms}ms`);
  r = await corre(73, [() => ({ status: 429, data: 'x' })]);
  assert.equal(r.passo, 'ok, código guardado', 'também se for recusado');
  r = await corre(73, [], { status: 403, data: 'segredo' });
  assert.deepEqual([r.ok, r.passo], [false, 'API 403, código guardado']);
  assert.equal((await corre(73, [enc])).passo, 'ok', 'o fresco tem prioridade');
  assert.equal((await corre(74, [() => ({ status: 429, data: 'x' })])).passo, 'enc-dec 429');
  assert.doesNotMatch(JSON.stringify(vidlink.stats()), /segredo/);
});
