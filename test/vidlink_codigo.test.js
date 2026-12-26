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
  return { ok: !!r?.length, n, ...vidlink.stats().recentes[0] };
}

test('Vidlink: insiste até 4 vezes no enc-dec e desiste aos 8s', async () => {
  const [a, b] = [await corre(71, [pendura, pendura, pendura, enc]), await corre(72, [])];
  assert.deepEqual([a.ok, a.n], [true, 4]); assert.ok(a.ms < 5500, `${a.ms}ms`);
  assert.deepEqual([b.ok, b.n, b.passo], [false, 4, 'enc-dec ECONNABORTED']); assert.ok(b.ms < 8600, `${b.ms}ms`);
  assert.equal(vidlink.stats().pedidos[4], 1, 'o /health diz qual dos pedidos ganhou');
});

test('Vidlink: o código guardado só serve enquanto é recente', async () => {
  const relogio = Date.now; let salto = 0; Date.now = () => relogio() + salto;
  const mau = () => ({ status: 429, data: 'x' });
  try {
    await corre(73, [enc]);
    let r = await corre(73, [enc]);
    assert.deepEqual([r.ok, r.n, r.passo], [true, 0, 'ok, código guardado'], 'de há pouco: nem se pergunta');
    salto += 3 * 60000; r = await corre(73, [pendura, pendura, pendura, enc]);
    assert.deepEqual([r.ok, r.n, r.passo], [true, 4, 'ok'], 'velho: espera-se por um novo, sem encurtar');
    salto += 3 * 60000; assert.equal((await corre(73, [mau])).passo, 'enc-dec 429', 'velho nunca se usa');
    await corre(73, [enc]); await corre(73, [], { status: 200, data: {} });
    assert.equal((await corre(73, [mau])).passo, 'enc-dec 429', 'recusado: não volta a servir');
  } finally { Date.now = relogio; }
  assert.doesNotMatch(JSON.stringify(vidlink.stats()), /segredo/);
});
