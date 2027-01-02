'use strict';
// Cronologia dos últimos arranques, para o /health.
//
// Medir do lado do servidor não explica um leitor que fica preso: aqui vê-se o
// que CADA leitor pediu depois do play, quando, e se recebeu tudo — e portanto
// em que passo parou. Sem IPs nem títulos; só o leitor (User-Agent) e os passos.
const crypto = require('crypto');

const MAX_PLAYS = 25;
// Guardam-se os primeiros passos (como arrancou) E os últimos: era no fim que o
// registo parava, e é aí que o vídeo pára — o momento da avaria ficava invisível.
const INICIO = 6;
const MAX_STEPS = 30;
const GAP_MS = 5 * 60 * 1000;
// O /plays é público e o User-Agent é o que o visitante quiser: só saem nomes conhecidos.
const LEITOR = /\b(Stremio|Nuvio|ExoPlayerLib|ExoPlayer|Media3|LibVLC|VLC|libmpv|mpv|Lavf|AppleCoreMedia|Infuse|Kodi|okhttp|Dalvik|Edg|Firefox|Chrome|Safari|curl|node|axios)(?:\/(\d[\d.]{0,15}))?/gi;
const SISTEMA = /\b(Android(?: \d{1,2})?|Windows|iPhone|iPad|Apple ?TV|Mac OS X|Tizen|Web0S)\b/i;
function leitor(ua) {
  const s = String(ua || '').slice(0, 300);
  const nomes = [...new Set([...s.matchAll(LEITOR)].map(([, n, v]) => (v ? `${n}/${v}` : n)))].slice(0, 3);
  return [SISTEMA.exec(s)?.[1] || (/\bLinux\b/i.test(s) && 'Linux'), ...nomes].filter(Boolean).join(' · ') || (s ? 'outro' : '(sem)');
}

const salt = crypto.randomBytes(8);
const plays = [];                 // do mais recente para o mais antigo

function who(req) {
  const ip = req.headers['cf-connecting-ip'] || req.socket.remoteAddress || '';
  return crypto.createHash('sha256').update(salt).update(ip).digest('hex').slice(0, 6);
}

// Uso na última hora, só em números: leitores (IPs diferentes) e listas pedidas.
const HORA = 60 * 60 * 1000;
const leitores = new Map(), titulos = new Map(), procuras = [];
function limpa(agora) {
  for (const m of [leitores, titulos]) for (const [k, t] of m) if (agora - t > HORA || m.size > 5000) m.delete(k);
  while (procuras.length && (agora - procuras[0] > HORA || procuras.length > 20000)) procuras.shift();
}
function usage() {
  limpa(Date.now());
  return { leitores: leitores.size, procuras: procuras.length, titulos: titulos.size };
}

function middleware(req, res, next) {
  const lista = req.path.startsWith('/stream/');
  if (lista) {
    const t = Date.now();
    limpa(t); leitores.set(who(req), t); titulos.set(req.path.slice(0, 60), t); procuras.push(t);
    return next();
  }
  const rota = req.path.match(/^\/(hls|sg|seg|sub|dash|dseg)\//)?.[1];
  if (!rota) return next();
  const agora = Date.now();
  const quem = who(req);
  leitores.set(quem, agora);
  const ua = leitor(req.headers['user-agent']);
  let play = plays.find(p => p.quem === quem && agora - p.ultimo < GAP_MS);

  // Um master (token sem `s`, a marca das sub-playlists) abre um arranque novo.
  let master = rota === 'dash';
  let detalhe = '', ficheiro = '';   // `ficheiro` é da fonte: nunca sai daqui, só serve para numerar
  if (rota !== 'dseg') {
    try {
      const t = JSON.parse(Buffer.from(req.path.split('/')[2].split('.')[0], 'base64url').toString());
      if (rota === 'hls') {
        master = !t.s && !t.b;
        const q = new URL(t.u || 'x:').searchParams;
        detalhe = !t.s ? 'MASTER' : `${/^(video|audio|subtitle)$/.exec(q.get('type'))?.[0] || 'variante'} ${/^(\d{3,4}p|[a-z]{2,3})$/.exec(q.get('rendition'))?.[0] || ''}`;
      } else if (rota === 'sg') ficheiro = t.d + req.path.split('/')[3];
      else if (rota === 'seg' && /\.key(\?|$)/.test(t.u)) detalhe = 'chave';
      else if (rota === 'seg') ficheiro = t.u;
    } catch { /* fica sem detalhe */ }
  }
  if (!play || (master && play.passos.length > 1)) {
    play = { quem, inicio: agora, ultimo: agora, at: new Date(agora).toISOString().slice(11, 19), passos: [], mais: 0, vistos: [] };
    plays.unshift(play);
    if (plays.length > MAX_PLAYS) plays.pop();
  }
  play.ultimo = agora;
  // Cheio: deita-se fora o mais antigo do meio, nunca o fim.
  if (play.passos.length >= MAX_STEPS) { play.passos.splice(INICIO, 1); play.mais++; }

  if (ficheiro) {
    if (!play.vistos.includes(ficheiro)) play.vistos.push(ficheiro);
    detalhe = `segmento ${play.vistos.indexOf(ficheiro) + 1}`;
  }
  const passo = { t: +((agora - play.inicio) / 1000).toFixed(1), m: req.method, rota, detalhe: detalhe.trim(), ua };
  if (req.headers.range) passo.range = /^bytes=\d{0,15}-\d{0,15}$/.test(req.headers.range) ? req.headers.range : 'outro';
  play.passos.push(passo);
  // `finish` = enviado por inteiro; `close` sem ele = o leitor desligou a meio.
  res.on('close', () => {
    passo.status = res.statusCode;
    if (res.locals.motivo) passo.motivo = res.locals.motivo;   // recusado ou renovado
    passo.dur = +((Date.now() - agora) / 1000).toFixed(1);
    if (!res.writableFinished) passo.cortado = true;
  });
  next();
}

function recentPlays() {
  return plays.map(({ quem, at, passos, mais }) => ({ quem, at, mais, passos }));
}

module.exports = { middleware, recentPlays, usage };
