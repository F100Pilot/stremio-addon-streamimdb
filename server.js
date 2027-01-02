'use strict';
const { PORT, VERSION, TMDB_KEY_ORIGIN } = require('./config');   // primeiro: lê o .env

// Regista erros não tratados sem derrubar o processo.
process.on('unhandledRejection', err => console.error('[unhandledRejection]', err?.message || err));
process.on('uncaughtException', err => console.error('[uncaughtException]', err?.message || err));

const path = require('path');
const zlib = require('zlib');
const express = require('express');
const compression = require('compression');
const { getRouter } = require('stremio-addon-sdk');
const addonInterface = require('./addon');
const { web, hedged, cdnHeaders, MAX_MANIFEST } = require('./net');
const { getStatus } = require('./scraper');
const { startHealthChecks, getHealthStatus } = require('./health');
const tokens = require('./proxy_token');
const sources = require('./providers');
const nextEp = require('./next_episode');
const { rewriteManifest, rewriteMpd, dashSegmentUrl, segmentUrl } = require('./hls_rewrite');
const { loadSubtitle } = require('./sub_fetch');
const prefetch = require('./prefetch');
const plays = require('./plays');
const access = require('./access');
const acessos = require('./acessos');

const app = express();
app.disable('x-powered-by');
// O que passa pelo proxy é de terceiros: o browser nunca deve adivinhar que é HTML.
// E o endereço pode trazer a ACCESS_KEY: nunca segue para outros sites.
app.use((req, res, next) => { res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' }); next(); });

// Gzip só para texto (manifestos, legendas, página inicial). O vídeo NUNCA passa
// por aqui: já vem comprimido, e o gzip gastava CPU em cada segmento e trocava o
// Content-Length por chunked, o que estraga a estimativa de débito do player.
app.use(compression({
  filter: (req, res) => !/^\/(sg|d?seg)\//.test(req.path) && compression.filter(req, res),
}));

app.use(access.middleware);   // antes de tudo o que conta ou responde
app.use(acessos.middleware);
app.use(plays.middleware);
app.use(getRouter(addonInterface));

app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

// ── Estado ───────────────────────────────────────────────────────────────────
const GH_REPO = 'F100Pilot/stremio-addon-streamimdb';
let latest = null;   // { tag, url, ts }

app.get('/version-check', async (req, res) => {
  try {
    if (!latest || Date.now() - latest.ts > 60 * 60 * 1000) {
      const gh = await web.get(`https://api.github.com/repos/${GH_REPO}/releases/latest`, {
        headers: { 'User-Agent': 'stremio-addon-streamimdb', Accept: 'application/vnd.github+json' }, timeout: 5000,
      });
      latest = { tag: String(gh.data.tag_name || '').replace(/^v/, ''), url: `https://github.com/${GH_REPO}/releases`, ts: Date.now() };
    }
  } catch { latest = { tag: '', url: null, ts: Date.now() }; }
  res.json({ current: VERSION, latest: latest.tag || null, outdated: !!latest.tag && latest.tag !== VERSION, url: latest.url });
});

app.get('/health', (req, res) => {
  const mem = process.memoryUsage();
  const mb = n => (n / 1024 / 1024).toFixed(1);
  res.json({
    status: 'ok',
    version: VERSION,
    uptimeSeconds: Math.floor(process.uptime()),
    scraper: getStatus(),
    health: getHealthStatus(),
    prefetch: prefetch.prefetchStats(),
    chaveTmdb: TMDB_KEY_ORIGIN,
    acesso: access.status(),
    enderecos: tokens.stats,
    segmentos: segStats,
    uso: plays.usage(),
    ...sources.stats(),
    seguinte: nextEp.nextStats(),
    memory: { heapUsedMB: mb(mem.heapUsed), heapTotalMB: mb(mem.heapTotal), rssMB: mb(mem.rss) },
  });
});

// Os últimos arranques, passo a passo: onde é que cada leitor pára.
app.get('/plays', (req, res) => res.json(plays.recentPlays()));

// ── Proxy ────────────────────────────────────────────────────────────────────
// O Stremio vai às CDNs por estas rotas, para elas receberem sempre o Referer e
// o Origin que exigem. Os endereços vêm em tokens assinados (proxy_token.js).
app.use(['/hls', '/sg', '/seg', '/sub', '/dash', '/dseg'], (req, res, next) => {
  res.set('Access-Control-Allow-Origin', '*');
  if (req.method === 'OPTIONS') {
    res.set('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    res.set('Access-Control-Allow-Headers', 'Range, Content-Type');
    return res.sendStatus(200);
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return res.sendStatus(405);
  next();
});

// Responde 400 e deixa o motivo no /health e no /plays.
function refuse(res, state) {
  const motivo = state === 'expirado' ? 'expirado' : 'assinatura';
  tokens.stats.recusados[motivo]++;
  res.locals.motivo = motivo;
  res.status(400).send('Bad request');
  return null;
}

// Lê o token do URL; devolve null (já respondido) se for forjado ou tiver expirado.
function readToken(req, res, field, token = req.params.token) {
  const { data, state } = tokens.read(token);
  return state === 'ok' && data[field] ? data : refuse(res, state);
}

const HEDGE_MS = 1500;
async function fetchText(url, referer, timeout, hedge = true) {
  const ask = signal => web.get(url, {
    headers: cdnHeaders(referer), timeout, responseType: 'text', transformResponse: x => x,
    validateStatus: s => s < 500, signal, maxContentLength: MAX_MANIFEST,
  });
  const r = await (hedge ? hedged(ask, HEDGE_MS) : ask());
  // URL final, depois de redirecções: as URIs relativas do manifesto (ex.: a chave
  // AES "/storage/enc.key") resolvem-se contra a CDN real.
  return { status: r.status, data: String(r.data), finalUrl: r.request?.res?.responseUrl || url };
}

function sendText(res, type, body) {
  res.set('Content-Type', type);
  res.set('Cache-Control', 'no-cache');
  res.send(body);
}

const HLS_TYPE = 'application/x-mpegURL';

// Como o prefetch.js vai à CDN: os mesmos cabeçalhos das rotas /hls e /seg.
const prefetchIO = {
  manifest: (url, ref) => fetchText(url, ref, 10000),
  media: async (url, ref, maxBytes) => {
    const r = await web.get(url, {
      headers: { ...cdnHeaders(ref), 'Accept-Encoding': 'identity' },
      timeout: 20000, responseType: 'arraybuffer', maxContentLength: maxBytes,
    });
    return { data: Buffer.from(r.data), type: r.headers['content-type'] };
  },
};

// Abre o manifesto de um token. Se o prazo passou, ou a fonte já não aceita o
// endereço, procura-se a mesma fonte de novo e serve-se essa: uma lista guardada
// pelo Stremio há dias abre na mesma. Devolve { t, up }, ou null (já respondido).
async function openMaster(req, res, timeout) {
  let { data: t, state } = tokens.read(req.params.token);
  const renovavel = !!(t?.i && t.f);
  const hedge = !req.path.startsWith('/dash/');   // o proxy do Vidlink é lento por natureza
  const porResolver = renovavel && !t.u;
  if (!t || (!t.u && !renovavel) || (state !== 'ok' && !renovavel)) return refuse(res, state);

  let up = null;
  if (state === 'ok' && t.u) {   // sem `u`: entrada que foi para a lista por resolver
    try { up = await prefetch.takeManifest(t.u) || await fetchText(t.u, t.r, timeout, hedge); }
    catch (e) { if (!renovavel) throw e; }
  }
  if (up?.status !== 200 && renovavel) {
    const s = await sources.renewSource(t.i, t.f, t.u);
    if (s) {
      // O formato só se sabe agora: se não for o desta rota, manda-se para a outra.
      const rota = s.kind === 'dash' ? 'dash' : 'hls';
      if (!req.path.startsWith(`/${rota}/`)) {
        const token = tokens.sign({ ...t, u: s.url, r: s.referer });
        res.redirect(302, `/${rota}/${token}.${rota === 'dash' ? 'mpd' : 'm3u8'}`);
        return null;
      }
      t = { ...t, u: s.url, r: s.referer };
      up = await prefetch.takeManifest(t.u) || await fetchText(t.u, t.r, timeout, hedge);
      if (up.status === 200) {
        res.locals.motivo = porResolver ? 'resolvido no play' : 'renovado';
        tokens.stats[porResolver ? 'resolvidosNoPlay' : 'renovados']++;
      }
    }
  }
  if (up?.status === 200) {
    if (t.f && sources.get(t.f) && origem(t.r) && fontePorRef.size < 200) fontePorRef.set(origem(t.r), t.f);
    if (!t.s) nextEp.onPlay(t.i);
    return { t, up };
  }
  console.log(`[proxy] ✗ manifesto ${up?.status || 'sem resposta'}: ${(t.u || t.f).substring(0, 70)}`);
  res.status(502).send('CDN error');
  return null;
}

app.all('/hls/:token.m3u8', async (req, res) => {
  if (req.method === 'HEAD') return res.type(HLS_TYPE).end();
  try {
    const aberto = await openMaster(req, res, 10000);
    if (!aberto) return;
    const { t, up } = aberto;
    sendText(res, HLS_TYPE, rewriteManifest(up.data, up.finalUrl, t.r || '', t.m, t.i));
    nextEp.watchHls(up.data, up.finalUrl, t.i);
    prefetch.onManifestServed(up.data, up.finalUrl, t.r || '', t.m, prefetchIO);
  } catch (e) {
    console.error('[proxy/hls] falhou:', e.message);
    if (!res.headersSent) res.status(502).send('Proxy error');
  }
});

app.get('/dash/:token.mpd', async (req, res) => {
  try {
    const aberto = await openMaster(req, res, 20000);
    if (!aberto) return;
    const { t, up } = aberto;
    sendText(res, 'application/dash+xml', rewriteMpd(up.data, t.u, t.r || '', t.m));
    nextEp.watchDash(up.data, t.u, t.i);
  } catch (e) {
    console.error('[proxy/dash] falhou:', e.message);
    if (!res.headersSent) res.status(502).send('Proxy error');
  }
});

// O tipo não vem da CDN: a VixSrc disfarça os segmentos de text/html, e servir
// HTML de terceiros no nosso domínio era abrir a porta a páginas falsas.
function mediaType(url, upstreamType, referer) {
  const p = new URL(url).pathname;
  if (/\.key$/i.test(p)) return 'application/octet-stream';
  const fixo = sources.segmentType(referer);
  if (fixo) return fixo;
  if (/\.(mp4|m4s|m4a|m4v)$/i.test(p)) return 'video/mp4';
  return /^(video|audio)\//i.test(upstreamType || '') ? upstreamType : 'video/MP2T';
}

// O que a CDN de cada fonte responde aos segmentos (→ /health): só contagens e códigos.
// A fonte sabe-se pelo Referer, aprendido quando se abre um master.
const segStats = {};
const origem = ref => { try { return new URL(ref).origin; } catch { return ''; } };
const fontePorRef = new Map(sources.all().filter(p => p.referer).map(p => [origem(p.referer), p.name]));
function contaSegmento(referer, codigos, ok, espera) {
  const s = segStats[fontePorRef.get(origem(referer)) || 'outra'] ||= { pedidos: 0, recuperados: 0, falhados: 0, codigos: {} };
  if (espera) s.retryAfter = espera;
  s.pedidos++;
  for (const c of codigos) s.codigos[c] = (s.codigos[c] || 0) + 1;
  if (codigos.length) s[ok ? 'recuperados' : 'falhados']++;
}

// Reencaminha bytes de média, com Range, sem os guardar. Uma falha de rede ou um
// 5xx antes do primeiro byte tenta-se mais uma vez. Um 429 (pedidos a mais) só se
// repete nas fontes com `pauses429`, depois de esperar o que a CDN pedir.
const MAX_ESPERA = 8000;

// Há CDNs que deixam um pedido pendurado 20-30 s e respondem logo ao seguinte: o leitor
// desistia, repetia, e o vídeo parava (visto no /plays em 02/01/2027, Beamcube, com a
// medição a dar 50x tempo real — não era falta de banda, era o pedido pendurado).
// Se não houver resposta em SEG_HEDGE_MS, faz-se outro em paralelo e fica o primeiro que
// responder; os outros são abortados e o corpo deitado fora. O `hedged` do net.js não
// serve aqui: partilha um AbortController e destruiria o stream vencedor.
const SEG_HEDGE_MS = parseInt(process.env.SEG_HEDGE_MS, 10) || 5000;
async function comHedge(ask, ms) {
  const abertos = [];
  const tentar = () => {
    const ctl = new AbortController();
    const reg = { ctl };
    abertos.push(reg);
    return ask(ctl.signal).then(r => { reg.r = r; if (reg.descartar) r.data?.destroy?.(); return reg; });
  };
  const ganhar = vencedor => {
    for (const reg of abertos) {
      if (reg === vencedor) continue;
      reg.descartar = true;
      reg.ctl.abort();
      reg.r?.data?.destroy?.();
    }
    return vencedor.r;
  };
  const primeira = tentar();
  let timer;
  const prazo = new Promise(ok => { timer = setTimeout(ok, ms); if (timer.unref) timer.unref(); });
  try {
    // Uma falha RÁPIDA (404, 429, rede) falha já: quem decide repetir é o proxyMedia.
    // Só o silêncio é que merece um pedido a dobrar.
    const cedo = await Promise.race([
      primeira.then(reg => ({ reg }), erro => ({ erro })),
      prazo.then(() => null),
    ]);
    if (cedo) {
      if (cedo.erro) throw cedo.erro;
      return ganhar(cedo.reg);
    }
    return ganhar(await Promise.any([primeira, tentar()]));
  } catch (e) {
    throw e.errors?.[0] || e;
  } finally { clearTimeout(timer); }
}

async function proxyMedia(req, res, url, referer) {
  let up;
  const codigos = [];
  const fonte = sources.get(fontePorRef.get(origem(referer)));
  const pausas = [...(fonte?.pauses429 || [])];
  // Numa CDN que já limita o ritmo (429), um pedido a dobrar só piorava.
  const hedgeMs = pausas.length || req.method === 'HEAD' ? 0 : SEG_HEDGE_MS;
  let retryAfter = 0;
  for (let tentativa = 1; ; tentativa++) {
    try {
      const pedir = signal => web.request({
        method: req.method, url,
        headers: {
          ...cdnHeaders(referer),
          ...(req.headers.range ? { Range: req.headers.range } : {}),
          'Accept-Encoding': 'identity',
        },
        timeout: 30000, responseType: 'stream', decompress: false, signal,
      });
      up = hedgeMs ? await comHedge(pedir, hedgeMs) : await pedir();
      break;
    } catch (e) {
      const status = e.response?.status;
      codigos.push(status || e.code || 'rede');
      e.response?.data?.destroy?.();
      console.error(`[proxy/seg] tentativa ${tentativa} falhou (${status || e.code || 'rede'}): ${url.substring(0, 80)}`);
      if (status === 429 && pausas.length) {
        retryAfter = parseInt(e.response.headers['retry-after'], 10) || retryAfter;
        // Um pouco ao acaso, para os pedidos em paralelo não voltarem todos juntos.
        const ms = Math.max(pausas.shift(), retryAfter * 1000) + Math.random() * 200;
        if (ms <= MAX_ESPERA) {
          await new Promise(r => setTimeout(r, ms));
          if (res.destroyed) return;   // o leitor desistiu entretanto
          tentativa--;
          continue;
        }
      }
      if (tentativa < 2 && (!status || status >= 500) && !res.destroyed) continue;
      contaSegmento(referer, codigos, false, retryAfter);
      return res.status(502).send('Proxy error');
    }
  }
  contaSegmento(referer, codigos, true, retryAfter);
  if (res.destroyed) return up.data.destroy();   // o leitor desistiu entretanto

  res.status(up.status);
  for (const h of ['content-length', 'content-range', 'etag', 'last-modified', 'cache-control']) {
    if (up.headers[h]) res.set(h, up.headers[h]);
  }
  res.set('Accept-Ranges', up.headers['accept-ranges'] || 'bytes');
  res.set('Content-Type', mediaType(url, up.headers['content-type'], referer));

  // Se a CDN comprimir mesmo assim, descomprime-se aqui e tira-se o Content-Length
  // (é o do corpo COMPRIMIDO): com ele o player esperava bytes que nunca chegam.
  const enc = String(up.headers['content-encoding'] || '').toLowerCase();
  const unzip = enc.includes('br') ? zlib.createBrotliDecompress() : /gzip|deflate/.test(enc) ? zlib.createUnzip() : null;
  if (unzip) res.removeHeader('content-length');
  if (req.method === 'HEAD') { up.data.destroy(); return res.end(); }

  const body = unzip ? up.data.pipe(unzip) : up.data;
  // Erro a meio: corta-se a ligação, para o leitor saber que falta uma parte em
  // vez de tomar o segmento por completo.
  const abort = e => { console.error('[proxy/seg] cortado a meio:', e.message); res.destroy(); };
  up.data.on('error', abort);
  if (unzip) unzip.on('error', abort);
  // Só a RESPOSTA diz se o cliente desligou (o 'close' do req dispara mal o pedido
  // acaba de ser lido).
  res.on('close', () => { if (!res.writableFinished) { up.data.off('error', abort); up.data.on('error', () => {}); up.data.destroy(); } });
  body.pipe(res);
}

async function serveSegment(req, res, url, referer) {
  if (req.method === 'HEAD') return res.set('Accept-Ranges', 'bytes').type(mediaType(url, null, referer)).end();
  nextEp.onSegment(url, prefetchIO);
  if (!req.headers.range) {
    const pronto = await prefetch.takeMedia(url);
    if (pronto) {
      res.set('Accept-Ranges', 'bytes');
      res.set('Content-Type', mediaType(url, pronto.type, referer));
      res.set('Content-Length', String(pronto.data.length));
      return res.end(pronto.data);
    }
  }
  return proxyMedia(req, res, url, referer);
}

// /sg: segmentos (token da pasta + ficheiro). /seg: chave AES e tudo o que não
// tenha um nome simples (token do URL inteiro).
app.all('/sg/:token/:name.ts', (req, res) => {
  const t = readToken(req, res, 'd');
  if (!t) return;
  const url = segmentUrl(t, req.params.name);
  return url ? serveSegment(req, res, url, t.r) : res.status(400).send('Bad request');
});
app.all('/seg/:token.ts', (req, res) => {
  const t = readToken(req, res, 'u');
  if (t) return serveSegment(req, res, t.u, t.r);
});

app.all(/^\/dseg\/([^/]+)(\/.+)$/, (req, res) => {
  const t = readToken(req, res, 'o', req.params[0]);
  if (!t) return;
  const q = req.originalUrl.indexOf('?');
  const url = dashSegmentUrl(t, req.params[1], q >= 0 ? req.originalUrl.slice(q) : '');
  if (!url) return res.status(400).send('Bad request');
  nextEp.onSegment(url, prefetchIO);
  return proxyMedia(req, res, url, t.r);
});

app.all('/sub/:token.vtt', async (req, res) => {
  if (req.method === 'HEAD') return res.type('text/vtt').end();
  const t = readToken(req, res, 'u');
  if (!t) return;
  try {
    const r = await loadSubtitle(t.u, t.r, t.a, fontePorRef.get(origem(t.r)));
    if (r.status !== 200) return res.status(r.status).type('text/plain').send(`Subtitle error: ${r.status}`);
    res.set('Content-Type', 'text/vtt; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=3600');
    res.send(r.vtt);
  } catch (e) {
    console.error('[proxy/sub] falhou:', e.message);
    if (!res.headersSent) res.status(502).send('Proxy error');
  }
});

// ── Arranque ─────────────────────────────────────────────────────────────────
const server = app.listen(PORT, () => {
  console.log(`Add-on disponível em http://localhost:${PORT}/manifest.json`);
  startHealthChecks();
});
// Sem porta não há serviço: sair, para o PM2 voltar a tentar. Engolido pelo
// uncaughtException, o processo ficava vivo sem servir ninguém.
server.on('error', e => { console.error('[server] não arrancou:', e.message); process.exit(1); });

// O Cloudflare Tunnel reutiliza ligações; com os 5s por omissão do Node havia
// ligações cortadas e um atraso visível no primeiro pedido.
server.keepAliveTimeout = 90000;
server.headersTimeout = 95000;
