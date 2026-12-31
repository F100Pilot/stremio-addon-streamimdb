'use strict';
// Resolver por browser.
//
// Alguns players externos (ver `beamcube.js`) são aplicações JavaScript que só
// montam o endereço do vídeo depois de o código correr — às vezes só depois de um
// Turnstile. Não há nada para extrair do HTML: a única via é abrir a página num
// Chromium headless e ficar à escuta dos pedidos que ela faz, guardando o primeiro
// manifesto (.m3u8/.mpd). É caro (um browser por servidor, CPU por título), por isso
// é o ÚLTIMO recurso e tem limites apertados.
//
// SEGURANÇA — o browser não passa pelo `web` do net.js, por isso perder-se-ia a
// protecção que impede uma fonte de chegar à rede de casa. Cada pedido do browser é
// interceptado e recusado se o host for (ou resolver para) um IP privado, com a mesma
// regra do net.js. Esquemas que não sejam http(s)/data/blob também são recusados.
const fs = require('fs');
const net = require('net');
const dns = require('dns').promises;
const { isPrivate } = require('../net');

const OFF = String(process.env.BROWSER_RESOLVER || '').toLowerCase() === 'off';
const TIMEOUT = parseInt(process.env.BROWSER_TIMEOUT_MS, 10) || 20000;
const IDLE_MS = parseInt(process.env.BROWSER_IDLE_MS, 10) || 60000;   // fecha o browser quando não se usa
const ALLOW_PRIVADO = process.env.NODE_ENV === 'test' && process.env.ALLOW_PRIVATE === '1';
const MANIFESTO = /\.(m3u8|mpd)(\?|$)/i;
const CAMINHOS = [
  process.env.CHROMIUM_PATH,
  '/opt/pw-browsers/chromium',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
].filter(Boolean);

const stats = { disponivel: null, motivo: null, pedidos: 0, achados: 0, falhas: 0, ultimoMs: null };

let lib;
function playwright() {
  if (lib !== undefined) return lib;
  for (const m of ['playwright', 'playwright-core']) {
    try { lib = require(m); return lib; } catch { /* tenta o seguinte */ }
  }
  lib = null;
  stats.motivo = 'playwright-core não instalado';
  return lib;
}

const executavel = () => CAMINHOS.find(p => { try { return fs.existsSync(p); } catch { return false; } });

// Diz se o resolver pode sequer correr, sem lançar nada.
function estado() {
  if (OFF) return { ...stats, disponivel: false, motivo: 'desligado (BROWSER_RESOLVER=off)' };
  const temLib = !!playwright();
  const exe = executavel();
  const disponivel = temLib && !!exe;
  return { ...stats, disponivel, motivo: disponivel ? null : (!temLib ? stats.motivo : 'sem Chromium (instalar, ou CHROMIUM_PATH)') };
}

// ── Browser único, fechado quando fica parado ────────────────────────────────
let browser = null, aLancar = null, ocioso = null;
function adiarFecho() {
  clearTimeout(ocioso);
  ocioso = setTimeout(() => { const b = browser; browser = null; b?.close().catch(() => {}); }, IDLE_MS);
  if (ocioso.unref) ocioso.unref();
}

async function obter() {
  if (OFF) return null;
  const p = playwright();
  const exe = executavel();
  if (!p || !exe) return null;
  if (browser) return browser;
  if (!aLancar) {
    aLancar = p.chromium.launch({
      executablePath: exe, headless: true,
      args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
    }).then(b => {
      browser = b; aLancar = null;
      b.on('disconnected', () => { browser = null; });
      return b;
    }).catch(e => {
      aLancar = null; stats.motivo = String(e.message || e).slice(0, 120); stats.falhas++;
      return null;
    });
  }
  return aLancar;
}

// ── Protecção contra a rede de casa ──────────────────────────────────────────
const resolvidos = new Map();   // host → true/false (privado?)
async function hostPrivado(host) {
  if (!host) return true;
  if (net.isIP(host)) return isPrivate(host);
  if (resolvidos.has(host)) return resolvidos.get(host);
  let privado = true;
  try {
    const ips = await dns.lookup(host, { all: true });
    privado = ips.some(a => isPrivate(a.address));
  } catch { privado = true; }   // não resolve: não se deixa passar
  if (resolvidos.size > 500) resolvidos.clear();
  resolvidos.set(host, privado);
  return privado;
}

// ── Uma resolução de cada vez ────────────────────────────────────────────────
// Um servidor caseiro não aguenta vários Chromium a abrir páginas ao mesmo tempo.
let fila = Promise.resolve();
const emFila = tarefa => (fila = fila.then(tarefa, tarefa));

// Abre `url` e devolve { url, referer } do 1.º manifesto que a página pedir, ou null.
function resolve(url, { ua, referer } = {}) {
  return emFila(async () => {
    const b = await obter();
    if (!b) return null;
    const t0 = Date.now();
    stats.pedidos++;
    let ctx = null;
    try {
      ctx = await b.newContext({
        userAgent: ua || undefined,
        extraHTTPHeaders: referer ? { Referer: referer } : undefined,
        ignoreHTTPSErrors: true,
      });
      let achado = null;
      // Recusa tudo o que vá para a rede de casa ou fora de http(s).
      await ctx.route('**/*', async route => {
        const alvo = route.request().url();
        try {
          const u = new URL(alvo);
          if (/^(data|blob):$/.test(u.protocol)) return route.continue();
          if (!/^https?:$/.test(u.protocol)) return route.abort();
          if (!ALLOW_PRIVADO && await hostPrivado(u.hostname)) return route.abort();
          if (!achado && MANIFESTO.test(alvo)) achado = { url: alvo, referer: u.origin + '/' };
        } catch { return route.abort(); }
        return route.continue();
      });
      const page = await ctx.newPage();
      page.on('request', r => { if (!achado && MANIFESTO.test(r.url())) { try { achado = { url: r.url(), referer: new URL(r.url()).origin + '/' }; } catch { /* ignora */ } } });
      try { await page.goto(url, { waitUntil: 'domcontentloaded', timeout: TIMEOUT }); } catch { /* o que importa são os pedidos */ }
      // Espera pelo manifesto até ao orçamento; a página continua a correr entretanto.
      const fim = t0 + TIMEOUT;
      while (!achado && Date.now() < fim) await page.waitForTimeout(250);
      stats.ultimoMs = Date.now() - t0;
      if (achado) stats.achados++;
      return achado;
    } catch (e) {
      stats.falhas++; stats.motivo = String(e.message || e).slice(0, 120);
      return null;
    } finally {
      await ctx?.close().catch(() => {});
      adiarFecho();
    }
  });
}

// Para os testes e para um encerramento limpo.
async function fechar() {
  clearTimeout(ocioso);
  const b = browser || await aLancar;
  browser = null;
  await b?.close().catch(() => {});
}

module.exports = { resolve, estado, fechar };
