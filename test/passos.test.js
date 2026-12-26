'use strict';
process.env.OPENSUBTITLES = 'off';
process.env.STREAM_PROBE = 'off';
const test = require('node:test');
const assert = require('node:assert');
const { web } = require('../net');
require.cache[require.resolve('../tmdb')] = { exports: { convertImdbToTmdb: async () => ({ id: 11, originalLanguage: 'en' }), movieRuntime: async () => null } };
const d = require('../providers');
const { get } = require('../addon');

const M3U8 = '#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=1280x720\nv\n';
const erro = code => { throw Object.assign(new Error('segredo https://x/?token=1'), { code }); };
const titulo = { tmdbId: 987654, type: 'movie' };

test('VidRock e VidNest: o /health diz onde parou cada procura, só com códigos', async () => {
  let api, cdn;
  web.get = async u => (/vidrock\.net\/api|promox\.vidnest/.test(u) ? api(u) : /cdn\.t/.test(u) ? cdn() : { status: 404, data: '' });
  const url = 'https://cdn.t/m.m3u8', bom = () => ({ status: 200, data: M3U8 });
  const rock = lanes => () => ({ status: 200, data: lanes }), nest = o => () => ({ status: 200, data: JSON.stringify(o) });
  // [passo, API, CDN, resultado]: [] = "não tem o título"; null = falhou.
  const casos = {
    VidRock: [
      ['ok', rock({ A: { url } }), bom, 1],
      ['API 404', () => ({ status: 404, data: 'segredo' }), bom, []],
      ['sem lanes', rock({ segredo: { url: null } }), bom, []],
      ['API 429', () => ({ status: 429, data: 'segredo' }), bom, null],
      ['API ECONNABORTED', () => erro('ECONNABORTED'), bom, null],
      ['desencriptação falhou', rock({ A: { url: 'segredo' } }), bom, null],
      ['lanes 403', rock({ A: { url }, B: { url } }), () => ({ status: 403, data: 'segredo' }), null],
      ['lanes ECONNABORTED', rock({ A: { url } }), () => erro('ECONNABORTED'), null],
    ],
    VidNest: [
      ['ok flixhq', nest({ url }), bom, 1],
      ['flixhq 500 / ok allmovies', u => (u.includes('flixhq') ? { status: 500, data: '' } : nest({ url })()), bom, 1],
      ['flixhq 404 / allmovies 404 / yflix 404', () => ({ status: 404, data: 'segredo' }), bom, []],
      ['flixhq sem HLS / allmovies sem HLS / yflix sem HLS', nest({ streams: [] }), bom, []],
      ['flixhq ECONNABORTED / allmovies 404 / yflix 404', u => (u.includes('flixhq') ? erro('ECONNABORTED') : { status: 404, data: '' }), bom, null],
      ['flixhq manifesto 403 / allmovies manifesto 403 / yflix manifesto 403', nest({ url }), () => ({ status: 403, data: 'segredo' }), null],
    ],
  };
  for (const [nome, lista] of Object.entries(casos)) {
    for (const [passo, a, c, quer] of lista) {
      api = a; cdn = c;
      const r = await d.get(nome).resolve(titulo), s = d.stats()[nome.toLowerCase()];
      assert.equal(s.recentes[0].passo, passo); assert.equal(s.passos[passo], 1);
      if (quer === 1) assert.equal(r.length, 1, passo); else assert.deepEqual(r, quer, passo);
    }
    assert.doesNotMatch(JSON.stringify(d.stats()[nome.toLowerCase()]), /segredo|987654|https?:/);
  }
  api = () => ({ status: 404, data: '' });
  assert.equal((await d.get('VidRock').check(1)).ok, false, 'uma lista vazia não é OK'); assert.equal((await d.get('VidNest').check(1)).ok, false);
});

test('uma fonte que falhou volta a procurar-se aos 20s; a que não tem o título fica 5 min', async () => {
  const relogio = Date.now; let salto = 0; Date.now = () => relogio() + salto;
  const orig = new Map(d.all().map(p => [p, p.resolve])), n = {};
  web.get = async () => ({ status: 404, data: '' });
  const resposta = { VixSrc: [{ url: 'https://c/v', kind: 'hls', quality: '720p', referer: 'https://c/', subtitles: [], masterBody: M3U8 }], Vidlink: [], VidRock: [], VidNest: null };
  for (const p of d.all()) p.resolve = async () => { n[p.name] = (n[p.name] || 0) + 1; return resposta[p.name] ?? null; };
  try {
    const tem = async id => (await get('stream', 'movie', id)).streams.some(s => /VidNest/.test(s.title));
    assert.equal(await tem('tt70'), false); assert.equal(n.VidNest, 1);
    resposta.VidNest = resposta.VixSrc; salto = 21000;
    assert.equal(await tem('tt70'), true, 'aos 21s a lista já traz a que tinha falhado');
    assert.equal(n.VidRock, 1, 'a que respondeu que não tem não se incomoda outra vez');

    resposta.VidNest = []; assert.equal(await tem('tt71'), false);
    const antes = n.VixSrc; salto += 60000; await tem('tt71');
    assert.equal(n.VixSrc, antes, 'todas responderam: a lista fica guardada');
  } finally { Date.now = relogio; for (const [p, r] of orig) p.resolve = r; }
});

test('VidRock: legendas penduradas não seguram o vídeo; a tempo, vêm com ele', async () => {
  let demora = 0;
  web.get = async u => {
    if (u.includes('sub.vdrk.site')) { await new Promise(r => setTimeout(r, demora)); return { status: 200, data: [{ label: 'English', file: 'https://cdn.t/en.vtt' }] }; }
    if (u.includes('vidrock.net/api')) { await new Promise(r => setTimeout(r, 300)); return { status: 200, data: { A: { url: 'https://cdn.t/m.m3u8' } } }; }
    return { status: 200, data: M3U8 };
  };
  const mede = async () => { const t = Date.now(), [s] = await d.get('VidRock').resolve(titulo); return { n: s.subtitles.length, ms: Date.now() - t }; };
  assert.equal((await mede()).n, 1);
  demora = 900; let r = await mede(); assert.equal(r.n, 1, 'um pouco lentas ainda contam'); assert.ok(r.ms < 1150, `pedidas ao mesmo tempo que o vídeo: ${r.ms}ms`);
  demora = 4000; r = await mede(); assert.equal(r.n, 0); assert.ok(r.ms < 1800, `${r.ms}ms`);
});

test('VidRock: recusado ou sem lanes, tenta outra vez antes de desistir', async () => {
  let n, seq; const recusa = { status: 403, data: 'x' }, abre = { status: 200, data: M3U8 };
  web.get = async u => {
    if (u.includes('vidrock.net/api')) { n++; return { status: 200, data: seq[n - 1] === 'vazio' ? {} : { A: { url: 'https://cdn.t/m.m3u8' } } }; }
    return u.includes('cdn.t') ? (seq[n - 1] === 'ok' ? abre : recusa) : { status: 404, data: '' };
  };
  const corre = async s => { n = 0; seq = s; const r = await d.get('VidRock').resolve(titulo); return [n, r && r.length, d.stats().vidrock.recentes[0].passo]; };
  assert.deepEqual(await corre(['ok']), [1, 1, 'ok']);
  assert.deepEqual(await corre(['nao', 'ok']), [2, 1, 'ok à 2.ª']);
  assert.deepEqual(await corre(['vazio', 'ok']), [2, 1, 'ok à 2.ª']);
  assert.deepEqual(await corre(['nao', 'nao']), [2, null, 'lanes 403']);
  assert.deepEqual(await corre(['vazio', 'vazio']), [2, 0, 'sem lanes']);
});

test('uma fonte que falhou repete-se sozinha, até ao vídeo e com limites', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const assenta = async () => { for (let i = 0; i < 30; i++) await new Promise(setImmediate); };
  const passa = async () => { t.mock.timers.tick(30000); await assenta(); };
  const orig = new Map(d.all().map(p => [p, p.resolve])), n = {}, resposta = {};
  for (const p of d.all()) p.resolve = async () => { n[p.name] = (n[p.name] || 0) + 1; return resposta[p.name] ?? null; };
  const video = [{ url: 'https://c/v', kind: 'hls', quality: '720p', referer: 'https://c/', subtitles: [] }];
  const pede = (id, f) => d.renewSource(id, f, '');
  try {
    for (const f of ['Vidlink', 'VidRock', 'VidNest']) {
      const s = () => d.stats()[f.toLowerCase()].insistencias, antes = { ...s() };
      n[f] = 0; resposta[f] = null;
      assert.equal(await pede('tt80', f), null); await passa(); assert.equal(n[f], 2, f);
      resposta[f] = video; await passa(); assert.equal(n[f], 3);
      await passa(); assert.equal(n[f], 3, 'pára quando consegue');
      assert.ok(await pede('tt80', f)); assert.equal(n[f], 3, 'reabrir usa o que ficou pronto');
      assert.equal(s().conseguidas, antes.conseguidas + 1);
      resposta[f] = []; n[f] = 0; await pede('tt81', f); await passa(); assert.equal(n[f], 1, 'não tem o título: não se insiste');
      resposta[f] = null; n[f] = 0; await pede('tt82', f); for (let i = 0; i < 14; i++) await passa();
      assert.equal(n[f], 1 + 10, 'desiste ao fim de 5 minutos');
      n[f] = 0; for (let i = 100; i < 120; i++) await pede(`tt${i}`, f);
      await passa(); assert.ok(n[f] > 20 && n[f] <= 25, 'no máximo 5 títulos por fonte');
      for (let i = 0; i < 14; i++) await passa();
    }
    n.VixSrc = 0; await pede('tt83', 'VixSrc'); await passa(); assert.equal(n.VixSrc, 1, 'as rápidas não');
  } finally { for (const [p, r] of orig) p.resolve = r; }
});
