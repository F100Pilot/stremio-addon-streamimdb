'use strict';
const axios = require('axios');   // só para os alertas: podem ir para a rede de casa
const { slowSources } = require('./stream_probe');
const { checkVixsrc, checkVidlink } = require('./datacenter_scraper');
const { subStats } = require('./sub_fetch');
const { searchStats } = require('./subtitles_os');
let nodemailer;
try { nodemailer = require('nodemailer'); } catch { nodemailer = null; }

const CHECK_INTERVAL   = parseInt(process.env.HEALTH_CHECK_INTERVAL_MS ?? '300000', 10);   // 0 desliga
const ALERT_WEBHOOK    = process.env.ALERT_WEBHOOK;
const TG_TOKEN         = process.env.TELEGRAM_BOT_TOKEN;
const TG_CHAT          = process.env.TELEGRAM_CHAT_ID;

// Email (SMTP). Para Gmail: SMTP_USER = a tua conta, SMTP_PASS = App Password.
const SMTP_HOST = process.env.SMTP_HOST || 'smtp.gmail.com';
const SMTP_PORT = parseInt(process.env.SMTP_PORT) || 465;
const SMTP_USER = process.env.SMTP_USER;
const SMTP_PASS = process.env.SMTP_PASS;
const ALERT_EMAIL = process.env.ALERT_EMAIL; // destinatário (default: SMTP_USER)

let mailer = null;
function getMailer() {
  if (!nodemailer || !SMTP_USER || !SMTP_PASS) return null;
  if (!mailer) {
    mailer = nodemailer.createTransport({
      host: SMTP_HOST,
      port: SMTP_PORT,
      secure: SMTP_PORT === 465,
      auth: { user: SMTP_USER, pass: SMTP_PASS },
    });
  }
  return mailer;
}

// Título de teste: Star Wars (1977). Existe em qualquer fonte, e é filme —
// evita depender de uma temporada/episódio que possa sair do catálogo.
const TEST_TMDB = 11;

let lastStatus = 'ok';
let downSince  = null;
let alertSent  = false;
let lastMsg    = '';
let lastCheckAt = null;
let lastDetail = {};
// O Vidlink falha uns minutos de cada vez e recupera sozinho: avisar logo dava dois
// emails por cada soluço. Só se avisa à 3.ª verificação seguida (~15 min).
const DEGRADED_CHECKS = 3;
let degradedRun   = 0;
let degradedAlert = false;   // saiu o aviso? (sem ele também não há "reposta")

// ── Tests ─────────────────────────────────────────────────────────────────────

// Fonte 1: VixSrc, até ao master. Só a API não chega: em Dez/2026 ela dava 200
// com `src` enquanto o master dava 403 em todos os títulos, e o estado dizia OK.
let vixDiag = null;
async function testVixsrc() {
  try {
    const { ok, diag } = await checkVixsrc(TEST_TMDB);
    vixDiag = diag;
    if (ok) return { ok: true, message: 'VixSrc OK' };
    const st = diag && !diag.ok ? diag.tentativas.map(t => t.status).join('/') : 'sem resposta útil';
    return { ok: false, message: `VixSrc: master recusado (${st})` };
  } catch (e) {
    return { ok: false, message: `VixSrc: ${e.message}` };
  }
}

// Fonte 2: Vidlink, até ao manifesto DASH.
async function testVidlink() {
  try {
    const { ok } = await checkVidlink(TEST_TMDB);
    return ok ? { ok: true, message: 'Vidlink OK' } : { ok: false, message: 'Vidlink: sem vídeo na resposta' };
  } catch (e) {
    return { ok: false, message: `Vidlink: ${e.message}` };
  }
}

// O serviço está de pé se PELO MENOS UMA fonte responder. Com só uma viva
// fica "degradado": ainda serve, mas sem rede de segurança — e é justamente
// aí que interessa ser avisado, antes de ficar sem nada.
async function testAPI() {
  const [vix, vid] = await Promise.all([testVixsrc(), testVidlink()]);

  // Medição por título (stream_probe.js): uma fonte pode RESPONDER e ainda assim
  // entregar os segmentos mais devagar do que são consumidos — foi o que se viu
  // com a VixSrc em Out/2026, com a API a dar 200 o tempo todo e o vídeo a
  // parar. Só conta com amostras suficientes e recentes (ver MIN_SAMPLES).
  const lentas = slowSources();
  const lentasTxt = lentas
    .map(x => `${x.source} a ${x.medianFactor}x tempo real (mediana de ${x.samples} títulos)`)
    .join(', ');

  lastDetail = {
    vixsrc: vix.message, vidlink: vid.message,
    medido: lentas.length ? `lentas: ${lentasTxt}` : 'sem fontes lentas',
  };

  const vivas = [vix.ok && 'VixSrc', vid.ok && 'Vidlink'].filter(Boolean);
  if (!vivas.length) {
    return { ok: false, message: `ambas em baixo. ${vix.message} | ${vid.message}` };
  }

  let r;
  if (vivas.length === 2) {
    r = { ok: true, message: 'ambas as fontes OK' };
  } else {
    const morta = vix.ok ? vid.message : vix.message;
    r = { ok: true, degraded: true, message: `degradado — só ${vivas[0]} viva. Falha: ${morta}` };
  }

  if (lentas.length) {
    // `slow` distingue "lenta" de "em baixo" no texto do alerta: o remédio é
    // outro (não há redundância a repor — a fonte responde, mas engasga).
    return {
      ok: true, degraded: true, slow: true,
      message: r.degraded
        ? `${r.message} | lenta: ${lentasTxt}`
        : `as fontes respondem mas entregam devagar — ${lentasTxt}`,
    };
  }
  return r;
}

// ── Alerting ──────────────────────────────────────────────────────────────────

async function sendTelegram(text) {
  if (!TG_TOKEN || !TG_CHAT) return;
  try {
    await axios.post(
      `https://api.telegram.org/bot${TG_TOKEN}/sendMessage`,
      { chat_id: TG_CHAT, text, parse_mode: 'HTML' },
      { timeout: 8000 },
    );
    console.log('[health] Telegram enviado');
  } catch (e) {
    console.log(`[health] Telegram erro: ${e.message}`);
  }
}

async function sendWebhook(text) {
  if (!ALERT_WEBHOOK) return;
  try {
    await axios.post(ALERT_WEBHOOK, { text }, { timeout: 5000 });
  } catch (e) {
    console.log(`[health] Webhook erro: ${e.message}`);
  }
}

async function sendEmail(subject, htmlBody) {
  const transport = getMailer();
  if (!transport) return;
  const to = ALERT_EMAIL || SMTP_USER;
  try {
    // Remove tags HTML simples para o subject do email
    const cleanSubject = subject.replace(/<[^>]+>/g, '');
    await transport.sendMail({
      from: `"StreamIMDb Monitor" <${SMTP_USER}>`,
      to,
      subject: cleanSubject,
      html: htmlBody,
    });
    console.log(`[health] Email enviado para ${to}`);
  } catch (e) {
    console.log(`[health] Email erro: ${e.message}`);
  }
}

async function sendAlert(subject, body) {
  console.log(`[health] ALERTA: ${subject}`);
  const full = `${subject}\n${body}`;
  const html = `<div style="font-family:sans-serif">${subject}<br>${body.replace(/\n/g, '<br>')}</div>`;
  await Promise.all([
    sendTelegram(full),
    sendWebhook(full),
    sendEmail(subject, html),
  ]);
}

// ── Health loop ───────────────────────────────────────────────────────────────

async function healthCheck() {
  lastCheckAt = new Date().toISOString();
  const result = await testAPI();
  lastMsg = result.message;

  if (result.ok) {
    if (lastStatus === 'down') {
      const downSecs = downSince ? Math.floor((Date.now() - downSince) / 1000) : '?';
      console.log('[health] ✓ FONTES RECUPERADAS');
      await sendAlert(
        '✅ <b>StreamIMDb — Fontes Recuperadas</b>',
        `O serviço voltou a estar operacional após ${downSecs}s.\n<i>${result.message}</i>`,
      );
      downSince  = null;
      alertSent  = false;
    }

    // "Degradado" = uma fonte viva, outra em baixo. Ainda serve streams, mas
    // sem alternativa se a que resta cair. Avisa uma única vez por avaria.
    if (result.degraded) {
      if (++degradedRun >= DEGRADED_CHECKS && !degradedAlert) {
        degradedAlert = true;
        console.log(`[health] ⚠ DEGRADADO: ${result.message}`);
        await sendAlert(
          result.slow
            ? '⚠️ <b>StreamIMDb — Fonte lenta</b>'
            : '⚠️ <b>StreamIMDb — Fonte em baixo</b>',
          result.slow
            ? `${result.message}\n<i>O serviço responde, mas o vídeo vai parar para carregar nestes títulos.</i>`
            : `${result.message}\n<i>O serviço continua a funcionar, mas sem redundância.</i>`,
        );
      }
      lastStatus = 'degraded';
    } else {
      degradedRun = 0;
      if (degradedAlert) {
        degradedAlert = false;
        console.log('[health] ✓ redundância reposta');
        await sendAlert('✅ <b>StreamIMDb — Redundância reposta</b>', result.message);
      }
      lastStatus = 'ok';
    }
  } else {
    if (lastStatus !== 'down') {
      console.log(`[health] ✗ FONTES EM BAIXO: ${result.message}`);
      downSince  = Date.now();
      alertSent  = false;
      lastStatus = 'down';
    }

    const downtimeMs = Date.now() - (downSince || Date.now());
    if (!alertSent && downtimeMs > 5 * 60 * 1000) {
      await sendAlert(
        '🚨 <b>StreamIMDb — Fonte Indisponível</b>',
        `Fonte inacessível há ${Math.floor(downtimeMs / 1000)}s.\n<i>${result.message}</i>`,
      );
      alertSent = true;
    }
  }
}

function getHealthStatus() {
  return {
    status: lastStatus,
    downSince,
    lastCheck: lastCheckAt,
    lastMessage: lastMsg,
    sources: lastDetail,
    vixsrcDiag: vixDiag,
    legendas: { pesquisa: searchStats(), ficheiros: subStats() },
    checkInterval: Math.floor(CHECK_INTERVAL / 1000),
    telegram: TG_TOKEN ? 'configurado' : 'não configurado',
    email: getMailer() ? 'configurado' : 'não configurado',
  };
}

function startHealthChecks() {
  if (!CHECK_INTERVAL) {
    console.log('[health] Health checks desactivados (HEALTH_CHECK_INTERVAL_MS=0)');
    return null;
  }
  healthCheck();
  const id = setInterval(healthCheck, CHECK_INTERVAL);
  console.log(`[health] Health checks iniciados a cada ${Math.floor(CHECK_INTERVAL / 1000)}s (Telegram: ${TG_TOKEN ? 'sim' : 'não'}, Email: ${getMailer() ? 'sim' : 'não'})`);
  return id;
}

module.exports = { startHealthChecks, getHealthStatus, healthCheck, sendAlert };
