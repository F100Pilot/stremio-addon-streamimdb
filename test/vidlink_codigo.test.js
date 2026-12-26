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

test('Vidlink: código guardado — logo se for de há pouco, senão só se o enc-dec falhar', async () => {
  const relogio = Date.now; let salto = 0; Date.now = () => relogio() + salto;
  try {
    await corre(73, [enc]);
    let r = await corre(73, [enc]);
    assert.deepEqual([r.ok, r.n, r.passo], [true, 0, 'ok, código guardado'], 'de há pouco: nem se pergunta');
    salto += 5 * 60000; r = await corre(73, []);
    assert.deepEqual([r.ok, r.passo], [true, 'ok, código guardado']); assert.ok(r.ms < 3600, `${r.ms}ms`);
    assert.deepEqual(vidlink.stats().guardados[0], { min: 5, ok: true });
    assert.equal((await corre(73, [enc])).passo, 'ok', 'o fresco tem prioridade');
    salto += 5 * 60000; r = await corre(73, [() => ({ status: 429, data: 'x' })], { status: 200, data: {} });
    assert.deepEqual([r.ok, r.passo], [false, 'API 200 sem stream, código guardado']);
    assert.deepEqual(vidlink.stats().guardados[0], { min: 5, ok: false });
    assert.equal((await corre(73, [() => ({ status: 429, data: 'x' })])).passo, 'enc-dec 429', 'recusado: não volta a servir');
  } finally { Date.now = relogio; }
  assert.doesNotMatch(JSON.stringify(vidlink.stats()), /segredo/);
});

test('Vidlink: depois de falhar insiste em segundo plano, com limites', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const passa = async () => { t.mock.timers.tick(30000); for (let i = 0; i < 20; i++) await new Promise(setImmediate); };
  const mau = () => ({ status: 429, data: 'x' });
  let n = 0, vivo = false;
  const rede = async u => { if (!u.includes('enc-dec')) return u.includes('/api/b/') ? bom : { status: 200, data: '<MPD><Representation height="480"/></MPD>' }; n++; return vivo ? enc() : mau(); };
  web.get = rede;
  for (let i = 0; i < 14; i++) await passa();          // esgota as dos testes anteriores
  n = 0; const pede = id => vidlink.resolve({ tmdbId: id, type: 'movie' });
  await pede(81); await pede(81); assert.equal(n, 2);
  await passa(); assert.equal(n, 3, 'uma insistência por título, não uma por pedido');
  vivo = true; await passa(); assert.equal(n, 4);
  await passa(); assert.equal(n, 4, 'pára quando consegue');
  assert.equal((await pede(81))?.length, 1); assert.equal(n, 4, 'reabrir usa o que ficou pronto');
  assert.equal(vidlink.stats().insistencias.conseguidas, 1);

  vivo = false; n = 0; await pede(82); for (let i = 0; i < 15; i++) await passa();
  assert.equal(n, 1 + 10, 'desiste ao fim de 5 minutos');
  n = 0; for (let i = 100; i < 120; i++) await pede(i);
  await passa(); assert.ok(n > 20 && n <= 30, 'no máximo 10 títulos ao mesmo tempo');
});
