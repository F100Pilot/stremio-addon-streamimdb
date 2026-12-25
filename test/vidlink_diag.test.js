'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { web } = require('../net');
const vidlink = require('../providers/vidlink');

test('Vidlink: o /health diz em que passo falhou, sem títulos nem texto de fora', async () => {
  const erro = code => Object.assign(new Error('segredo https://x/?token=1'), { code });
  const dash = { deliveryType: 'dash', playlist: 'https://c.h/i.mpd' };
  let enc, api, cdn;
  web.get = async u => {
    const r = u.includes('enc-dec') ? enc : u.includes('/api/b/') ? api : cdn;
    if (r instanceof Error) throw r;
    return r;
  };
  const casos = [
    ['enc-dec 429', { status: 429, data: 'segredo' }],
    ['enc-dec ETIMEDOUT', erro('ETIMEDOUT')],
    ['API 404', 0, { status: 404, data: 'segredo' }],
    ['API ECONNABORTED', 0, erro('ECONNABORTED')],
    ['API 502', 0, Object.assign(erro('ERR_BAD_RESPONSE'), { response: { status: 502 } })],
    ['API 200 sem stream', 0, { status: 200, data: { erro: 'segredo' } }],
    ['sem playlist utilizável', 0, { status: 200, data: { stream: { deliveryType: 'segredo', qualities: { segredo: {} } } } }],
    ['manifesto 403', 0, 0, { status: 403, data: 'segredo' }],
    ['ok, manifesto lento', 0, 0, erro('ECONNABORTED')],
    ['ok', 0, 0, { status: 200, data: '<MPD><Representation height="480"/></MPD>' }],
  ];
  for (const [passo, e, a, c] of casos) {
    enc = e || { status: 200, data: { result: 'E' } };
    api = a || { status: 200, data: { stream: dash } };
    cdn = c;
    const r = await vidlink.resolve({ tmdbId: 987654, type: 'movie' });
    const s = vidlink.stats();
    assert.equal(s.recentes[0].passo, passo);
    assert.equal(s.passos[passo], 1);
    assert.equal(!!r, passo.startsWith('ok'), passo);
  }
  const s = vidlink.stats();
  assert.doesNotMatch(JSON.stringify(s), /segredo|987654|https?:/);

  // O teste de saúde não se mistura com os títulos pedidos, mas diz o passo.
  enc = { status: 429, data: '' };
  assert.match((await vidlink.check(1)).message, /enc-dec 429/);
  assert.equal(vidlink.stats().passos['enc-dec 429'], 1);

  for (let i = 0; i < 30; i++) await vidlink.resolve({ tmdbId: 1, type: 'movie' });
  assert.equal(vidlink.stats().recentes.length, 20, 'não cresce sem fim');
});

test('Vidlink: insiste uma vez no enc-dec pendurado, no 504 e na resposta sem vídeo', async () => {
  const bom = { status: 200, data: { stream: { deliveryType: 'dash', playlist: 'https://c.h/i.mpd' } } };
  const e504 = () => { throw Object.assign(new Error('x'), { code: 'ERR_BAD_RESPONSE', response: { status: 504 } }); };
  const corre = async (encs, apis) => {
    const n = { enc: 0, api: 0 };
    web.get = async (u, o) => {
      if (u.includes('enc-dec')) return encs[n.enc++](o);
      if (u.includes('/api/b/')) return apis[n.api++]();
      return { status: 200, data: '<MPD><Representation height="480"/></MPD>' };
    };
    const r = await vidlink.resolve({ tmdbId: 5, type: 'movie' });
    return { ok: !!r, ...n, ...vidlink.stats().recentes[0] };
  };
  const enc = () => ({ status: 200, data: { result: 'E' } });
  const vazio = () => ({ status: 200, data: {} });
  const pendura = o => new Promise((_, no) => o.signal.addEventListener('abort', () => no(new Error('largado'))));

  let r = await corre([enc], [() => bom]);
  assert.deepEqual([r.ok, r.enc, r.api, r.tentativas], [true, 1, 1, 1], 'a correr bem, nem um pedido a mais');
  r = await corre([pendura, enc], [() => bom]);
  assert.deepEqual([r.ok, r.enc], [true, 2]); assert.ok(r.ms < 4500, `${r.ms}ms`);
  r = await corre([enc], [e504, () => bom]);
  assert.deepEqual([r.ok, r.api, r.passo, r.tentativas], [true, 2, 'ok', 2]);
  r = await corre([enc], [vazio, () => bom]);
  assert.deepEqual([r.ok, r.api], [true, 2]);
  r = await corre([enc], [e504, e504]);
  assert.deepEqual([r.ok, r.api, r.passo], [false, 2, 'API 504'], 'só uma repetição');
  r = await corre([enc], [() => ({ status: 404, data: '' })]);
  assert.deepEqual([r.ok, r.api], [false, 1], 'uma recusa clara não se repete');
});
