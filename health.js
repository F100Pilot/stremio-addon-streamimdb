'use strict';
const axios = require('axios');   // só para os alertas: podem ir para a rede de casa
const { slowSources } = require('./stream_probe');
const sources = require('./providers');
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

const diags = {};   // "vixsrcDiag" → resumo da última tentativa

async function testSource(p) {
  try {
    const r = await p.check(TEST_TMDB);
    if (r.diag !== undefined) diags[`${p.name.toLowerCase()}Diag`] = r.diag;
    return { name: p.name, limited: p.limited, ok: r.ok, message: r.message };
  } catch (e) {
    return { name: p.name, limited: p.limited, ok: false, message: `${p.name}: ${e.message}` };
  }
}

// O serviço está de pé se PELO MENOS UMA fonte responder. Com alguma em baixo
// fica "degradado": ainda serve, mas com menos alternativas — e é justamente
// aí que interessa ser avisado, antes de ficar sem nada.
async function testAPI() {
  const testes = await Promise.all(sources.all().map(testSource));

  // Medição por título (stream_probe.js): uma fonte pode RESPONDER e ainda assim
  // entregar os segmentos mais devagar do que são consumidos — foi o que se viu
  // com a VixSrc em Out/2026, com a API a dar 200 o tempo todo e o vídeo a
  // parar. Só conta com amostras suficientes e recentes (ver MIN_SAMPLES).
  const lentas = slowSources();
  const lentasTxt = lentas
    .map(x => (x.failing ? `${x.source} falhou ${x.errors} de ${x.samples + x.errors} medições`
      : `${x.source} a ${x.medianFactor}x tempo real (mediana de ${x.samples} títulos)`))
    .join(', ');

  lastDetail = {
    ...Object.fromEntries(testes.map(t => [t.name.toLowerCase(), t.message])),
    medido: lentas.length ? `com problemas: ${lentasTxt}` : 'sem fontes lentas',
  };

  const contam = testes.filter(t => !t.limited);
  const vivas = contam.filter(t => t.ok), mortas = contam.filter(t => !t.ok);
  const falhas = mortas.map(t => t.message).join(' | ');
  if (!vivas.length) return { ok: false, message: `todas em baixo. ${falhas}` };

  const r = mortas.length
    ? { ok: true, degraded: true, message: `degradado — a funcionar: ${vivas.map(t => t.name).join(', ')}. Falha: ${falhas}` }
    : { ok: true, message: 'todas as fontes OK' };

  if (lentas.length) {
    // `slow` distingue "lenta" de "em baixo" no texto do alerta: o remédio é
    // outro (não há redundância a repor — a fonte responde, mas engasga).
    return {
      ok: true, degraded: true, slow: true,
      message: r.degraded
        ? `${r.message} | a entregar mal: ${lentasTxt}`
        : `as fontes respondem mas entregam mal — ${lentasTxt}`,
    };
  }
  return r;
}

// As mensagens trazem texto das fontes, e os avisos saem em HTML.
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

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
        `O serviço voltou a estar operacional após ${downSecs}s.\n<i>${esc(result.message)}</i>`,
      );
      downSince  = null;
      alertSent  = false;
    }

    // "Degradado" = pelo menos uma fonte em baixo. Ainda serve streams, mas
    // com menos alternativas. Avisa uma única vez por avaria.
    if (result.degraded) {
      if (++degradedRun >= DEGRADED_CHECKS && !degradedAlert) {
        degradedAlert = true;
        console.log(`[health] ⚠ DEGRADADO: ${result.message}`);
        await sendAlert(
          result.slow
            ? '⚠️ <b>StreamIMDb — Fonte lenta</b>'
            : '⚠️ <b>StreamIMDb — Fonte em baixo</b>',
          result.slow
            ? `${esc(result.message)}\n<i>O serviço responde, mas o vídeo vai parar para carregar nestes títulos.</i>`
            : `${esc(result.message)}\n<i>O serviço continua a funcionar, mas com menos fontes.</i>`,
        );
      }
      lastStatus = 'degraded';
    } else {
      degradedRun = 0;
      if (degradedAlert) {
        degradedAlert = false;
        console.log('[health] ✓ redundância reposta');
        await sendAlert('✅ <b>StreamIMDb — Redundância reposta</b>', esc(result.message));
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
        `Fonte inacessível há ${Math.floor(downtimeMs / 1000)}s.\n<i>${esc(result.message)}</i>`,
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
    ...diags,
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
