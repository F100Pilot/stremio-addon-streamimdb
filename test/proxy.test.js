'use strict';
// O servidor real contra uma CDN falsa em 127.0.0.1.
process.env.NODE_ENV = 'test';
process.env.ALLOW_PRIVATE = '1';
process.env.HEALTH_CHECK_INTERVAL_MS = '0';
process.env.ACESSOS_LOG = require('path').join(require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'acessos-')), 'a.log');
process.env.PROXY_SECRET = process.env.SECRET_PARA_TESTE = 'segredo-de-teste';
process.env.SEG_HEDGE_MS = '300';   // a CDN falsa pendura o 1.º pedido de propósito
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const http = require('http');
const zlib = require('zlib');
const crypto = require('crypto');
const net = require('net');

const SEG = crypto.randomBytes(50000);
const KEY = crypto.randomBytes(16);
const SRT = '1\r\n00:00:01,000 --> 00:00:02,500\r\nAjudá-la não é fácil\r\n';
let cdn, C, B, sign, falhas = 0;
const pedidos = [], renovacoes = [], vezes = {};
const pendurados = [];   // respostas que a CDN falsa nunca fecha

const livre = () => new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const get = (url, headers = {}, method = 'GET') => fetch(url, { headers, method }).then(async r => ({ status: r.status, h: r.headers, buf: Buffer.from(await r.arrayBuffer()) }));
const text = async url => { const r = await get(url); assert.equal(r.status, 200, url); return r.buf.toString(); };

before(async () => {
  cdn = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    pedidos.push({ path: u.pathname, ref: req.headers.referer });
    const ok = (type, body, extra = {}) => { res.writeHead(200, { 'Content-Type': type, 'Content-Length': body.length, ...extra }); res.end(body); };
    if (u.pathname === '/recusado') { res.writeHead(403); return res.end(); }
    if (u.pathname === '/playlist/1') return ok('text/plain', '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Italian",DEFAULT=YES,LANGUAGE="ita",URI="/p?type=audio&rendition=ita"\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="English",DEFAULT=NO,LANGUAGE="eng",URI="/p?type=audio&rendition=eng"\n#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="s",NAME="Italian",LANGUAGE="ita",URI="/p?type=subtitle"\n#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="s",NAME="Portuguese",LANGUAGE="por",URI="/p?type=subtitle"\n#EXT-X-STREAM-INF:BANDWIDTH=4,RESOLUTION=1920x1080\n/p?type=video&rendition=1080p\n#EXT-X-STREAM-INF:BANDWIDTH=2,RESOLUTION=1280x720\n/p?type=video&rendition=720p\n');
    if (u.pathname === '/p' && u.searchParams.get('type') === 'subtitle') return ok('text/plain', '#EXTM3U\n#EXTINF:9,\n/s/subs-0.vtt?t=1\n#EXT-X-ENDLIST\n');
    if (u.pathname === '/p') return ok('text/plain', '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="/storage/enc.key",IV=0x1\n' + [0, 1, 2, 3].map(i => `#EXTINF:4.0,\nhttp://${req.headers.host}/v/000${i}-1.html?token=T&expires=9\n`).join('') + '#EXT-X-ENDLIST\n');
    if (u.pathname === '/storage/enc.key') return ok('application/octet-stream', KEY);
    if (u.pathname.startsWith('/v/')) {
      const m = /bytes=(\d+)-(\d+)/.exec(req.headers.range || '');
      if (m) { res.writeHead(206, { 'Content-Range': `bytes ${m[1]}-${m[2]}/${SEG.length}`, 'Content-Type': 'text/html' }); return res.end(SEG.subarray(+m[1], +m[2] + 1)); }
      return ok('text/html', SEG);
    }
    if (u.pathname === '/pendurado') {   // 1.º pedido fica pendurado; os seguintes respondem
      if (!vezes.pendurado) { vezes.pendurado = 1; pendurados.push(res); return; }
      return ok('video/mp2t', SEG);
    }
    if (u.pathname === '/gz-forcado') return ok('text/html', zlib.gzipSync(SEG), { 'Content-Encoding': 'gzip' });
    if (u.pathname === '/instavel') { if (falhas++ === 0) { res.writeHead(503); return res.end(); } return ok('video/mp2t', SEG); }
    if (u.pathname === '/s/subs-0.vtt') return ok('text/vtt', Buffer.from('WEBVTT\n\n00:01.000 --> 00:02.000\nOlá\n'));
    if (u.pathname === '/latin1.srt') return ok('text/plain', Buffer.from(SRT, 'latin1'));
    if (u.pathname === '/sub.gz') return ok('application/gzip', zlib.gzipSync(SRT));
    if (u.pathname === '/bomba.gz') return ok('application/gzip', zlib.gzipSync(Buffer.alloc(40 * 1024 * 1024)));
    if (u.pathname === '/sacdn/x.mpd') return ok('application/dash+xml', '<MPD><AdaptationSet contentType="video"><Representation id="0" height="1080"><SegmentTemplate media="/sacdn/c-$Number$.m4s?host=https%3A%2F%2Fcdn&amp;sc=A"/></Representation><Representation id="1" height="720"/></AdaptationSet><AdaptationSet contentType="audio" lang="und"><Representation id="2"/></AdaptationSet></MPD>');
    if (u.pathname.startsWith('/cheio/')) {   // 429 nas primeiras `n` vezes
      const n = vezes[u.pathname] = (vezes[u.pathname] || 0) + 1;
      if (n <= +u.searchParams.get('n')) { res.writeHead(429, u.searchParams.has('ra') ? { 'Retry-After': u.searchParams.get('ra') } : {}); return res.end(); }
      return ok('video/mp2t', SEG);
    }
    if (u.pathname.startsWith('/disfarce/')) return ok(u.searchParams.get('t'), SEG);
    if (u.pathname.startsWith('/sacdn/')) return ok('video/mp4', SEG);
    res.writeHead(404); res.end('nada');
  });
  await new Promise(r => cdn.listen(0, '127.0.0.1', r));
  C = `http://127.0.0.1:${cdn.address().port}`;
  const port = await livre();
  process.env.PORT = String(port);
  process.env.SERVER_URL = B = `http://127.0.0.1:${port}`;
  ({ sign } = require('../proxy_token'));
  // A "procura" de uma fonte dá sempre o endereço bom da CDN falsa.
  const d = require('../providers');
  d.renewSource = async (id, f) => {
    renovacoes.push(`${id}|${f}`);
    if (id === 'tt9') return null;
    return f === 'Vidlink' ? { kind: 'dash', url: C + '/sacdn/x.mpd?host=https%3A%2F%2Fcdn', referer: 'https://vidlink.pro/' } : { url: C + '/playlist/1', referer: 'https://vixsrc.to/embed/2' };
  };
  require('../server');
  for (let i = 0; i < 40; i++) { if (await fetch(B + '/health').catch(() => null)) return; await new Promise(r => setTimeout(r, 100)); }
});
after(() => setTimeout(() => process.exit(), 50));

const hls = (u, extra = {}) => `${B}/hls/${sign({ u, r: 'https://vixsrc.to/embed/1', ...extra })}.m3u8`;
const seg = u => `${B}/seg/${sign({ u, r: 'https://vixsrc.to/' })}.ts`;
const sub = u => `${B}/sub/${sign({ u })}.vtt`;
const uri = l => l.match(/URI="([^"]+)"/)[1];

test('HLS do master ao segmento, com inglês e português primeiro', async () => {
  const l = (await text(hls(C + '/playlist/1'))).split('\n');
  const audio = l.filter(x => x.includes('TYPE=AUDIO')), subs = l.filter(x => x.includes('TYPE=SUBTITLES'));
  assert.match(audio[0], /English.*DEFAULT=YES/); assert.match(audio[1], /Italian.*DEFAULT=NO/);
  assert.match(subs[0], /Portuguese/);
  const v = (await text(l[l.findIndex(x => x.includes('1080')) + 1])).split('\n');
  assert.deepEqual((await get(uri(v.find(x => x.includes('EXT-X-KEY'))))).buf, KEY);
  const segs = v.filter(x => x.startsWith('http'));
  assert.equal(segs.length, 4);
  assert.ok(segs.every(s => s.includes('/sg/') && s.length < 330), 'um token por pasta');
  assert.equal(new Set(segs.map(s => s.split('/')[4])).size, 1);
  for (const s of segs) {
    const r = await get(s);
    assert.deepEqual(r.buf, SEG);
    assert.equal(r.h.get('content-type'), 'video/MP2T');   // nunca text/html
    assert.equal(r.h.get('x-content-type-options'), 'nosniff');
  }
  const r = await get(segs[3], { Range: 'bytes=10-19' });
  assert.equal(r.status, 206); assert.deepEqual(r.buf, SEG.subarray(10, 20));
  assert.ok(pedidos.filter(p => p.path.startsWith('/v/')).every(p => p.ref?.startsWith('https://vixsrc.to/')));
  const leg = (await text(uri(subs[0]))).split('\n').find(x => x.startsWith('http'));
  assert.match(leg, /\/sub\//); assert.match(await text(leg), /00:00:01\.000 --> 00:00:02\.000\nOlá/);
});

test('entrada 720p não traz o 1080p', async () => {
  const m = await text(hls(C + '/playlist/1', { m: 720 }));
  assert.doesNotMatch(m, /1920x1080/); assert.match(m, /1280x720/);
});

test('CDN que comprime à força: bytes certos e sem Content-Length errado', async () => {
  assert.deepEqual((await get(seg(C + '/gz-forcado'))).buf, SEG);
});
test('um 503 da CDN repete-se uma vez', async () => assert.deepEqual((await get(seg(C + '/instavel'))).buf, SEG));
test('VidRock: o tipo falso da CDN não chega ao leitor; o das outras fontes mantém-se', async () => {
  const tipo = async (r, p, t, m, h) => (await get(`${B}/seg/${sign({ u: `${C}/disfarce/${p}?t=${encodeURIComponent(t)}`, r })}.ts`, h, m)).h.get('content-type');
  for (const t of ['audio/ogg', 'video/webm', 'video/quicktime', 'video/mp4', 'text/html']) {
    for (const p of ['a', 'b.mp4']) assert.equal(await tipo('https://vidrock.net/', p, t), 'video/MP2T', `${p} ${t}`);
  }
  assert.equal(await tipo('https://vidrock.net/', 'b.mp4', 'video/mp4', 'HEAD'), 'video/MP2T');
  assert.equal(await tipo('https://vidrock.net/', 'k.key', 'text/plain'), 'application/octet-stream');
  assert.equal(await tipo('https://vidnest.fun/', 'a', 'video/mp4'), 'video/mp4');
  assert.equal(await tipo('https://vidnest.fun/', 'a.m4s', 'text/plain'), 'video/mp4');
});
test('segmento inexistente → 502', async () => assert.equal((await get(seg(C + '/nao-ha'))).status, 502));

test('legendas: Latin-1, gz e SRT', async () => {
  for (const p of ['/latin1.srt', '/sub.gz']) assert.equal(await text(sub(C + p)), 'WEBVTT\n\n1\n00:00:01.000 --> 00:00:02.500\nAjudá-la não é fácil\n');
});
test('legendas: o erro e o servidor da fonte não saem para fora', async () => {
  const r = await get(sub(C + '/nao-ha'));
  assert.equal(r.status, 404); assert.equal(r.buf.toString(), 'Subtitle error: 404');
  assert.equal(r.h.get('referrer-policy'), 'no-referrer');
  const { porEstado } = JSON.parse(await text(B + '/health')).health.legendas.ficheiros;
  assert.ok(porEstado['outra: 404'] >= 1); assert.doesNotMatch(JSON.stringify(porEstado), /127\.0/);
});
test('um .gz que incha não enche a memória', async () => assert.equal((await get(sub(C + '/bomba.gz'))).status, 502));

test('DASH: segmentos pelo /dseg, áudio em inglês, sem sair do permitido', async () => {
  const x = await text(`${B}/dash/${sign({ u: C + '/sacdn/x.mpd?host=https%3A%2F%2Fcdn&sc=A', r: 'https://vidlink.pro/', m: 720 })}.mpd`);
  assert.doesNotMatch(x, /height="1080"/); assert.match(x, /contentType="audio" lang="en"/);
  const t = sign({ o: C, h: 'https://cdn', r: 'https://vidlink.pro/' });
  const st = p => new Promise(r => http.get({ port: new URL(B).port, host: '127.0.0.1', path: `/dseg/${t}${p}` }, x => { x.resume(); r(x.statusCode); }));
  assert.equal(await st('/sacdn/c-1.m4s?host=https%3A%2F%2Fcdn&sc=A'), 200);
  assert.equal(await st('/sacdn/../v/0000-1.html'), 400);
  assert.equal(await st('/sacdn/%2e%2e/v/0000-1.html'), 400);
  assert.equal(await st('/v/0000-1.html'), 400);
  assert.equal(await st('/sacdn/c-1.m4s?host=http%3A%2F%2F192.168.1.1'), 400);
});

test('/sg só dá ficheiros da pasta assinada', async () => {
  const t = sign({ d: C + '/v/', q: '', r: 'https://vixsrc.to/' });
  const st = p => new Promise(r => http.get({ port: new URL(B).port, host: '127.0.0.1', path: `/sg/${t}/${p}.ts` }, x => { x.resume(); r(x.statusCode); }));
  assert.equal(await st('0000-1.html'), 200);
  for (const p of ['..%2Fstorage%2Fenc.key', '%2e%2e', '..', 'a%3Fb', '%252e']) assert.notEqual(await st(p), 200, p);
});

// O Stremio guarda as listas: um endereço de há horas ou dias tem de abrir.
const ha = (dias, f) => { const agora = Date.now; Date.now = () => agora() - dias * 86400e3; try { return f(); } finally { Date.now = agora; } };
test('endereços guardados pelo Stremio abrem', async () => {
  const antigo = Buffer.from(JSON.stringify({ u: C + '/playlist/1', r: 'https://vixsrc.to/' })).toString('base64url');
  const { SECRET_PARA_TESTE } = process.env;
  const mac = crypto.createHmac('sha256', SECRET_PARA_TESTE).update(antigo).digest('base64url');
  assert.match(await text(`${B}/hls/${antigo}.${mac}.m3u8`), /EXTM3U/, 'sem validade, de antes da mudança');
  assert.equal(renovacoes.length, 0);

  const velho = ha(5, () => hls(C + '/ja-nao-ha', { i: 'tt1:2:3', f: 'VixSrc', m: 720 }));
  const m = await text(velho);
  assert.match(m, /1280x720/); assert.doesNotMatch(m, /1920x1080/, 'mantém o 720p da entrada');
  assert.deepEqual(renovacoes, ['tt1:2:3|VixSrc']);
  assert.match(await text(hls(C + '/recusado', { i: 'tt1', f: 'VixSrc' })), /EXTM3U/, 'a fonte já não o aceita (403)');
  assert.match(await text(`${B}/dash/${ha(5, () => sign({ u: C + '/x', i: 'tt1', f: 'Vidlink' }))}.mpd`), /<MPD>/);

  assert.equal((await get(hls(C + '/recusado', { i: 'tt9', f: 'VixSrc' }))).status, 502, 'título que já não existe');
  assert.equal((await get(ha(5, () => hls(C + '/playlist/1')))).status, 400, 'expirado sem título');
  assert.equal((await get(velho.replace(/..\.m3u8$/, 'xx.m3u8'))).status, 400, 'forjado não se renova');
  const h = JSON.parse(await text(B + '/health')).enderecos;
  assert.equal(h.renovados, 3); assert.ok(h.recusados.assinatura >= 1 && h.recusados.expirado >= 1);
  const plays = await text(B + '/plays');
  assert.match(plays, /"motivo":"renovado"/); assert.match(plays, /"motivo":"assinatura"/); assert.doesNotMatch(plays, /tt1/);
});

test('entrada por resolver: o play procura a fonte e serve o formato certo', async () => {
  const dash = (o) => `${B}/dash/${sign({ u: '', i: 'tt1', ...o })}.mpd`;
  assert.match(await text(dash({ f: 'Vidlink' })), /<MPD>/);
  const r = await fetch(dash({ f: 'VixSrc' }));   // afinal era HLS
  assert.match(r.url, /\/hls\//); assert.match(await r.text(), /EXTM3U/);
  assert.equal((await get(dash({ i: 'tt9', f: 'Vidlink' }))).status, 502);
  assert.equal((await get(`${B}/dash/${sign({ u: '' })}.mpd`)).status, 400);
});

test('perto do fim, prepara o episódio seguinte — uma vez, e só aí', async () => {
  const scraper = require('../scraper'), original = scraper.fetchVideoSource, vistos = [];
  scraper.fetchVideoSource = async (tt, type, s, e) => {
    vistos.push(`${tt}:${s}:${e}`);
    return e === '3' ? null : { streams: [{ url: C + '/playlist/1?seguinte', referer: 'https://vixsrc.to/embed/9' }] };   // a temporada acaba no 2
  };
  const espera = () => new Promise(r => setTimeout(r, 250));
  const seguinte = async () => JSON.parse(await text(B + '/health')).seguinte;
  try {
    const l = (await text(hls(C + '/playlist/1', { i: 'tt7:1:2', f: 'VixSrc' }))).split('\n');
    const segs = (await text(l[l.findIndex(x => x.includes('1080')) + 1])).split('\n').filter(x => x.startsWith('http'));
    for (const s of segs.slice(0, 3)) await get(s);
    await espera(); assert.deepEqual(vistos, [], 'a meio não faz nada');
    await get(segs[3]); await get(segs[3], { Range: 'bytes=0-9' }); await espera();
    assert.deepEqual(vistos, ['tt7:1:3', 'tt7:2:1'], 'passa à temporada seguinte');
    assert.equal((await seguinte()).preparados, 1);
    const antes = pedidos.length;
    await text(hls(C + '/playlist/1?seguinte', { i: 'tt7:2:1', f: 'VixSrc' }));
    assert.equal(pedidos.length, antes, 'o manifesto já cá estava');
    assert.equal((await seguinte()).usados, 1);

    // DASH: 100 s em segmentos de 5 → prepara a partir do 16.
    const n = require('../next_episode'), io = { manifest: async () => null };
    const base = 'https://p.x/sacdn/a/i.mpd';
    n.watchDash('<MPD mediaPresentationDuration="PT1M40S"><Representation id="2" height="480"><SegmentTemplate timescale="1000" duration="5000" media="/sacdn/a/c$RepresentationID$-$Number%05d$.m4s?host=h" startNumber="1"></SegmentTemplate></Representation></MPD>', base, 'tt8:1:1');
    n.onSegment('https://p.x/sacdn/a/c2-00015.m4s', io); await espera(); assert.equal(vistos.length, 2);
    n.onSegment('https://p.x/sacdn/a/c2-00016.m4s', io); await espera(); assert.equal(vistos[2], 'tt8:1:2');
    n.watchHls('#EXTM3U\n#EXTINF:9,\nfilme.ts\n#EXT-X-ENDLIST', base, 'tt9');
    n.onSegment('https://p.x/sacdn/a/filme.ts', io); await espera(); assert.equal(vistos.length, 3, 'filmes não têm seguinte');
  } finally { scraper.fetchVideoSource = original; }
});

test('tokens forjados ou expirados são recusados', async () => {
  const t = sign({ u: C + '/v/0000-1.html' });
  assert.equal((await get(`${B}/seg/${t}.ts`)).status, 200);
  assert.equal((await get(`${B}/seg/${t.slice(0, -2)}xx.ts`)).status, 400);
  const { verify } = require('../proxy_token');
  const agora = Date.now; Date.now = () => agora() + 26 * 3600e3;
  try { assert.equal(verify(t), null); } finally { Date.now = agora; }
  assert.equal((await get(`${B}/seg/${t}.ts`, {}, 'POST')).status, 405);
});

test('/health e página inicial, sem títulos vistos', async () => {
  const h = JSON.parse(await text(B + '/health'));
  assert.equal(h.version, require('../package.json').version);
  assert.doesNotMatch(JSON.stringify(h), /tt\d{5}/);
  assert.match(await text(B + '/'), /StreamIMDb Connector/);
});

test('/plays e /health: segmentos numerados, códigos da CDN e uso, sem nada de fora', async () => {
  const quem = { 'cf-connecting-ip': '203.0.113.9', 'user-agent': 'Kodi/21.0 leitor-x' };
  const ir = u => get(u, quem);
  const m = (await ir(hls(C + '/playlist/1', { f: 'VixSrc' }))).buf.toString();
  const v = (await ir(m.split('\n').find(l => l.startsWith('http')))).buf.toString();
  const segs = v.split('\n').filter(l => l.startsWith('http'));
  for (const s of [segs[0], segs[1], segs[0]]) await ir(s);
  await ir(seg(C + '/nao-ha'));
  const cru = await text(B + '/plays');
  const p = JSON.parse(cru).find(x => x.passos[0].ua === 'Kodi/21.0');
  assert.deepEqual(p.passos.map(x => x.detalhe), ['MASTER', 'video 1080p', 'segmento 1', 'segmento 2', 'segmento 1', 'segmento 3']);
  assert.doesNotMatch(cru, /127\.0\.0\.1|\.html|\/v\/|nao-ha|203\.0|leitor-x/);
  const h = JSON.parse(await text(B + '/health'));
  assert.ok(h.segmentos.VixSrc.codigos['404'] >= 1); assert.ok(h.segmentos.VixSrc.falhados >= 1);
  assert.ok(h.uso.leitores >= 1);
  assert.deepEqual(Object.keys(h.uso), ['leitores', 'procuras', 'titulos']);
  assert.doesNotMatch(JSON.stringify([h.uso, h.segmentos]), /tt\d|127\.0|203\.0/);
});

test('VidNest: um 429 espera e repete; as outras fontes não', async () => {
  const pede = async (p, r) => { const t = Date.now(); const x = await get(`${B}/seg/${sign({ u: C + '/cheio/' + p, r })}.ts`); return { ...x, ms: Date.now() - t }; };
  const nest = 'https://vidnest.fun/';
  let r = await pede('a?n=2', nest);
  assert.equal(r.status, 200); assert.deepEqual(r.buf, SEG); assert.equal(vezes['/cheio/a'], 3); assert.ok(r.ms >= 800, `${r.ms}ms`);
  r = await pede('b?n=1&ra=2', nest);
  assert.equal(r.status, 200); assert.ok(r.ms >= 1950, 'respeita o Retry-After');
  r = await pede('c?n=1&ra=600', nest);
  assert.equal(r.status, 502); assert.equal(vezes['/cheio/c'], 1, 'espera longa demais: desiste sem insistir');
  r = await pede('d?n=1', 'https://vixsrc.to/');
  assert.equal(r.status, 502); assert.equal(vezes['/cheio/d'], 1);
  const v = JSON.parse(await text(B + '/health')).segmentos.VidNest;
  assert.equal(v.recuperados, 2); assert.equal(v.retryAfter, 600);
});

test('endereço privado: sem a chave não há manifesto nem listas; o vídeo já entregue continua', async () => {
  const saude = async () => JSON.parse(await text(B + '/health')), K = 'chave-de-teste-0123';
  try {
    assert.equal((await get(B + '/manifest.json')).status, 200, 'sem ACCESS_KEY fica como estava');
    process.env.ACCESS_KEY = 'curta'; assert.match((await saude()).acesso.erro, /inválida/);
    assert.equal((await get(B + '/manifest.json')).status, 200);

    process.env.ACCESS_KEY = K;
    const antes = (await saude()).uso.procuras;
    for (const p of ['/', '/manifest.json', '/errada-errada-errada/manifest.json', `/${K}x/manifest.json`, '//manifest.json', '/MANIFEST.json', '/manifest.json/', '/manifest%2Ejson']) assert.equal((await get(B + p)).status, 404, p);
    for (const p of ['/stream/movie/xx.json', '/STREAM/movie/xx.json', '/%73tream/movie/xx.json', '/errada-errada-errada/stream/movie/xx.json']) {
      const r = await get(B + p); assert.ok(r.status === 404 || r.buf.toString() === '{"streams":[]}', p);
    }
    const r = await get(B + '/stream/movie/xx.json');
    assert.deepEqual([r.status, r.h.get('access-control-allow-origin'), r.buf.toString()], [200, '*', '{"streams":[]}']);
    let s = await saude(); assert.equal(s.uso.procuras, antes, 'não chegam a procurar'); assert.ok(s.acesso.privado && s.acesso.recusados >= 9);
    assert.doesNotMatch(JSON.stringify(s), new RegExp(K));

    assert.match(await text(`${B}/${K}/manifest.json`), /StreamIMDb/);
    assert.match(await text(`${B}/${K}/`), /install-btn/); assert.match(await text(`${B}/${K}`), /install-btn/);
    await text(`${B}/${K}/stream/movie/xx.json`); assert.equal((await saude()).uso.procuras, antes + 1);
    assert.match(await text(hls(C + '/playlist/1')), /EXTM3U/); assert.equal((await get(seg(C + '/v/0001-1.html'))).status, 200);
  } finally { delete process.env.ACCESS_KEY; }
});

test('registo privado de acessos: hora, título e resultado, sem IPs nem chave', async () => {
  const fs = require('fs'), K = 'chave-de-teste-0123', f = process.env.ACESSOS_LOG;
  const linhas = () => fs.readFileSync(f, 'utf8').trim().split('\n').map(l => l.split('\t').slice(1).join(' '));
  const { sign } = require('../proxy_token');
  fs.rmSync(f, { force: true });
  const relogio = Date.now; Date.now = () => relogio() + 61000;   // os testes de trás não contam como repetidos
  try {
    process.env.ACCESS_KEY = K;
    for (let i = 0; i < 3; i++) await get(B + '/stream/series/tt901:1:2.json');
    await get(`${B}/errada-errada-errada/stream/movie/tt902.json`); await get(`${B}/stream/movie/tt9%0Alixo.json`);
    await get(B + '/manifest.json');
    await get(`${B}/${K}/stream/movie/tt903x.json`);   // aceite, mas não é um título
    await get(hls(C + '/playlist/1', { i: 'tt904:3:4', f: 'VixSrc' })); await get(hls(C + '/playlist/1', { i: 'tt904:3:4', f: 'VixSrc' }));
    const dseg = sign({ o: C, h: 'https://cdn', r: 'https://vidlink.pro/', i: 'tt905' });
    await get(`${B}/dseg/${dseg}/fora/x.m4s`); await get(`${B}/hls/forjado.m3u8`);
    await get(`${B}/hls/${Buffer.from('{"u":"x","i":"tt907"}').toString('base64url')}.${'A'.repeat(43)}.m3u8`);
    await new Promise(r => setTimeout(r, 50));
    assert.deepEqual(linhas(), ['lista recusada tt901:1:2', 'lista recusada tt902', 'lista recusada ?', 'instalação recusada -', 'lista aceite ?',
      'vídeo aberto tt904:3:4', 'vídeo recusado tt905', 'vídeo recusado ?'], 'repetidos no mesmo minuto não contam');
    const tudo = fs.readFileSync(f, 'utf8');
    assert.match(tudo, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\t/); assert.doesNotMatch(tudo, new RegExp(`127\\.0|${K}|lixo|errada`));
    assert.equal(fs.statSync(f).mode & 0o77, 0, 'só o dono o lê');
    fs.writeFileSync(f, 'x'.repeat(2.1e6)); await get(B + '/stream/movie/tt906.json');
    assert.ok(fs.statSync(f).size < 200, 'não cresce sem fim'); assert.ok(fs.existsSync(f.replace('.log', '.antigo.log')));
  } finally { delete process.env.ACCESS_KEY; Date.now = relogio; }
});

test('/plays guarda o princípio E o fim de uma reprodução longa', async () => {
  const quem = { 'cf-connecting-ip': '198.51.100.7', 'user-agent': 'VLC/9.9.9' };
  const m = (await get(hls(C + '/playlist/1', { f: 'VixSrc' }), quem)).buf.toString();
  const v = (await get(m.split('\n').find(l => l.startsWith('http')), quem)).buf.toString();
  const s1 = v.split('\n').filter(l => l.startsWith('http'))[0];
  for (let i = 0; i < 40; i++) await get(seg(C + `/v/000${i % 4}-1.html?n=${i}`), quem);
  const p = JSON.parse(await text(B + '/plays')).find(x => x.passos[0].ua === 'VLC/9.9.9');
  assert.ok(p.mais > 0, 'conta os que caíram');
  assert.ok(p.passos.length <= 30 && p.passos.length >= 29, `tamanho ${p.passos.length}`);
  assert.equal(p.passos[0].detalhe, 'MASTER', 'o princípio fica');
  const ultimo = p.passos[p.passos.length - 1];
  assert.equal(ultimo.rota, 'seg'); assert.equal(ultimo.status, 200, 'o fim fica, com o resultado');
  assert.ok(s1);
});

test('um pedido pendurado na CDN não pára o vídeo: o hedge traz o segmento', async () => {
  const t0 = Date.now();
  const r = await get(seg(C + '/pendurado'));
  assert.equal(r.status, 200);
  assert.equal(r.buf.length, SEG.length, 'o segmento chega inteiro');
  assert.ok(Date.now() - t0 < 4000, `demorou ${Date.now() - t0}ms — o hedge não actuou`);
  assert.equal(pendurados.length, 1, 'o 1.º pedido ficou mesmo pendurado');
});
