'use strict';
// Diagnóstico geral, a correr no servidor com o addon ligado:
// para alguns títulos pede a lista ao addon local e testa, em cada entrada,
// o manifesto, um segmento de vídeo e as legendas. Resultado compacto, para colar.
// Uso: node diag_geral.js [base]   (por defeito http://localhost:7000)
const BASE = (process.argv[2] || `http://localhost:${process.env.PORT || 7000}`).replace(/\/$/, '');
const TITULOS = [
  ['movie', 'tt0076759', 'Star Wars (1977)'],
  ['movie', 'tt15239678', 'Dune: Part Two'],
  ['series', 'tt1442437:9:3', 'Modern Family 9x3'],
  ['series', 'tt0903747:1:1', 'Breaking Bad 1x1'],
  ['movie', 'tt0017925', 'The General (1926)'],
];
const get = async (url, { timeout = 30000, bin = false } = {}) => {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(timeout) });
    return { status: r.status, data: bin ? Buffer.from(await r.arrayBuffer()) : await r.text() };
  } catch (e) { return { status: 'ERRO ' + (e.cause?.code || e.name), data: '' }; }
};
const seg = s => `${(s / 1000).toFixed(1)}s`;

async function testaVideo(url) {
  const t0 = Date.now();
  if (!url.startsWith(BASE) && /\.mp4$/i.test(url)) {   // ficheiro directo
    const r = await fetch(url, { headers: { Range: 'bytes=0-262143' }, signal: AbortSignal.timeout(30000) }).catch(e => ({ status: `ERRO ${e.name}` }));
    r.body?.cancel();
    return `ficheiro ${r.status} · ${r.headers?.get('content-type')} em ${seg(Date.now() - t0)}`;
  }
  const m = await get(url);
  if (m.status !== 200) return `manifesto ${m.status}`;
  const body = String(m.data);
  let segUrl = null;
  if (url.includes('/dash/')) {
    const tpl = (body.match(/media="([^"]+)"/) || [])[1];
    const rep = (body.match(/<Representation[^>]*id="([^"]+)"/) || [])[1] || '0';
    if (tpl) segUrl = tpl.replace(/&amp;/g, '&').replace('$RepresentationID$', rep).replace(/\$Number(%0\d+d)?\$/, (_, f) => f ? '1'.padStart(+f.slice(2, -1), '0') : '1');
  } else {
    const v = body.split('\n').find(l => /^https?:/.test(l.trim()));
    if (!v) return 'manifesto sem variantes';
    const vb = await get(v.trim());
    if (vb.status !== 200) return `variante ${vb.status}`;
    segUrl = (String(vb.data).split('\n').find(l => /^https?:/.test(l.trim())) || '').trim() || null;
  }
  if (!segUrl) return 'sem segmentos';
  const t1 = Date.now();
  const s = await get(segUrl, { bin: true });
  const bytes = s.data.length;
  return `segmento ${s.status} · ${Math.round(bytes / 1024)} KB em ${seg(Date.now() - t1)} (total ${seg(Date.now() - t0)})`;
}

async function testaLegenda(sub) {
  const r = await get(sub.url);
  const txt = String(r.data || '');
  const ok = r.status === 200 && /^\uFEFF?WEBVTT/.test(txt);
  const cues = (txt.match(/-->/g) || []).length;
  return `${sub.lang}: ${r.status}${ok ? ` · ${cues} falas` : ` · NÃO é WEBVTT (${txt.slice(0, 40).replace(/\s+/g, ' ')})`}`;
}

(async () => {
  const h = await get(`${BASE}/health`);
  console.log(`== ${BASE} · /health ${h.status}: ${String(h.data).slice(0, 300).replace(/\s+/g, ' ')}\n`);
  for (const [type, id, nome] of TITULOS) {
    const t0 = Date.now();
    const r = await get(`${BASE}/stream/${type}/${id}.json`, { timeout: 60000 });
    let streams = [];
    try { streams = JSON.parse(r.data).streams || []; } catch {}
    console.log(`### ${nome} — lista ${r.status} em ${seg(Date.now() - t0)} · ${streams.length} entrada(s)`);
    for (const s of streams) {
      if (!s.url) { console.log(`  - ${s.title} (sem url)`); continue; }
      const subs = s.subtitles || [];
      console.log(`  - ${s.title.replace(/\n/g, ' ')}`);
      console.log(`      vídeo: ${await testaVideo(s.url)}`);
      if (!subs.length) { console.log('      legendas: nenhuma'); continue; }
      const langs = [...new Set(subs.map(x => x.lang))];
      const amostra = [subs.find(x => /^(por|pob|pt)/i.test(x.lang)), subs.find(x => /^(eng|en)/i.test(x.lang))].filter(Boolean);
      const res = [];
      for (const x of (amostra.length ? amostra : subs.slice(0, 2))) res.push(await testaLegenda(x));
      console.log(`      legendas: ${subs.length} (${langs.slice(0, 8).join(', ')}${langs.length > 8 ? '…' : ''}) · ${res.join(' | ')}`);
    }
    console.log('');
  }
})().catch(e => { console.error('ERRO', e.message); process.exit(1); });
