'use strict';
process.env.STREAM_PROBE = 'off';
const { test } = require('node:test');
const assert = require('node:assert');
const { web, isPrivate } = require('../net');
const http = require('http');

test('IPs locais recusados, públicos aceites', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.0.149', '172.20.0.1', '100.100.100.100', '169.254.169.254', '0.0.0.0', '::1', '::', 'fd7a:115c:a1e0::53', 'fe80::1', '::ffff:192.168.1.1']) assert.ok(isPrivate(ip), ip);
  for (const ip of ['1.1.1.1', '100.63.0.1', '172.32.0.1', '2606:4700:4700::1111']) assert.ok(!isPrivate(ip), ip);
});

test('o cliente HTTP não chega à rede local: IP, nome ou redireccionamento', async () => {
  const s = http.createServer((q, r) => r.end('segredo'));
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  const p = s.address().port;
  for (const u of [`http://127.0.0.1:${p}/`, `http://localhost:${p}/`, `http://[::ffff:127.0.0.1]:${p}/`, `http://2130706433:${p}/`]) {
    await assert.rejects(web.get(u, { timeout: 3000 }), /endereço local recusado/, u);
  }
  s.close();
});

test('VixSrc: pede como o leitor do site e acha outra forma se der 403', async () => {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  let fhd = false, aceita = () => true, n = 0;
  require.cache[require.resolve('../tmdb')] = { exports: { convertImdbToTmdb: async () => ({ id: 11, originalLanguage: 'en' }) } };
  web.get = async url => {
    if (url.includes('vixsrc.to/api')) return { status: 200, data: { src: '/embed/1' } };
    if (url.includes('/embed/')) return { status: 200, data: `window.masterPlaylist = { params: { 'token': 'segredo', 'expires': '${exp}', 'asn': '7' }, url: 'https://vixsrc.to/playlist/9?b=1' } window.canPlayFHD = ${fhd}` };
    if (url.includes('/playlist/')) { n++; return aceita(new URL(url).searchParams) ? { status: 200, data: '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,LANGUAGE="eng",URI="a"\n#EXT-X-MEDIA:TYPE=SUBTITLES,LANGUAGE="eng",NAME="English",URI="s"\n#EXT-X-STREAM-INF:RESOLUTION=1280x720\nv\n' } : { status: 403, data: '' }; }
    if (url.includes('enc-dec')) return { status: 200, data: { result: 'E' } };
    if (url.includes('vidlink.pro/api')) return { status: 200, data: { stream: { deliveryType: 'dash', requiresProxy: true, playlist: 'https://sacdn.h.com/dash/X_1080_h265/i.mpd', playlistHeaders: { Cookie: 'a=b' }, captions: [{ language: 'Português', url: 'https://v/morta' }, { language: 'English', url: 'https://v/viva' }] } } };
    if (url.startsWith('https://v/')) return { status: url.endsWith('morta') ? 404 : 206 };
    if (url.includes('/subtitles/')) return { status: 200, data: { subtitles: ['spa', 'por', 'eng', 'pob', 'por'].map((lang, i) => ({ url: 'https://s/' + i, lang })) } };
    throw new Error('inesperado: ' + url);
  };
  const d = require('../datacenter_scraper');
  const vix = async () => (await d.fetchFromDatacenterSources('tt1', 'movie')).find(s => s.source === 'VixSrc');
  let q = new URL((await vix()).url).searchParams;
  assert.equal(q.get('asn'), '7'); assert.equal(q.get('b'), '1'); assert.equal(q.get('h'), null);
  fhd = true; assert.equal(new URL((await vix()).url).searchParams.get('h'), '1');
  fhd = false; aceita = p => p.get('h') === '1'; assert.ok(await vix());
  n = 0; await vix(); assert.equal(n, 1, 'fica com a forma que funcionou');
  aceita = () => false; assert.equal(await vix(), undefined, 'recusada → fora da lista');
  const c = await d.checkVixsrc(11); assert.equal(c.ok, false); assert.doesNotMatch(JSON.stringify(c), /segredo/);
  aceita = () => true;

  // Lista completa: legendas da fonte primeiro, externas só nas línguas em falta.
  const { get } = require('../addon');
  const r = (await get('stream', 'series', 'tt1:1:2')).streams;
  const langs = n => r.find(s => s.title.includes(n)).subtitles.map(s => s.lang).join();
  assert.equal(langs('VixSrc'), 'eng,por,por,pob');
  assert.equal(langs('Vidlink'), 'eng,por,por,pob', 'a legenda apagada (404) dá lugar às externas');
  assert.ok(r.some(s => /720p · Vidlink/.test(s.title)) && r.some(s => /1080p · Vidlink/.test(s.title)));
  for (const id of ['tt1:../../x:1', 'tt1/../', 'ttabc', 'tt1:1']) assert.deepEqual((await get('stream', 'series', id)).streams, [], id);
});

test('renovar uma fonte: só ids e fontes conhecidas', async () => {
  const { renewSource } = require('../datacenter_scraper');
  assert.match((await renewSource('tt1:1:2', 'VixSrc')).url, /vixsrc\.to\/playlist/);
  assert.equal((await renewSource('tt1', 'Vidlink')).kind, 'dash');
  for (const [i, f] of [['tt1/../x', 'VixSrc'], ['tt1', 'constructor'], [undefined, undefined]]) assert.equal(await renewSource(i, f), null);
});

test('health: um soluço do Vidlink não dá email; 3 falhas seguidas dão', async () => {
  const axios = require('axios'), avisos = [];
  process.env.ALERT_WEBHOOK = 'https://aviso/'; axios.post = async (_, b) => { avisos.push(b.text); };
  const antes = web.get; let vivo = false;
  web.get = async (u, o) => (u.includes('vidlink.pro/api') && !vivo ? { status: 200, data: null } : antes(u, o));
  const { healthCheck } = require('../health');
  await healthCheck(); await healthCheck(); vivo = true; await healthCheck();
  assert.equal(avisos.length, 0);
  vivo = false; for (let i = 0; i < 5; i++) await healthCheck();
  assert.equal(avisos.length, 1); assert.match(avisos[0], /Fonte em baixo/);
  vivo = true; await healthCheck(); await healthCheck();
  assert.equal(avisos.length, 2); assert.match(avisos[1], /reposta/);
});
