'use strict';
// Registo das fontes de vídeo e procura em todas elas.
//
// Uma fonte é um ficheiro desta pasta, acrescentado a `register` aqui em baixo:
//   name     — vai dentro dos endereços já entregues ao Stremio: NUNCA mudar
//   types    — 'movie' e/ou 'series'
//   formats  — 'hls', 'dash' ou 'file' (MP4 que o leitor vai buscar directamente, sem
//              o nosso proxy); o 1.º é o assumido enquanto não se sabe
//   resolve({ imdbId, tmdbId, title, originalTitle, year, type, season, episode })
//            → [{ url, quality, referer, subtitles, kind }] ou null. Numa fonte com `softMs`,
//              null é uma falha (repete-se sozinha) e [] é "não tem o título"
//   check(tmdbId) → { ok, message, diag? }, para o health check
// Opcionais:
//   softMs   — fonte lenta: a lista só espera isto por ela depois das rápidas
//   confirmed — se não chegar a tempo fica de fora da lista, em vez de aparecer `⏳`
//   insiste  — false: não repetir em segundo plano o que falhou (só com `softMs`)
//   limited  — cobre poucos títulos: aparece no /health, mas não conta para o estado
//              do serviço nem para os alertas
//   referer  — o da entrada `⏳` de uma fonte lenta
//   segmentType — tipo verdadeiro dos segmentos, se a CDN os disfarçar (exige `referer`)
//   pauses429 — esperas (ms) antes de repetir um segmento recusado com 429
//   deadSubs — anuncia legendas já apagadas: confirmam-se antes de as mostrar
//   stats()  — sai no /health com o nome da fonte em minúsculas
const { convertImdbToTmdb } = require('../tmdb');

const TYPES = ['movie', 'series'], FORMATS = ['hls', 'dash', 'file'];
const registry = new Map();

function register(p) {
  const subset = (a, all) => Array.isArray(a) && a.length > 0 && a.every(x => all.includes(x));
  const falta = [
    !(typeof p.name === 'string' && p.name) && 'name',
    !subset(p.types, TYPES) && 'types',
    !subset(p.formats, FORMATS) && 'formats',
    typeof p.resolve !== 'function' && 'resolve',
    typeof p.check !== 'function' && 'check',
  ].filter(Boolean);
  if (falta.length) throw new Error(`fonte ${p.name || '?'} inválida: ${falta.join(', ')}`);
  if (registry.has(p.name)) throw new Error(`fonte repetida: ${p.name}`);
  registry.set(p.name, p);
}

// A ordem é a da lista.
register(require('./vixsrc'));
register(require('./vidlink'));
register(require('./vidrock'));
register(require('./vidnest'));
register(require('./beamcube'));
register(require('./archive'));

const all = () => [...registry.values()];
const get = name => registry.get(name);
const segmentType = referer => all().find(p => p.segmentType && p.referer === referer)?.segmentType;

// Uma fonte que rebente não leva as outras atrás.
async function resolve(p, title) {
  try { return await p.resolve(title); }
  catch (e) { console.log(`[fontes] ${p.name} erro: ${e.message}`); return null; }
}

// Procuras de UMA fonte, feitas ou a decorrer: "id|fonte" → { p, until }. Serve a
// lista (a fonte lenta que chegou tarde), o play de uma entrada ainda por resolver e
// a renovação de endereços guardados. Os leitores repetem o pedido várias vezes
// seguidas: respondem todos com a mesma procura.
const searches = new Map();
const titleOf = ({ id, title, originalTitle, year }) => ({ tmdbId: id, title, originalTitle, year });
function search(id, source, tmdb, ttl) {
  const key = `${id}|${source}`;
  for (const [k, e] of searches) if (e.until < Date.now()) searches.delete(k);
  let e = searches.get(key);
  if (!e) {
    const [imdbId, season, episode] = id.split(':');
    e = { until: Date.now() + ttl };
    e.p = resolve(get(source), { ...titleOf(tmdb), imdbId, type: season ? 'series' : 'movie', season, episode })
      .then(r => { e.naoTem = !!r && !r.length; return (r && r[0]) || null; })
      .then(r => { if (!r) { e.failedAt = Date.now(); e.until = Math.min(e.until, e.failedAt + (get(source).confirmed && !e.naoTem ? 15 : 60) * 1000); if (!e.naoTem) insiste(id, source, tmdb); } return r; });
    searches.set(key, e);
  }
  return e.p;
}

// Muitas falhas passam em menos de um minuto: repete-se a procura completa de 30 em 30 s,
// até 5 min, para o vídeo estar pronto quando se reabrir a lista. Com um limite de títulos
// por fonte, para não a sobrecarregar.
const INSISTE_MS = 30 * 1000, INSISTE_VEZES = 10, INSISTE_MAX = 5;
const insistir = new Map();   // fonte → { ids, titulos, conseguidas }
const insistencias = source => insistir.get(source) || insistir.set(source, { ids: new Set(), titulos: 0, conseguidas: 0 }).get(source);
function insiste(id, source, tmdb) {
  const s = insistencias(source), key = `${id}|${source}`;
  if (!get(source).softMs || get(source).insiste === false || s.ids.has(id) || s.ids.size >= INSISTE_MAX) return;
  s.ids.add(id); s.titulos++;
  let faltam = INSISTE_VEZES;
  const outra = () => {
    const t = setTimeout(async () => {
      if (searches.get(key)?.failedAt) searches.delete(key);
      const r = await search(id, source, tmdb, 10 * 60 * 1000);
      if (r) s.conseguidas++;
      if (r || searches.get(key)?.naoTem || !--faltam) s.ids.delete(id); else outra();
    }, INSISTE_MS);
    if (t.unref) t.unref();
  };
  outra();
}

// Procura em TODAS as fontes e devolve todas as que resolverem: cada uma traz faixas
// de áudio diferentes e é o utilizador que escolhe.
//
// Não se segura a lista pelas lentas: depois de uma rápida responder espera-se no
// máximo `softMs`. A que não chegar aparece na mesma, por resolver (`pending`), e é o
// play que espera pela procura já a decorrer. As `confirmed` não: uma entrada que
// afinal não tem vídeo dá erro a quem a abre. Aparecem na lista seguinte.
async function fetchSources(imdbId, type, season, episode) {
  const tmdb = await convertImdbToTmdb(imdbId);
  if (!tmdb) { console.log('[fontes] falha ao converter IMDb → TMDB (TMDB_API_KEY?)'); return null; }
  console.log(`[fontes] IMDb ${imdbId} → TMDB ${tmdb.id}`);

  const id = type === 'series' ? `${imdbId}:${season}:${episode}` : imdbId;
  const usadas = all().filter(p => p.types.includes(type));
  const found = new Map();   // nome → streams; sem entrada = ainda a procurar
  const run = p => (p.softMs
    ? search(id, p.name, tmdb, 10 * 60 * 1000).then(r => (r ? [r] : []))
    : resolve(p, { ...titleOf(tmdb), imdbId, type, season, episode })
  ).then(r => { found.set(p.name, r || []); });

  const lentas = usadas.filter(p => p.softMs).map(p => ({ p, done: run(p) }));
  await Promise.all(usadas.filter(p => !p.softMs).map(run));
  // Sem uma rápida, espera-se pela primeira das lentas que traga o título.
  if (!usadas.some(p => !p.softMs && found.get(p.name).length)) {
    await Promise.race([
      Promise.all(lentas.map(l => l.done)),
      ...lentas.map(({ p, done }) => new Promise(r => { done.then(() => { if (found.get(p.name).length) r(); }); })),
    ]);
  }
  await Promise.all(lentas.map(({ p, done }) =>
    Promise.race([done, new Promise(r => { const t = setTimeout(r, p.softMs); if (t.unref) t.unref(); })])));

  // Uma lenta que falhou também deixa a lista incompleta: guarda-se só 20 s.
  let partial = usadas.some(p => p.softMs && found.has(p.name) && !found.get(p.name).length && !searches.get(`${id}|${p.name}`)?.naoTem);
  const streams = usadas.flatMap(p => {
    if (found.has(p.name)) return found.get(p.name).map(s => ({ ...s, source: p.name }));
    partial = true;
    if (p.confirmed) return [];
    return [{ url: '', kind: p.formats[0], quality: '⏳', referer: p.referer, pending: true, source: p.name }];
  });

  if (!streams.length) return null;
  console.log(`[fontes] ${streams.length} stream(s): ${streams.map(s => s.source + (s.pending ? ' (a caminho)' : '')).join(', ')}`);
  if (partial) streams.partial = true;
  return streams;
}

// Procura UMA fonte de um título: para um endereço guardado que já não serve, ou
// para uma entrada que foi para a lista por resolver. `badUrl` é o que falhou.
async function renewSource(id, source, badUrl) {
  const m = /^(tt\d+)(?::\d+:\d+)?$/.exec(id || '');
  if (!m || !registry.has(source)) return null;
  const tmdb = await convertImdbToTmdb(m[1]).catch(() => null);
  if (!tmdb) return null;
  // Um falhanço pode ter sido passageiro: quem carrega no play merece outra tentativa.
  // Os 5 s são porque os leitores repetem o pedido em rajada.
  const antes = searches.get(`${id}|${source}`);
  if (antes?.failedAt && Date.now() - antes.failedAt > 5000) searches.delete(`${id}|${source}`);
  const r = await search(id, source, tmdb, 60 * 1000);
  if (!r || r.url !== badUrl) return r;
  searches.delete(`${id}|${source}`);   // o que estava guardado é o próprio que falhou
  return search(id, source, tmdb, 60 * 1000);
}

const stats = () => Object.fromEntries(all().filter(p => p.stats).map(p => {
  if (p.insiste === false) return [p.name.toLowerCase(), p.stats()];
  const { titulos, conseguidas } = insistencias(p.name);
  return [p.name.toLowerCase(), { ...p.stats(), insistencias: { titulos, conseguidas } }];
}));

module.exports = {
  segmentType, register, all, get, fetchSources, renewSource, stats };
