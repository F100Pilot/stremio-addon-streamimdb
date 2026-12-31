'use strict';
process.env.BROWSER_RESOLVER = 'off';   // o resolver por browser tem testes próprios
process.env.STREAM_PROBE = 'off';
const { test } = require('node:test');
const assert = require('node:assert');
const { web, isPrivate, hedged } = require('../net');
const http = require('http');

test('IPs locais recusados, públicos aceites', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.0.149', '172.20.0.1', '100.100.100.100', '169.254.169.254', '0.0.0.0', '::1', '::', 'fd7a:115c:a1e0::53', 'fe80::1', '::ffff:192.168.1.1', '::127.0.0.1', '2002:c0a8:1::1', '64:ff9b:1::7f00:1', '2001::1', 'fec0::1']) assert.ok(isPrivate(ip), ip);
  for (const ip of ['1.1.1.1', '100.63.0.1', '172.32.0.1', '2606:4700:4700::1111', '2001:4860:4860::8888', '::ffff:1.1.1.1']) assert.ok(!isPrivate(ip), ip);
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

test('um pedido pendurado não segura o manifesto: o segundo ganha', async () => {
  let n = 0, abortados = 0;
  const pendura = signal => new Promise((_, no) => signal.addEventListener('abort', () => { abortados++; no(new Error('abortado')); }));
  assert.equal(await hedged(s => (++n < 3 ? pendura(s) : Promise.resolve('ok')), 20), 'ok');
  assert.equal(n, 3); assert.equal(abortados, 2, 'os pendurados são largados');
  n = 0; assert.equal(await hedged(async () => { n++; return 'ok'; }, 20), 'ok');
  await new Promise(r => setTimeout(r, 40)); assert.equal(n, 1, 'uma resposta rápida não gasta outro pedido');
  await assert.rejects(hedged(async () => { throw new Error('em baixo'); }, 5), /em baixo/);
});

test('VixSrc: pede como o leitor do site e acha outra forma se der 403', async () => {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  let fhd = false, aceita = () => true, n = 0;
  require.cache[require.resolve('../tmdb')] = { exports: { convertImdbToTmdb: async () => ({ id: 11, originalLanguage: 'en' }) } };
  web.get = async url => {
    if (url.includes('vixsrc.to/api')) return { status: 200, data: { src: '/embed/1' } };
    if (url.includes('/embed/')) return { status: 200, data: `window.masterPlaylist = { params: { 'token': 'segredo', 'expires': '${exp}', 'asn': '7' }, url: 'https://vixsrc.to/playlist/9?b=1' } window.canPlayFHD = ${fhd}` };
    if (url.includes('/playlist/')) { n++; return aceita(new URL(url).searchParams) ? { status: 200, data: '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,LANGUAGE="eng",URI="a"\n#EXT-X-MEDIA:TYPE=SUBTITLES,LANGUAGE="eng",NAME="English",URI="s"\n#EXT-X-STREAM-INF:RESOLUTION=1280x720\nv\n' } : { status: 403, data: '' }; }
    if (url.includes('enc-dec.app/api/enc')) return { status: 200, data: { result: 'E' } };
    if (url.includes('vidlink.pro/api')) return { status: 200, data: { stream: { deliveryType: 'dash', requiresProxy: true, playlist: 'https://sacdn.h.com/dash/X_1080_h265/i.mpd', playlistHeaders: { Cookie: 'a=b' }, captions: [{ language: 'Português', url: 'https://v/morta' }, { language: 'English', url: 'https://v/viva' }] } } };
    if (url.includes('/sacdn/')) return { status: 200, data: '<MPD><Representation height="1080"/><Representation height="480"/></MPD>' };
    if (url.startsWith('https://v/')) return { status: url.endsWith('morta') ? 404 : 206 };
    if (url.includes('/subtitles/')) return { status: 200, data: { subtitles: ['spa', 'por', 'eng', 'pob', 'por'].map((lang, i) => ({ url: 'https://s/' + i, lang })) } };
    // VidRock
    if (url.includes('vidrock.net/api/')) return { status: 200, data: { Atlas: { url: 'https://hls.vdrk.test/master.m3u8', language: 'English', flag: 'us', type: 'sub' } } };
    if (url.includes('hls.vdrk.test/')) return { status: 200, data: '#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=1920x1080\nv\n' };
    if (url.includes('sub.vdrk.site')) return { status: 200, data: [{ file: 'https://sub.vdrk.site/en.vtt', label: 'English' }] };
    // VidNest (v2: resposta em claro no mock, sem cifra — o código aceita v!=2 como plain)
    if (url.includes('promox.vidnest.fun/')) return { status: 200, data: JSON.stringify({ url: 'https://cdn.vidnest.test/master.m3u8', subtitles: [{ url: 'https://cdn.vidnest.test/en.vtt', language: 'English' }] }) };
    if (url.includes('cdn.vidnest.test/master')) return { status: 200, data: '#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=1280x720\nv\n' };
    throw new Error('inesperado: ' + url);
  };
  const d = require('../providers');
  const vix = async () => (await d.fetchSources('tt1', 'movie')).find(s => s.source === 'VixSrc');
  let q = new URL((await vix()).url).searchParams;
  assert.equal(q.get('asn'), '7'); assert.equal(q.get('b'), '1'); assert.equal(q.get('h'), null);
  fhd = true; assert.equal(new URL((await vix()).url).searchParams.get('h'), '1');
  fhd = false; aceita = p => p.get('h') === '1'; assert.ok(await vix());
  n = 0; await vix(); assert.equal(n, 1, 'fica com a forma que funcionou');
  aceita = () => false; assert.equal(await vix(), undefined, 'recusada → fora da lista');
  const c = await d.get('VixSrc').check(11); assert.equal(c.ok, false); assert.doesNotMatch(JSON.stringify(c), /segredo/);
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
  const { renewSource } = require('../providers');
  assert.match((await renewSource('tt1:1:2', 'VixSrc')).url, /vixsrc\.to\/playlist/);
  assert.equal((await renewSource('tt1', 'Vidlink')).kind, 'dash');
  for (const [i, f] of [['tt1/../x', 'VixSrc'], ['tt1', 'constructor'], [undefined, undefined]]) assert.equal(await renewSource(i, f), null);
});

test('fontes: contrato, e uma que rebente não leva as outras', async () => {
  const d = require('../providers');
  // Os nomes vão dentro dos endereços já entregues ao Stremio.
  assert.deepEqual(d.all().map(p => p.name).slice(0, 2), ['VixSrc', 'Vidlink']);
  for (const p of d.all()) {
    const r = await p.resolve({ imdbId: 'tt1', title: 'X', year: 2020, tmdbId: 11, type: p.types[0], season: 1, episode: 2 });
    for (const s of r || []) { assert.match(s.url, /^https:/); assert.ok(p.formats.includes(s.kind || 'hls')); assert.ok(s.quality); }
  }
  const boa = { name: 'X', types: ['movie'], formats: ['hls'], resolve: () => null, check: () => null };
  for (const [k, v] of [['name', ''], ['types', ['anime']], ['formats', []], ['resolve', null], ['check', null]]) assert.throws(() => d.register({ ...boa, [k]: v }), new RegExp(k));
  assert.throws(() => d.register(d.get('VixSrc')), /repetida/);
  const vix = d.get('VixSrc'), antes = vix.resolve;
  vix.resolve = () => { throw new Error('rebentou'); };
  const semVix = (await d.fetchSources('tt30', 'movie')).map(s => s.source);
  assert.ok(!semVix.includes('VixSrc'), 'VixSrc rebentou e não aparece');
  assert.ok(semVix.includes('Vidlink'), 'Vidlink sobrevive');
  vix.resolve = antes;
});

test('Internet Archive: só filmes livres, inteiros, por endereço directo', async () => {
  delete require.cache[require.resolve('../providers/archive')];   // sem a lista de filmes abertos já tentada
  const ia = require('../providers/archive'), antes = web.get, pedidos = [];
  require('../tmdb').movieRuntime = async () => 100;
  const f = (name, height, extra) => ({ name, height: String(height), length: '6000', size: '2000000000', format: 'h.264', ...extra });
  let doc = { identifier: 'a', title: 'The General (1926)', year: 1926, licenseurl: 'http://creativecommons.org/publicdomain/mark/1.0/' };
  let files = [f('x 480.mp4', 480), f('x 720.mp4', 720), f('trailer.mp4', 1080, { length: '120' }), f('x.mkv', 1080), f('pesado.mp4', 1080, { size: '20000000000' })];
  web.get = async (u, o) => {
    if (!u.includes('archive.org')) return antes(u, o);
    pedidos.push(u);
    if (u.includes('/metadata/')) return { status: 200, data: { files } };
    return { status: 200, data: { response: { docs: String(o.params).includes('open-film-trust') ? [{ ...doc, identifier: 'livre', title: 'Sintel', year: 2010 }] : [doc] } } };
  };
  const t = { imdbId: 'tt1', tmdbId: 1, title: 'The General', originalTitle: 'The General', year: 1926 };
  assert.deepEqual(await ia.resolve(t), [{ url: 'https://archive.org/download/a/x%20720.mp4', kind: 'file', quality: '720p', subtitles: [] }]);
  assert.match((await ia.resolve({ ...t, title: 'Sintel', originalTitle: 'Sintel', year: 2010 }))[0].url, /\/livre\//);
  const n = pedidos.length;
  assert.equal(await ia.resolve({ ...t, title: 'King Kong', originalTitle: 'King Kong', year: 1933 }), null);
  assert.equal(pedidos.length, n, 'um filme protegido nem chega a ser procurado');
  const bom = doc;
  for (const mau of [{ title: 'The Generals' }, { year: 1910 }, { licenseurl: 'http://x/' }, { 'external-identifier': 'urn:imdb:tt2' }]) { doc = { ...bom, ...mau }; assert.equal(await ia.resolve(t), null, JSON.stringify(mau)); }
  doc = bom; files = [f('parte1.mp4', 480, { length: '3000' })]; assert.equal(await ia.resolve(t), null, 'só uma parte');
  web.get = async () => ({ status: 429, headers: { 'retry-after': '1' } });
  await assert.rejects(ia.resolve(t), /429/); await assert.rejects(ia.resolve(t), /em pausa/);
  web.get = antes;

  // Na lista: endereço directo, sem entrada "720p" repetida.
  const reg = require('../providers').get('Internet Archive'), antesR = reg.resolve;
  reg.resolve = async () => [{ url: 'https://archive.org/download/a/x.mp4', kind: 'file', quality: '1080p', subtitles: [] }];
  const s = (await require('../addon').get('stream', 'movie', 'tt40')).streams.filter(x => /Internet Archive/.test(x.title));
  assert.equal(s.length, 1); assert.equal(s[0].url, 'https://archive.org/download/a/x.mp4');
  reg.resolve = antesR;
});

test('Vidlink: resolução verdadeira, melhor alternativa, e na lista só com vídeo', async () => {
  const d = require('../providers'), antes = web.get;
  let stream, demora = 0;
  const dash = (n, extra) => ({ type: 'dash', deliveryType: 'dash', requiresProxy: true, playlist: `https://c/${n}/i.mpd`, headers: { Cookie: 'x' }, playlistHeaders: { Cookie: 'x' }, ...extra });
  web.get = async (u, o) => {
    if (u.includes('vidlink.pro/api')) { await new Promise(r => setTimeout(r, demora)); return { status: 200, data: { stream } }; }
    const n = /\/(?:sacdn|proxy)\/(\w+)\//.exec(u)?.[1];
    if (n === 'mau') return { status: 403, data: '' };
    if (/\/sacdn\//.test(u)) return { status: 200, data: `<MPD><Representation height="${n}"/></MPD>` };
    if (/\/proxy\//.test(u)) { assert.match(u, /headers=%7B%22A%22%3A%221%22%2C%22B%22%3A%222%22%7D&host=https%3A%2F%2Fc$/); return { status: 200, data: '#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=1280x720\nv\n' }; }
    return antes(u, o);
  };
  const lista = async id => (await d.fetchSources(id, 'movie')).find(s => s.source === 'Vidlink');
  stream = dash(480); assert.equal((await lista('tt20')).quality, '480p');
  stream = dash(480, { alternates: { a: dash(1080), b: dash('mau') } }); assert.equal((await lista('tt21')).quality, '1080p');
  stream = { deliveryType: 'hls', requiresProxy: true, playlist: 'https://c/h/i.m3u8', playlistHeaders: { B: '2', A: '1' } };
  const h = await lista('tt22'); assert.equal(h.kind, 'hls'); assert.equal(h.quality, '720p');
  stream = dash('semaltura', { playlist: 'https://c/x/7-0-0-480-956/i.mpd' }); assert.equal((await lista('tt27')).quality, '480p', 'pelo nome');
  stream = dash('mau'); assert.equal(await lista('tt23'), undefined, 'recusado pela CDN');
  stream = { deliveryType: 'file', qualities: { 1080: {} } }; assert.equal(await lista('tt24'), undefined, 'não tem o título');

  stream = dash(1080); demora = 2600;
  assert.equal(await lista('tt25'), undefined, 'a caminho: ainda não aparece');
  assert.equal((await d.renewSource('tt25', 'Vidlink', '')).quality, '1080p', 'o play espera pela procura a decorrer');
  assert.equal((await lista('tt25')).quality, '1080p', 'e a abertura seguinte já a traz');
  const { get } = require('../addon');
  assert.ok(!(await get('stream', 'movie', 'tt26')).streams.some(x => /⏳/.test(x.title)));
  web.get = antes;
});

test('VidRock: id em claro + API + legendas', async () => {
  const d = require('../providers'), antes = web.get;
  const vidrock = d.get('VidRock');
  web.get = async (u, o) => {
    if (u.includes('vidrock.net/api/')) {
      assert.match(u, /\/api\/movie\/11\b|\/api\/tv\/11\/1\/2/);
      return { status: 200, data: { Atlas: { url: 'https://hls.vdrk.test/master.m3u8', language: 'English', flag: 'us', type: 'sub' } } };
    }
    if (u.includes('hls.vdrk.test/')) return { status: 200, data: '#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=1920x1080\nv\n' };
    if (u.includes('sub.vdrk.site')) return { status: 200, data: [{ file: 'https://sub.vdrk.site/en.vtt', label: 'English' }, { file: 'https://sub.vdrk.site/pt.vtt', label: 'Portuguese' }] };
    return antes(u, o);
  };
  const r = await vidrock.resolve({ tmdbId: 11, type: 'movie' });
  assert.ok(r && r.length); assert.match(r[0].url, /hls\.vdrk\.test/); assert.equal(r[0].quality, '1080p');
  assert.equal(r[0].subtitles.length, 2);
  const rTv = await vidrock.resolve({ tmdbId: 11, type: 'series', season: 1, episode: 2 });
  assert.ok(rTv && rTv.length);
  web.get = async () => ({ status: 404, data: null });
  assert.ok(!(await vidrock.resolve({ tmdbId: 11, type: 'movie' }))?.length);
  web.get = antes;
});

test('VidRock: desencriptação AES-256-GCM', () => {
  const crypto = require('crypto');
  const { decryptUrl } = require('../providers/vidrock');
  const keyHex = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6';
  const key = Buffer.from(keyHex, 'hex');
  const plainUrl = 'https://cdn.example.com/stream/master.m3u8';
  const iv = crypto.randomBytes(12);
  const enc = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([enc.update(plainUrl, 'utf8'), enc.final()]);
  const tag = enc.getAuthTag();
  const blob = Buffer.concat([iv, ct, tag]).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const saved = process.env.VIDROCK_KEY;
  process.env.VIDROCK_KEY = keyHex;
  try {
    assert.equal(decryptUrl(blob), plainUrl);
    assert.equal(decryptUrl('curto'), null);
    process.env.VIDROCK_KEY = 'ff'.repeat(32);
    assert.equal(decryptUrl(blob), null);
  } finally { if (saved) process.env.VIDROCK_KEY = saved; else delete process.env.VIDROCK_KEY; }
});

test('VidNest: API v2 com AES-GCM + fallback plain', async () => {
  const crypto = require('crypto');
  const d = require('../providers'), antes = web.get;
  const vidnest = d.get('VidNest');
  const { decryptV2 } = require('../providers/vidnest');
  const secret = process.env.VIDNEST_SECRET || 'K3p8vQ2mX9rL5wZ0fN7bG1sH4tJ6dC9_y8S3wM1nQ5pL2';
  const plainData = JSON.stringify({ url: 'https://cdn.vidnest.test/master.m3u8', subtitles: [{ url: 'https://cdn.vidnest.test/en.vtt', language: 'English' }] });
  const n = 'testNonce123';
  const key = crypto.createHash('sha256').update(`${n}|${secret}`).digest();
  const iv = crypto.randomBytes(12);
  const enc = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([enc.update(plainData, 'utf8'), enc.final()]);
  const tag = enc.getAuthTag();
  const blob = Buffer.concat([iv, ct, tag]).toString('base64url');
  const v2payload = JSON.stringify({ v: 2, n, d: blob });
  web.get = async (u, o) => {
    if (u.includes('promox.vidnest.fun/flixhq/movie/')) return { status: 200, data: v2payload };
    if (u.includes('promox.vidnest.fun/flixhq/tv/')) return { status: 200, data: v2payload };
    if (u.includes('cdn.vidnest.test/master')) return { status: 200, data: '#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=1280x720\nv\n' };
    if (u.includes('promox.vidnest.fun/')) return { status: 500, data: '' };
    return antes(u, o);
  };
  const rMovie = await vidnest.resolve({ tmdbId: 11, type: 'movie' });
  assert.ok(rMovie && rMovie.length); assert.match(rMovie[0].url, /cdn\.vidnest\.test/); assert.equal(rMovie[0].quality, '720p');
  assert.equal(rMovie[0].subtitles.length, 1);
  const rTv = await vidnest.resolve({ tmdbId: 11, type: 'series', season: 1, episode: 2 });
  assert.ok(rTv && rTv.length);
  assert.ok(decryptV2({ v: 2, n, d: blob }).url === 'https://cdn.vidnest.test/master.m3u8');
  assert.deepStrictEqual(decryptV2({ v: 1, data: 'plain' }), { v: 1, data: 'plain' });
  web.get = async () => ({ status: 500, data: '' });
  assert.equal(await vidnest.resolve({ tmdbId: 11, type: 'movie' }), null);
  web.get = antes;
});

test('VidNest: decide pelo conteúdo, nunca entrega um MP4 directo, e não segura a lista', async () => {
  const d = require('../providers'), antes = web.get;
  const master = '#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=3840x2160\nv\n';
  let url, demora = 0;
  web.get = async (u, o) => {
    if (u.includes('promox.vidnest.fun/flixhq/')) { await new Promise(r => setTimeout(r, demora)); return { status: 200, data: JSON.stringify({ url }) }; }
    if (u.includes('promox.vidnest.fun/')) return { status: 404, data: '' };
    if (u.includes('cdn.vidnest.test/')) return { status: 200, data: master };
    return antes(u, o);
  };
  const vn = d.get('VidNest'), titulo = { tmdbId: 11, type: 'movie' };
  url = 'https://cdn.vidnest.test/filme.mp4/master.m3u8';
  const [s] = await vn.resolve(titulo); assert.equal(s.kind, 'hls'); assert.equal(s.quality, '4K');
  url = 'https://cdn.vidnest.test/filme.mp4?t=1'; assert.deepEqual(await vn.resolve(titulo), []);

  url = 'https://cdn.vidnest.test/master.m3u8';
  const { get } = require('../addon');
  const titulos = async id => (await get('stream', 'movie', id)).streams.map(x => x.title).filter(x => /VidNest/.test(x));
  assert.deepEqual((await titulos('tt50')).map(x => x.split(' · ')[0]).sort(), ['4K', '720p'], 'o 4K também tem entrada 720p');
  process.env.MAX_STREAM_HEIGHT = '1080';
  try { assert.match((await titulos('tt50')).join(), /1080p/); } finally { delete process.env.MAX_STREAM_HEIGHT; }

  // Lenta demais: fica de fora (nunca uma entrada ⏳ que pode não ter vídeo) e aparece
  // quando a lista se pede de novo.
  assert.equal(vn.softMs, 6000); assert.equal(d.get('VidRock').softMs, 10000);
  vn.softMs = 1000; demora = 2500; const t0 = Date.now();
  const nomes = async id => (await d.fetchSources(id, 'movie')).filter(x => x.source === 'VidNest').map(x => x.quality);
  assert.deepEqual(await nomes('tt51'), []);
  assert.ok(Date.now() - t0 < 2300, 'a lista não espera mais do que softMs');
  await new Promise(r => setTimeout(r, 2000));
  assert.deepEqual(await nomes('tt51'), ['4K'], 'a procura continuou em segundo plano');

  // Sem nenhuma rápida, basta a primeira lenta que traga o título.
  const vix = d.get('VixSrc'), r = vix.resolve; vix.resolve = async () => null;
  const t1 = Date.now(); assert.ok((await d.fetchSources('tt52', 'movie')).some(x => x.source === 'Vidlink' && x.url));
  assert.ok(Date.now() - t1 < 3500);
  vix.resolve = r; vn.softMs = 6000; web.get = antes;
});

test('play: uma procura que falhou há pouco repete-se, sem martelar a fonte', async () => {
  const d = require('../providers'), vn = d.get('VidNest'), antes = vn.resolve, agora = Date.now;
  let n = 0, bom = false, salto = 0;
  vn.resolve = async () => { n++; return bom ? [{ url: 'https://x/ok.m3u8' }] : null; };
  Date.now = () => agora() + salto;
  try {
    assert.equal(await d.renewSource('tt60', 'VidNest'), null); assert.equal(n, 1);
    assert.equal(await d.renewSource('tt60', 'VidNest'), null); assert.equal(n, 1, 'o leitor repete em rajada: uma só procura');
    bom = true; salto = 6000;
    assert.equal((await d.renewSource('tt60', 'VidNest')).url, 'https://x/ok.m3u8'); assert.equal(n, 2);
    salto = 12000; await d.renewSource('tt60', 'VidNest'); assert.equal(n, 2, 'o que deu certo fica guardado');
  } finally { vn.resolve = antes; Date.now = agora; }
});

test('Beamcube: /api/play + /api/subs + check via tmdb→imdb', async () => {
  const d = require('../providers'), antes = web.get;
  const beam = d.get('Beamcube');
  web.get = async (u, o) => {
    if (u.endsWith('/api/play?id=tt0076759')) return { status: 200, data: { sources: [{ file: 'https://cdn.beam.test/m.m3u8', type: 'hls', height: 1080 }], tracks: [] } };
    if (u.includes('/api/play?id=tt1&s=2&e=3')) return { status: 200, data: { sources: [{ file: 'https://cdn.beam.test/ep.m3u8', type: 'hls', height: 720 }] } };
    if (u.includes('/api/subs?id=tt0076759')) return { status: 200, data: { tracks: [{ language: 'en', label: 'English', src: '/subs/en.vtt' }, { language: 'en', label: 'English', sdh: true, src: 'https://fli.cx/subs/en-sdh.vtt' }] } };
    if (u.includes('/api/subs')) return { status: 200, data: { tracks: [] } };
    if (u.includes('embed.beamcube.top/embed/movie/11.json')) return { status: 200, data: { available: true, imdb: 'tt0076759', tmdb: 11 } };
    if (u.includes('embed.beamcube.top/embed/movie/99.json')) return { status: 200, data: { available: false } };
    return antes(u, o);
  };
  try {
    const r = await beam.resolve({ imdbId: 'tt0076759', type: 'movie' });
    assert.ok(r?.length && r[0].url === 'https://cdn.beam.test/m.m3u8');
    assert.equal(r[0].quality, '1080p');
    assert.equal(r[0].referer, 'https://embed.beamcube.top/');
    assert.equal(r[0].subtitles.length, 2);
    assert.equal(r[0].subtitles[0].url, 'https://fli.cx/subs/en.vtt', 'URL relativa resolve contra o fli.cx');
    assert.match(r[0].subtitles[1].label, /SDH/);

    const rEp = await beam.resolve({ imdbId: 'tt1', type: 'series', season: 2, episode: 3 });
    assert.ok(rEp?.length && rEp[0].url === 'https://cdn.beam.test/ep.m3u8');

    web.get = async () => ({ status: 200, data: { sources: [] } });
    assert.deepEqual(await beam.resolve({ imdbId: 'tt404', type: 'movie' }), [], 'sem sources: não insiste');

    web.get = async (u, o) => (u.includes('embed.beamcube.top/embed/movie/11.json')
      ? { status: 200, data: { available: true, imdb: 'tt0076759', tmdb: 11 } }
      : u.includes('/api/play?id=tt0076759') ? { status: 200, data: { sources: [{ file: 'https://cdn.beam.test/m.m3u8', type: 'hls', height: 2160 }] } }
      : { status: 200, data: { tracks: [] } });
    const chk = await beam.check(11);
    assert.ok(chk.ok, `check ok: ${chk.message}`);

    web.get = async () => ({ status: 200, data: { available: false } });
    assert.equal((await beam.check(99)).ok, false, 'sem imdb: não ok');
  } finally { web.get = antes; }
});

test('Beamcube: legendas levam o UA e o /sub usa-o (Cloudflare recusa a UA de defeito)', async () => {
  const d = require('../providers'), beam = d.get('Beamcube'), antes = web.get;
  web.get = async (u, o) => {
    if (u.includes('/api/play?id=tt0076759')) return { status: 200, data: { sources: [{ file: 'https://cdn.beam.test/m.m3u8', type: 'hls', height: 1080 }] } };
    if (u.includes('/api/subs?id=tt0076759')) return { status: 200, data: { tracks: [{ language: 'en', label: 'English', src: '/subs/en.vtt' }] } };
    return antes(u, o);
  };
  try {
    const r = await beam.resolve({ imdbId: 'tt0076759', type: 'movie' });
    const sub = r[0].subtitles[0];
    assert.match(sub.ua, /Linux/, 'a legenda leva a UA de Linux');

    // O /sub tem de reencaminhar essa UA ao fetch.
    const sf = require('../sub_fetch');
    let visto = null;
    web.get = async (u, o) => { visto = o?.headers?.['User-Agent']; return { status: 200, data: Buffer.from('WEBVTT\n\n00:00.000 --> 00:01.000\noi\n') }; };
    const out = await sf.loadSubtitle(sub.url, sub.referer, sub.ua);
    assert.equal(out.status, 200);
    assert.match(visto, /Linux/, 'o fetch da legenda usou a UA passada, não a de defeito');

    // Sem UA (fontes antigas): mantém a de defeito.
    visto = null;
    await sf.loadSubtitle('https://x/y.vtt', 'https://x/');
    assert.match(visto, /Windows/, 'sem UA explícita fica a de defeito');
  } finally { web.get = antes; }
});

test('legendas externas: as que não abrem (401/403/404) não entram na lista', async () => {
  const { addExternalSubtitles } = require('../scraper');
  const antes = web.get;
  web.get = async (u, o) => {
    if (u.includes('/subtitles/')) return { status: 200, data: { subtitles: [
      { url: 'https://dl.opensubtitles.org/viva.srt', lang: 'por' },
      { url: 'https://dl.opensubtitles.org/morta.srt', lang: 'por' },
      { url: 'https://dl.opensubtitles.org/eng-morta.srt', lang: 'eng' },
    ] } };
    if (u.includes('viva')) return { status: 206 };
    if (u.includes('morta')) return { status: 401 };   // anti-robô
    throw new Error('inesperado: ' + u);
  };
  try {
    const streams = [{ source: 'VixSrc', subtitles: [] }];
    await addExternalSubtitles(streams, 'tt1', 'movie');
    const urls = streams[0].subtitles.map(s => s.url);
    assert.equal(urls.length, 1, 'só a que abre entra');
    assert.match(urls[0], /viva/);
    assert.ok(!urls.some(u => /morta/.test(u)), 'nenhuma morta');
  } finally { web.get = antes; }
});

test('legendas: o teste de cada uma guarda-se; uma falha passageira não', async () => {
  const { subtitleExists } = require('../sub_fetch'), antes = web.get, vezes = {};
  web.get = async u => {
    vezes[u] = (vezes[u] || 0) + 1;
    if (u.endsWith('rede')) throw new Error('rede');
    return { status: +u.split('/').pop() };
  };
  try {
    const duas = async u => [await subtitleExists(u), await subtitleExists(u), vezes[u]];
    assert.deepEqual(await duas('https://s.test/401'), [false, false, 1]);
    assert.deepEqual(await duas('https://s.test/206'), [true, true, 1]);
    assert.deepEqual(await duas('https://s.test/503'), [true, true, 2]);
    assert.deepEqual(await duas('https://s.test/rede'), [true, true, 2]);
    const agora = Date.now; Date.now = () => agora() + 11 * 60e3;
    try { await subtitleExists('https://s.test/401'); } finally { Date.now = agora; }
    assert.equal(vezes['https://s.test/401'], 2, 'passados 10 min testa-se outra vez');
  } finally { web.get = antes; }
});

test('Beamcube: lento não segura a lista, e não aparece sem vídeo', async () => {
  const d = require('../providers'), beam = d.get('Beamcube'), antes = {}, soft = beam.softMs, fetchAntes = global.fetch;
  assert.ok(soft > 0 && soft <= 10000); assert.equal(beam.confirmed, true);
  for (const p of d.all()) { antes[p.name] = p.resolve; p.resolve = async () => (p.name === 'VixSrc' ? [{ url: 'https://v/m', kind: 'hls', quality: '720p' }] : []); }
  global.fetch = async () => ({ json: async () => ({ movie_results: [{ id: 1 }] }) });
  const chave = process.env.TMDB_API_KEY; process.env.TMDB_API_KEY = 'x';
  let entrega; beam.softMs = 50; beam.resolve = () => new Promise(r => { entrega = r; });
  try {
    const t0 = Date.now(), lista = await d.fetchSources('tt7700001', 'movie');
    assert.ok(Date.now() - t0 < 1000); assert.deepEqual(lista.map(s => s.source), ['VixSrc']); assert.ok(lista.partial);
    entrega([{ url: 'https://b/m', kind: 'hls', quality: '1080p' }]);
    assert.deepEqual((await d.fetchSources('tt7700001', 'movie')).map(s => s.source), ['VixSrc', 'Beamcube'], 'aparece na lista seguinte');
  } finally {
    global.fetch = fetchAntes; beam.softMs = soft; for (const p of d.all()) p.resolve = antes[p.name];
    if (chave === undefined) delete process.env.TMDB_API_KEY; else process.env.TMDB_API_KEY = chave;
  }
});

test('Beamcube: aceita file/url/link e regista a forma quando não há HLS', async () => {
  const d = require('../providers'), beam = d.get('Beamcube'), antes = web.get;
  try {
    // Campo `url` em vez de `file`, com `sources` → escolhe a maior altura.
    web.get = async u => u.includes('/api/subs') ? { status: 200, data: { tracks: [] } }
      : { status: 200, data: { sources: [{ url: 'https://cdn/a.m3u8', height: 720, type: 'hls' }, { url: 'https://cdn/b.m3u8', height: 1080 }] } };
    let r = await beam.resolve({ imdbId: 'tt1', type: 'movie' });
    assert.equal(r[0].url, 'https://cdn/b.m3u8'); assert.equal(r[0].quality, '1080p');

    // `stream` (objecto único) com `link`.
    web.get = async u => u.includes('/api/subs') ? { status: 200, data: { tracks: [] } }
      : { status: 200, data: { stream: { link: 'https://cdn/c.m3u8' } } };
    r = await beam.resolve({ imdbId: 'tt1', type: 'movie' });
    assert.equal(r[0].url, 'https://cdn/c.m3u8');

    // Só MP4: não é HLS → [] (não tem), e a forma vai para o /health sem URLs.
    web.get = async u => u.includes('/api/subs') ? { status: 200, data: { tracks: [] } }
      : { status: 200, data: { sources: [{ file: 'https://cdn/x.mp4', type: 'mp4', height: 1080 }], meta: {} } };
    const diag = {};
    r = await beam.resolve({ imdbId: 'tt1', type: 'movie' });
    assert.deepEqual(r, []);
    const forma = beam.stats().recentes[0].passo;
    assert.match(forma, /^sem sources \{sources\[1\]\{file:mp4,type:str,height:number\},meta\{\}\}$/);
    assert.doesNotMatch(forma, /cdn|:\/\/|\.mp4|\.m3u8/);   // a etiqueta :mp4 é formato, não valor

    // `outside` ao 1.º nível é classificado pelo formato, sem o valor (o caso real do utilizador).
    web.get = async u => u.includes('/api/subs') ? { status: 200, data: { tracks: [] } }
      : { status: 200, data: { sources: [], tracks: [], outside: 'https://outro-site.example/embed/x' } };
    await beam.resolve({ imdbId: 'tt1', type: 'movie' });
    const f2 = beam.stats().recentes[0].passo;
    assert.equal(f2, 'sem sources {sources[0],tracks[0],outside:url}');
    assert.doesNotMatch(f2, /outro-site|example|embed/);
  } finally { web.get = antes; }
});


test('Beamcube: segue o player externo até ao m3u8 (directo e via iframe); Turnstile falha', async () => {
  const d = require('../providers'), beam = d.get('Beamcube'), antes = web.get;
  const play = { status: 200, data: { sources: [], tracks: [], outside: 2 } };
  const servers = srcs => ({ status: 200, data: { sources: srcs } });
  const html = (s, h = {}) => ({ status: 200, headers: h, data: s });
  const base = { imdbId: 'tt1', tmdbId: 9, type: 'movie' };

  // 1. Directo: o 1.º embed tem Turnstile, o 2.º traz o file m3u8.
  web.get = async u => {
    if (u.includes('/api/subs')) return { status: 200, data: { tracks: [] } };
    if (u.includes('/api/servers')) return servers([{ kind: 'embed', name: 'P1', src: 'https://ext1.test/e' }, { kind: 'embed', name: 'P2', src: 'https://ext2.test/e' }]);
    if (u.startsWith('https://ext1.test')) return html('<html>Just a moment... cf-challenge</html>');
    if (u.startsWith('https://ext2.test')) return html('<script>var p={file:"https://v.test/master.m3u8?t=1"}</script>');
    if (u.includes('/api/play')) return play;
    return { status: 404, data: {} };
  };
  try {
    const r = await beam.resolve(base);
    assert.equal(r.length, 1);
    assert.equal(r[0].url, 'https://v.test/master.m3u8?t=1');
    assert.equal(r[0].referer, 'https://ext2.test/');
    assert.equal(r[0].kind, 'hls');
  } finally { web.get = antes; }

  // 2. Via iframe: embed → iframe → página com o m3u8.
  web.get = async u => {
    if (u.includes('/api/subs')) return { status: 200, data: { tracks: [] } };
    if (u.includes('/api/servers')) return servers([{ kind: 'embed', name: 'P1', src: 'https://a.test/e' }]);
    if (u === 'https://a.test/e') return html('<iframe src="https://b.test/inner"></iframe>');
    if (u === 'https://b.test/inner') return html('"source":"https://v.test/x.m3u8"');
    if (u.includes('/api/play')) return play;
    return { status: 404, data: {} };
  };
  try {
    const r = await beam.resolve(base);
    assert.equal(r[0].url, 'https://v.test/x.m3u8');
    assert.equal(r[0].referer, 'https://b.test/');
  } finally { web.get = antes; }

  // 3. Só Turnstile: sai como "não tem", e o /health mostra 'challenge' sem hosts.
  web.get = async u => {
    if (u.includes('/api/subs')) return { status: 200, data: { tracks: [] } };
    if (u.includes('/api/servers')) return servers([{ kind: 'embed', name: 'P1', src: 'https://secreta.test/e?token=Z' }]);
    if (u.startsWith('https://secreta.test')) return html('<html>Checking your browser before accessing</html>');
    if (u.includes('/api/play')) return play;
    return { status: 404, data: {} };
  };
  try {
    const r = await beam.resolve(base);
    assert.deepEqual(r, []);
    const passo = beam.stats().recentes[0].passo;
    assert.match(passo, /challenge/);
    assert.doesNotMatch(passo, /secreta|token|Z/);
  } finally { web.get = antes; }

  // 4. Página sem m3u8 à vista: regista pistas (lib, caminhos de API, b64) sem host.
  web.get = async u => {
    if (u.includes('/api/subs')) return { status: 200, data: { tracks: [] } };
    if (u.includes('/api/servers')) return servers([{ kind: 'embed', name: 'P1', src: 'https://host-secreto.test/e?k=TOK' }]);
    if (u.startsWith('https://host-secreto.test')) return html('<html><script src="jwplayer.js"></script><script>var k="QUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJD";fetch("/api/getSources?id=1")</script></html>');
    if (u.includes('/api/play')) return play;
    return { status: 404, data: {} };
  };
  try {
    assert.deepEqual(await beam.resolve(base), []);
    const passo = beam.stats().recentes[0].passo;
    assert.match(passo, /nada\(/); assert.match(passo, /jwplayer/); assert.match(passo, /\/api\/getSources/); assert.match(passo, /b64/);
    assert.doesNotMatch(passo, /host-secreto|TOK|\?k=/);
  } finally { web.get = antes; }


  // 5. O m3u8 está num recurso da mesma origem (ex.: /api/script), não no HTML.
  web.get = async u => {
    if (u.includes('/api/subs')) return { status: 200, data: { tracks: [] } };
    if (u.includes('/api/servers')) return servers([{ kind: 'embed', name: 'P1', src: 'https://p.test/e' }]);
    if (u === 'https://p.test/e') return html('<html><script src="/api/script"></script></html>');
    if (u === 'https://p.test/api/script') return html('var s={file:"https://v.test/final.m3u8"}');
    if (u === 'https://outra.test/x') return html('var s={file:"https://v.test/NAO.m3u8"}');   // outra origem: ignorada
    if (u.includes('/api/play')) return play;
    return { status: 404, data: {} };
  };
  try {
    const r = await beam.resolve(base);
    assert.equal(r.length, 1, 'segue o recurso da mesma origem até ao m3u8');
    assert.equal(r[0].url, 'https://v.test/final.m3u8');
    assert.equal(r[0].referer, 'https://p.test/');
  } finally { web.get = antes; }
});
