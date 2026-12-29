'use strict';
// Registo privado: hora, título e resultado de cada lista pedida e vídeo aberto, num
// ficheiro que fica só no servidor (o /health e o /plays são públicos). Sem IPs.
// Para o ler, com os nomes: node acessos.js [quantas linhas]
const fs = require('fs');
const path = require('path');
const tokens = require('./proxy_token');

const FILE = process.env.ACESSOS_LOG || path.join(__dirname, 'acessos.log');   // *.log está no .gitignore
const MAX_BYTES = 2e6;
const vistos = new Map();   // linha → hora: os leitores repetem o mesmo pedido em rajada

function anota(o, resultado, id) {
  if (FILE === 'off') return;
  const linha = `${o}\t${resultado}\t${id === '-' || /^tt\d{1,12}(:\d{1,4}:\d{1,5})?$/.test(id || '') ? id : '?'}`;
  const t = Date.now();
  if (t - vistos.get(linha) < 60 * 1000) return;
  if (vistos.size > 500) vistos.clear();
  vistos.set(linha, t);
  try {
    if (fs.statSync(FILE, { throwIfNoEntry: false })?.size > MAX_BYTES) fs.renameSync(FILE, FILE.replace(/\.log$/, '.antigo.log'));
    fs.appendFileSync(FILE, `${new Date(t).toLocaleString('sv-SE')}\t${linha}\n`, { mode: 0o600 });
  } catch (e) { console.error('[acessos] não gravou:', e.code || 'erro'); }
}

function recusado(req) {
  const id = /\/stream\/[^/]+\/([^/]+)\.json$/.exec(req.path)?.[1];
  if (id) { try { anota('lista', 'recusada', decodeURIComponent(id)); } catch { anota('lista', 'recusada'); } }
  else if (/manifest\.json$/.test(req.path)) anota('instalação', 'recusada', '-');
}

function middleware(req, res, next) {
  const lista = /^\/stream\/[^/]+\/([^/]+)\.json$/.exec(req.path);
  if (lista) { try { anota('lista', 'aceite', decodeURIComponent(lista[1])); } catch { anota('lista', 'aceite'); } return next(); }
  const video = /^\/(hls|dash|sg|seg|dseg)\/([\w-]+\.[\w-]+|)/.exec(req.path);
  if (!video) return next();
  res.on('close', () => {
    const status = res.statusCode, abre = video[1] === 'hls' || video[1] === 'dash';
    if (!abre && status !== 400) return;   // os segmentos só interessam se forem recusados
    const t = tokens.read(video[2]).data || {};   // com outra assinatura, o título não é de fiar
    if (abre && status < 400 && (t.s || t.b)) return;   // sub-playlist, não é um arranque
    anota('vídeo', status < 400 ? 'aberto' : status === 400 ? 'recusado' : 'falhou', t.i);
  });
  next();
}

module.exports = { middleware, recusado };

if (require.main === module) (async () => {
  const linhas = (fs.existsSync(FILE) ? fs.readFileSync(FILE, 'utf8') : '').trim().split('\n').filter(Boolean).slice(-(parseInt(process.argv[2], 10) || 50));
  if (!linhas.length) return console.log('Ainda não há acessos registados.');
  const nomes = new Map();
  for (const l of linhas) {
    const [hora, o, resultado, id] = l.split('\t'), [tt, s, e] = id.split(':');
    if (tt.startsWith('tt') && !nomes.has(tt)) {
      nomes.set(tt, await fetch(`https://v3-cinemeta.strem.io/meta/${s ? 'series' : 'movie'}/${tt}.json`, { signal: AbortSignal.timeout(6000) })
        .then(r => r.json()).then(r => String(r.meta.name).replace(/[\x00-\x1f\x7f-\x9f]/g, '')).catch(() => ''));
    }
    console.log(`${hora}  ${`${o} ${resultado}`.padEnd(20)}  ${nomes.get(tt) || ''}${s ? ` T${s} E${e}` : ''}  ${tt}`);
  }
})();
