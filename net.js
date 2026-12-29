'use strict';
// Cliente HTTP para tudo o que vem de fora (fontes, CDNs, legendas).
//
// Os endereços que o proxy segue saem de páginas e manifestos de terceiros. Uma
// fonte maliciosa (ou um redireccionamento dela) podia apontar para
// 192.168.x.x ou 127.0.0.1 e ler, através do addon, o que está na rede de casa.
// Os agentes recusam ligações a IPs locais no momento de ligar — depois do DNS e
// em cada redireccionamento — por isso não há nome que contorne a verificação.
const http = require('http');
const https = require('https');
const net = require('net');
const dns = require('dns');
const axios = require('axios');
const { UA } = require('./config');

const blocked = new net.BlockList();
for (const [ip, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10] /* Tailscale/CGNAT */, ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blocked.addSubnet(ip, bits, 'ipv4');
// `::/96`, NAT64, Teredo e 6to4 levam um IPv4 lá dentro, que podia ser local.
for (const [ip, bits] of [
  ['::', 96], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['2001::', 32], ['2002::', 16],
  ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
]) {
  blocked.addSubnet(ip, bits, 'ipv6');
}

function isPrivate(ip) {
  const v = net.isIP(ip);
  // BlockList já trata os IPv4 embrulhados em IPv6 (::ffff:10.0.0.1).
  return !v || blocked.check(ip, v === 6 ? 'ipv6' : 'ipv4');
}
function refuse(host) {
  return Object.assign(new Error(`endereço local recusado: ${host}`), { code: 'EPRIVATE' });
}

// Só os testes, que servem CDNs falsas em 127.0.0.1, desligam isto.
const ALLOW = process.env.NODE_ENV === 'test' && process.env.ALLOW_PRIVATE === '1';

function guardedLookup(hostname, options, cb) {
  dns.lookup(hostname, options, (err, address, family) => {
    if (err) return cb(err);
    const ips = Array.isArray(address) ? address.map(a => a.address) : [address];
    if (!ALLOW && ips.some(isPrivate)) return cb(refuse(hostname));
    cb(null, address, family);
  });
}

function guard(agent) {
  const connect = agent.createConnection;
  agent.createConnection = function (options, cb) {
    // Um IP escrito no URL não passa pelo lookup.
    const host = String(options.host || '').replace(/^\[|\]$/g, '');
    if (!ALLOW && net.isIP(host) && isPrivate(host)) throw refuse(host);
    return connect.call(this, { ...options, lookup: guardedLookup }, cb);
  };
  return agent;
}

const web = axios.create({
  httpAgent:  guard(new http.Agent({ keepAlive: true, maxSockets: 64 })),
  httpsAgent: guard(new https.Agent({ keepAlive: true, maxSockets: 64 })),
  proxy: false,
  maxRedirects: 5,
  maxContentLength: 16 * 1024 * 1024,   // não se aplica a respostas em stream
});

// Há CDNs que deixam um pedido pendurado e respondem logo ao seguinte (VidNest: 10s e
// erro, contra 1s). Enquanto não houver resposta faz-se outro em paralelo a cada `ms`,
// até `tries`, e vale o primeiro que chegar.
async function hedged(ask, ms, tries = 4) {
  const ctl = new AbortController();
  const timers = [];
  const later = i => new Promise((ok, no) => { timers.push(setTimeout(() => ask(ctl.signal).then(ok, no), i * ms)); });
  try { return await Promise.any([ask(ctl.signal), ...Array.from({ length: tries - 1 }, (_, i) => later(i + 1))]); }
  catch (e) { throw e.errors?.[0] || e; }
  finally { timers.forEach(clearTimeout); ctl.abort(); }
}

// O que as CDNs exigem e o Stremio não manda.
function cdnHeaders(referer) {
  try { return { 'User-Agent': UA, Referer: referer, Origin: new URL(referer).origin }; }
  catch { return { 'User-Agent': UA }; }   // sem referer, ou inválido
}

// Uma playlist de um filme inteiro fica abaixo de 1 MB.
const MAX_MANIFEST = 5 * 1024 * 1024;

module.exports = { MAX_MANIFEST, web, isPrivate, hedged, cdnHeaders };
