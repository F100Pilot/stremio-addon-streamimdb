'use strict';
// O que vem de fora (fontes e visitantes) não prende o servidor nem aparece nas páginas públicas.
process.env.ACESSOS_LOG = 'off';
process.env.HEALTH_CHECK_INTERVAL_MS = '0';
process.env.PROXY_SECRET = 'segredo-de-teste';
const { test } = require('node:test');
const assert = require('node:assert');
const { web, MAX_MANIFEST } = require('../net');

const MPD = 'https://p.test/x.mpd?host=h';
const semTokens = s => s.replace(/dseg\/[^/]+/g, 'dseg/T');

test('texto malicioso de uma fonte não prende o servidor', async () => {
  const { rewriteMpd, rewriteManifest } = require('../hls_rewrite'), { parseMedia } = require('../hls_parse');
  const { watchDash } = require('../next_episode'), { loadSubtitle } = require('../sub_fetch'), vix = require('../providers/vixsrc');
  const enche = t => t.repeat(Math.ceil(400e3 / t.length));
  const antes = web.get;
  const casos = {
    representation: () => rewriteMpd(enche('<Representation height="720">'), MPD, 'https://a/', 480),
    'representation aberta': () => rewriteMpd(enche('<Representation height="720" '), MPD, 'https://a/', 480),
    adaptation: () => rewriteMpd(enche('<AdaptationSet contentType="audio" '), MPD, 'https://a/', 0),
    episodio: () => watchDash(`<MPD mediaPresentationDuration="PT1M40S">${enche('<Representation id="1">')}`, MPD, 'tt1:1:1'),
    chave: () => parseMedia(enche('#EXT-X-KEY:'), 'https://a/', 3),
    hls: () => rewriteManifest(`#EXTM3U\n${enche('#EXT-X-KEY:URI="')}`, 'https://a/m', 'https://a/'),
    'página VixSrc': () => vix.parseVixPage(enche('masterPlaylist={params:{')),
    'página VixSrc, nomes': () => vix.parseVixPage(`masterPlaylist={params:{${enche('a')}}`),
    'legendas VixSrc': () => vix.extractSubsFromHtml(enche('{url:"'), 'https://a/'),
    'erro de legenda': () => { web.get = async () => ({ status: 403, data: Buffer.from(enche('<')) }); return loadSubtitle('https://a/x', 'https://a/'); },
  };
  try {
    for (const [nome, corre] of Object.entries(casos)) {
      const t = performance.now(); await corre();
      assert.ok(performance.now() - t < 1500, `${nome}: ${Math.round(performance.now() - t)} ms com 400 KB`);
    }
  } finally { web.get = antes; }
});

test('os manifestos normais saem como antes', () => {
  const { rewriteMpd } = require('../hls_rewrite');
  const rep = (id, h) => `<Representation id="${id}" ${h ? `height="${h}" ` : ''}codecs="x"><SegmentTemplate media="/s/${id}-$Number$.m4s"/></Representation>`;
  const xml = `<MPD>\n<AdaptationSet contentType="video">${rep(0, 1080)}\n${rep(1, 720)}<Representation id="2" height="480"/></AdaptationSet>\n`
    + `<AdaptationSet lang="und" contentType="audio">${rep(3)}</AdaptationSet><AdaptationSet id="9" contentType="audio">${rep(4)}</AdaptationSet><AdaptationSet contentType="audio" lang="pt">${rep(5)}</AdaptationSet></MPD>`;
  const sai = semTokens(rewriteMpd(xml, MPD, 'https://a/', 720));
  assert.doesNotMatch(sai, /height="1080"|\/s\/0-/);
  for (const n of [1, 3, 4, 5]) assert.match(sai, new RegExp(`dseg/T/s/${n}-`));
  assert.match(sai, /id="2" height="480"/);
  assert.match(sai, /<AdaptationSet lang="en" contentType="audio">/);
  assert.match(sai, /<AdaptationSet lang="en" id="9" contentType="audio">/);
  assert.match(sai, /<AdaptationSet contentType="audio" lang="pt">/);
  assert.match(rewriteMpd(xml, MPD, 'https://a/', 240), /height="1080"/, 'nunca se deixa um título sem vídeo');
});

test('página da VixSrc: parâmetros e legendas', () => {
  const vix = require('../providers/vixsrc');
  const html = `<script>window.masterPlaylist = { params: { 'token': 'abc', 'expires': '99', 'asn': '' }, url: 'https://v.test/playlist/1' }; window.canPlayFHD = true
    var s = [{"url":"https:\\/\\/v.test\\/pt.vtt","lang":"por"},{"label":"English","file":"/en.srt?x=1"},{"url":"/thumbnails.vtt"}]</script>`;
  assert.deepEqual(vix.parseVixPage(html), { params: { token: 'abc', expires: '99', asn: '' }, playlist: 'https://v.test/playlist/1', fhd: true });
  assert.deepEqual(vix.extractSubsFromHtml(html, 'https://v.test/').map(s => [s.url, s.lang]), [['https://v.test/pt.vtt', 'pt'], ['https://v.test/en.srt?x=1', 'en']]);
});

test('manifestos têm tamanho máximo', async () => {
  const antes = web.get; let limite;
  web.get = async (u, o) => { limite = o.maxContentLength; return { status: 200, data: '#EXTM3U' }; };
  try { await require('../providers/manifest').readManifest('https://a/m', {}); } finally { web.get = antes; }
  assert.equal(limite, MAX_MANIFEST);
});

test('/plays: só nomes de leitores conhecidos e um Range válido', () => {
  const plays = require('../plays');
  const pede = (ip, ua, range) => {
    plays.middleware({ path: '/seg/x.y.ts', method: 'GET', headers: { 'cf-connecting-ip': ip, 'user-agent': ua, range }, socket: {} }, { on() {}, locals: {} }, () => {});
    return plays.recentPlays()[0].passos[0];
  };
  const bom = pede('1', 'Mozilla/5.0 (Linux; Android 14; SM-S711B) Stremio/1.8.2 ExoPlayerLib/2.19.1', 'bytes=0-99');
  assert.equal(bom.ua, 'Android 14 · Stremio/1.8.2 · ExoPlayerLib/2.19.1'); assert.equal(bom.range, 'bytes=0-99');
  const mau = pede('2', 'visita http://mau.test já', 'compra aqui');
  assert.equal(mau.ua, 'outro'); assert.equal(mau.range, 'outro');
  assert.equal(pede('3').ua, '(sem)');
});

test('avisos: só com todas as fontes em baixo há mais de 5 min, uma vez, e com o texto limpo', async () => {
  const axios = require('axios'), sources = require('../providers'), post = axios.post, antes = {}, relogio = Date.now;
  let salto = 0, vivas = [];
  const avisos = []; process.env.ALERT_WEBHOOK = 'https://aviso/'; axios.post = async (_, b) => { avisos.push(b.text); };
  for (const p of sources.all()) { antes[p.name] = p.check; p.check = async () => ({ ok: vivas.includes(p.name), message: '<a href="//mau">x</a> & y' }); }
  Date.now = () => relogio() + salto;
  try {
    const { healthCheck, getHealthStatus } = require('../health');
    const ciclos = async (n, quais) => { vivas = quais; for (let i = 0; i < n; i++) { await healthCheck(); salto += 5 * 60e3 + 1; } };
    const todas = sources.all().map(p => p.name);
    await ciclos(6, ['VixSrc']); assert.equal(getHealthStatus().status, 'degraded');
    await ciclos(2, todas); assert.equal(getHealthStatus().status, 'ok');
    await ciclos(1, []); await ciclos(1, ['VidRock']);
    assert.equal(avisos.length, 0, 'uma fonte que cai e volta, ou uma falha geral breve, não avisa');
    await ciclos(5, ['Internet Archive']);   // só tem filmes antigos: não conta
    assert.equal(avisos.length, 1); assert.match(avisos[0], /Todas as fontes em baixo/);
    assert.match(avisos[0], /&lt;a href/); assert.doesNotMatch(avisos[0], /<a /);
    await ciclos(2, todas); assert.equal(avisos.length, 1, 'a recuperação também não');
    await ciclos(3, []); assert.equal(avisos.length, 2, 'uma avaria nova volta a avisar');
  } finally { Date.now = relogio; axios.post = post; for (const p of sources.all()) p.check = antes[p.name]; }
});
