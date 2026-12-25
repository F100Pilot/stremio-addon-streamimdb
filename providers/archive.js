'use strict';
// Internet Archive (archive.org): filmes livres, pela API pública documentada em
// https://archive.org/developers/. O leitor recebe o endereço directo do MP4.
//
// A licença é declarada por quem carrega e o Archive não a garante (o King Kong de
// 1933 aparece lá como "domínio público"). Por isso só entram, com licença livre:
//   - filmes com mais de 95 anos (domínio público nos EUA) das colecções de cinema;
//   - a colecção curada `open-film-trust`, de qualquer ano.
const { web } = require('../net');
const { VERSION } = require('../config');
const tmdb = require('../tmdb');
const { heightLabel } = require('./quality');

const BASE = 'https://archive.org';
const HEADERS = { 'User-Agent': `stremio-video-addon/${VERSION}` };   // o Archive pede que nos identifiquemos
const FREE = /creativecommons\.org\/(publicdomain|licenses)\//;
const MAX_MBPS = 15;
const DAY_MS = 24 * 60 * 60 * 1000;

let pausedUntil = 0;   // 429: respeita-se o Retry-After
async function api(path, params) {
  if (Date.now() < pausedUntil) throw new Error('em pausa (429)');
  const r = await web.get(BASE + path, { params, headers: HEADERS, timeout: 6000, validateStatus: () => true });
  if (r.status === 429) pausedUntil = Date.now() + (parseInt(r.headers?.['retry-after'], 10) || 60) * 1000;
  if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
  return r.data;
}

async function find(q, rows) {
  const d = await api('/advancedsearch.php', new URLSearchParams([
    ['q', `mediatype:movies AND licenseurl:*creativecommons* AND ${q}`], ['rows', rows], ['output', 'json'], ['sort[]', 'downloads desc'],
    ...['identifier', 'title', 'year', 'licenseurl', 'external-identifier'].map(f => ['fl[]', f]),
  ]));
  if (!Array.isArray(d?.response?.docs)) throw new Error('resposta inesperada');
  return d.response.docs.filter(x => FREE.test(x.licenseurl || ''));
}

const words = s => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const list = v => (Array.isArray(v) ? v : [v]);

function matches(doc, t) {
  const ids = list(doc['external-identifier']).map(x => /^urn:imdb:(tt\d+)$/.exec(x || '')?.[1]).filter(Boolean);
  if (ids.length) return ids.includes(t.imdbId);
  if (doc.year && Math.abs(doc.year - t.year) > 1) return false;
  return list(doc.title).some(d => [t.title, t.originalTitle].map(words).some(n => n && ` ${words(d)} `.includes(` ${n} `)));
}

// Os filmes abertos são poucos: guarda-se a lista inteira, para não perguntar ao
// Archive por cada filme moderno. Carrega em segundo plano e nunca atrasa a lista.
let open = [], openAt = 0;
function refreshOpen() {
  if (Date.now() - openAt < DAY_MS) return;
  openAt = Date.now();
  find('collection:open-film-trust', 100).then(d => { open = d; }).catch(e => {
    openAt = Date.now() - DAY_MS + 10 * 60 * 1000;   // volta a tentar daqui a 10 min
    console.log('[fontes] Internet Archive, filmes abertos:', e.message);
  });
}

// O melhor MP4 com o filme inteiro: a duração tem de bater certo com a do TMDB, o
// que afasta trailers, partes soltas e outros filmes de título parecido.
function bestFile(files, seconds) {
  const cap = parseInt(process.env.MAX_STREAM_HEIGHT, 10) || Infinity;
  return (files || [])
    .map(f => ({ name: f.name, format: f.format, h: +f.height || 0, len: +f.length || 0, size: +f.size || 0, priv: f.private }))
    .filter(f => /\.mp4$/i.test(f.name) && /h\.264|mpeg4/i.test(f.format || '') && f.priv !== 'true'
      && f.h && f.h <= cap && Math.abs(f.len - seconds) <= seconds * 0.15
      && (f.size * 8) / f.len / 1e6 <= MAX_MBPS)
    .sort((a, b) => b.h - a.h || b.size - a.size)[0] || null;
}

async function resolve(t) {
  if (!t.title || !t.year) return null;
  refreshOpen();
  let docs = open.filter(d => matches(d, t));
  if (!docs.length && t.year < new Date().getUTCFullYear() - 95) {
    const names = [...new Set([t.title, t.originalTitle].map(words).filter(Boolean))].map(n => `title:"${n}"`);
    docs = (await find(`(collection:feature_films OR collection:silent_films) AND year:[${t.year - 1} TO ${t.year + 1}] AND (${[...names, `external-identifier:"urn:imdb:${t.imdbId}"`].join(' OR ')})`, 20))
      .filter(d => matches(d, t));
  }
  if (!docs.length) return null;
  const minutes = await tmdb.movieRuntime(t.tmdbId);
  if (!minutes) return null;
  const found = (await Promise.all(docs.slice(0, 4).map(async d => {
    try {
      const m = await api(`/metadata/${encodeURIComponent(d.identifier)}`);
      const f = m.is_dark ? null : bestFile(m.files, minutes * 60);
      return f && { ...f, id: d.identifier };
    } catch (e) { console.log('[fontes] Internet Archive:', e.message); return null; }
  }))).filter(Boolean).sort((a, b) => b.h - a.h)[0];
  if (!found) return null;
  const path = [found.id, ...found.name.split('/')].map(encodeURIComponent).join('/');
  return [{ url: `${BASE}/download/${path}`, kind: 'file', quality: heightLabel(found.h), subtitles: [] }];
}

async function check() {
  const ok = (await find('collection:open-film-trust', 1)).length > 0;
  return { ok, message: ok ? 'Internet Archive OK' : 'Internet Archive: pesquisa vazia' };
}

module.exports = { name: 'Internet Archive', types: ['movie'], formats: ['file'], limited: true, resolve, check };
