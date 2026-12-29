'use strict';
// Reescrita dos manifestos HLS e DASH para tudo passar pelo nosso proxy.
const { SERVER_BASE } = require('./config');
const { sign } = require('./proxy_token');

// Constrói o URL do proxy para uma URI. `asPlaylist` decide a rota:
// - true  → /hls (sub-playlist m3u8: variante de vídeo, faixa de áudio/legenda)
// - false → /seg (segmento de média: .ts, init segment, chave, etc.)
// NÃO usamos a extensão para decidir: a VixSrc serve playlists em formato de
// query (…?type=video&rendition=480p) sem ".m3u8", por isso o contexto da
// playlist (que tag precede a URI) é a única forma fiável de distinguir.
function proxifyUri(rawUri, manifestUrl, ref, asPlaylist, id) {
  let abs; try { abs = new URL(rawUri, manifestUrl).href; } catch { abs = rawUri; }
  // `s` marca uma sub-playlist, para o /plays distinguir o master; `i` é o episódio,
  // para se saber qual é o seguinte (next_episode.js).
  if (asPlaylist) return `${SERVER_BASE}/hls/${sign({ u: abs, r: ref, s: 1, ...(id ? { i: id } : {}) })}.m3u8`;
  const tok = sign({ u: abs, r: ref });
  // Segmentos de legenda (faixas SUBTITLES do HLS): vão por /sub, que os serve
  // como text/vtt. Pelo /seg saíam com nome .ts, e há leitores que seleccionam
  // a faixa mas não mostram nada.
  if (/\.(vtt|webvtt|srt)(\?|$)/i.test(abs)) return `${SERVER_BASE}/sub/${tok}.vtt`;
  return `${SERVER_BASE}/seg/${tok}.ts`;
}

// Os segmentos de uma lista estão todos na mesma pasta e com a mesma query. Um só
// token para a pasta e o nome do ficheiro à vista: a lista de um filme passa de
// 1 MB para metade (e comprime quase por inteiro), e assina-se uma vez em vez de
// milhares. O Referer vai só com a origem, que é o que um browser manda à CDN.
function segmentProxy(manifestUrl, ref) {
  let short; try { short = `${new URL(ref).origin}/`; } catch { short = ref; }
  const dirs = new Map();
  return rawUri => {
    let u; try { u = new URL(rawUri, manifestUrl); } catch { return proxifyUri(rawUri, manifestUrl, ref, false); }
    const cut = u.pathname.lastIndexOf('/') + 1;
    const name = u.pathname.slice(cut);
    if (!SEG_NAME.test(name) || /\.(vtt|webvtt|srt)$/i.test(name)) return proxifyUri(rawUri, manifestUrl, ref, false);
    const d = u.origin + u.pathname.slice(0, cut), key = d + u.search;
    if (!dirs.has(key)) dirs.set(key, `${SERVER_BASE}/sg/${sign({ d, q: u.search, r: short })}`);
    return `${dirs.get(key)}/${name}.ts`;
  };
}
const SEG_NAME = /^[\w-][\w.-]*$/;   // só um nome de ficheiro: nem "..", nem "/", nem %
const segmentUrl = (t, name) => (SEG_NAME.test(name) ? t.d + name + t.q : null);

const attr = (line, key) => (line.match(new RegExp(`${key}="([^"]+)"`, 'i')) || [])[1] || '';

// Decide se uma faixa de áudio #EXT-X-MEDIA é inglesa (por LANGUAGE ou NAME).
function audioIsEnglish(line) {
  return /^en/i.test(attr(line, 'LANGUAGE')) || /english|ingl[eê]s/i.test(attr(line, 'NAME'));
}
// Prioridade de uma faixa de legendas — quanto menor, mais cedo fica listada
// (PT primeiro, depois EN, depois as restantes pela ordem original).
function subtitlePriority(line) {
  if (/^por/i.test(attr(line, 'LANGUAGE')) || /portugu[eê]s/i.test(attr(line, 'NAME'))) return 0;
  return audioIsEnglish(line) ? 1 : 2;
}
// Define (ou substitui) um atributo sem aspas (DEFAULT=YES/NO) numa linha m3u8.
function setFlag(line, key, value) {
  const re = new RegExp(`${key}=(?:"[^"]*"|[^,]*)`, 'i');
  return re.test(line) ? line.replace(re, `${key}=${value}`) : `${line},${key}=${value}`;
}

// Tecto de resolução. Por stream: o token pode trazer `m` (altura máxima) — é
// assim que a entrada "720p" de uma fonte 1080p é servida. Global:
// MAX_STREAM_HEIGHT (por omissão 0 = sem tecto, por preferência do utilizador
// pela definição maior). Só se cortam variantes ACIMA do tecto, e só se sobrar
// pelo menos uma — nunca se deixa um título sem vídeo.
const MAX_HEIGHT = parseInt(process.env.MAX_STREAM_HEIGHT, 10) || 0;

function capHlsVariants(body, max) {
  if (!max || !body.includes('#EXT-X-STREAM-INF')) return body;
  const lines = body.split('\n');
  const height = l => parseInt((l.match(/RESOLUTION=\d+x(\d+)/i) || [])[1], 10) || 0;
  const infs = lines.filter(l => l.trim().startsWith('#EXT-X-STREAM-INF'));
  if (!infs.some(l => height(l) && height(l) <= max)) return body;
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (t.startsWith('#EXT-X-STREAM-INF') && height(t) > max) {
      // salta a tag e a URI da variante (próxima linha não vazia e não-tag)
      let j = i + 1;
      while (j < lines.length && !lines[j].trim()) j++;
      if (j < lines.length && !lines[j].trim().startsWith('#')) i = j;
      continue;
    }
    out.push(lines[i]);
  }
  return out.join('\n');
}

// O XML é de terceiros: lê-se tag a tag (`[^<>]*`), sem expressões que atravessem o
// ficheiro. Com elas, 40 KB feitos à medida prendiam o servidor 29 s (Dez/2026).
function capDashRepresentations(xml, max) {
  if (!max) return xml;
  const FIM = '</Representation>', blocos = [];
  const re = /<Representation\b[^<>]*>/g;
  for (let m; (m = re.exec(xml));) {
    const h = /\bheight="(\d+)"/.exec(m[0])?.[1];
    if (!h) continue;
    if (!m[0].endsWith('/>')) {
      const fim = xml.indexOf(FIM, re.lastIndex);
      if (fim < 0) break;
      re.lastIndex = fim + FIM.length;
    }
    blocos.push({ h: +h, de: m.index, ate: re.lastIndex });
  }
  if (!blocos.some(b => b.h <= max)) return xml;
  let out = '', pos = 0;
  for (const b of blocos) if (b.h > max) { out += xml.slice(pos, b.de); pos = b.ate; }
  return out + xml.slice(pos);
}

// Reordena in loco as linhas que casam com `re`, sem mexer nas outras.
function sortLines(lines, re, cmp) {
  const idx = [];
  lines.forEach((l, i) => { if (re.test(l.trim())) idx.push(i); });
  const sorted = idx.map(i => lines[i]).sort(cmp);
  idx.forEach((i, k) => { lines[i] = sorted[k]; });
}

// Reescreve um manifesto HLS inteiro, encaminhando cada URI pelo nosso proxy.
// É sensível ao contexto: numa master playlist as URIs são sub-playlists (→/hls),
// numa media playlist são segmentos (→/seg). A tag anterior desambigua.
function rewriteManifest(body, manifestUrl, ref, max, id) {
  const lines = capHlsVariants(body, max || MAX_HEIGHT).split('\n');
  const proxyAttr = (t, asPlaylist) => t.replace(/URI="([^"]+)"/, (_, uri) => `URI="${proxifyUri(uri, manifestUrl, ref, asPlaylist, id)}"`);
  const isAudio = l => /#EXT-X-MEDIA/i.test(l) && /TYPE=AUDIO/i.test(l);

  // Que GROUP-IDs de áudio têm faixa inglesa? Só nesses é que forçamos o inglês
  // como DEFAULT — os outros mantêm o default original (não queremos deixar um
  // grupo sem default nenhum).
  const groupsWithEn = new Set(lines.filter(l => isAudio(l) && audioIsEnglish(l)).map(l => attr(l, 'GROUP-ID')));
  const enDefaultDone = new Set(); // GROUP-IDs onde já marcámos o inglês default
  const segment = segmentProxy(manifestUrl, ref);
  let prevTag = '';

  const mapped = lines.map(line => {
    const t = line.trim();
    if (!t) return line;
    if (t.startsWith('#')) {
      prevTag = t;
      if (!/URI="([^"]+)"/.test(t)) return line;
      // Áudio e legendas → sub-playlists.
      if (t.startsWith('#EXT-X-MEDIA')) {
        const out = proxyAttr(t, true);
        const group = attr(t, 'GROUP-ID');
        if (!isAudio(t) || !groupsWithEn.has(group)) return out;
        if (!audioIsEnglish(t) || enDefaultDone.has(group)) return setFlag(out, 'DEFAULT', 'NO');
        enDefaultDone.add(group);
        return setFlag(setFlag(out, 'DEFAULT', 'YES'), 'AUTOSELECT', 'YES');
      }
      if (t.startsWith('#EXT-X-I-FRAME')) return proxyAttr(t, true);
      // Init segment e chave AES → bytes. Sem isto a chave relativa
      // ("/storage/enc.key") resolvia contra o NOSSO domínio → 404 → o player
      // ficava preso a carregar, sem conseguir decifrar.
      if (/^#EXT-X-(MAP|KEY|SESSION-KEY)/.test(t)) return proxyAttr(t, false);
      return line;
    }
    // Linha de URI: variante de vídeo (depois de #EXT-X-STREAM-INF) → /hls;
    // caso contrário é um segmento de média (após #EXTINF, etc.) → /seg.
    const isVariant = prevTag.startsWith('#EXT-X-STREAM-INF');
    prevTag = '';
    return isVariant ? proxifyUri(t, manifestUrl, ref, true, id) : segment(t);
  });

  // O Stremio Android ignora o DEFAULT=YES e escolhe pela ordem de listagem:
  // áudio inglês primeiro; legendas PT, depois EN.
  sortLines(mapped, /^#EXT-X-MEDIA:.*TYPE=AUDIO/i, (a, b) => audioIsEnglish(b) - audioIsEnglish(a));
  sortLines(mapped, /^#EXT-X-MEDIA:.*TYPE=SUBTITLES/i, (a, b) => subtitlePriority(a) - subtitlePriority(b));
  return mapped.join('\n');
}

// ── DASH (Vidlink) ───────────────────────────────────────────────────────────
// Os segmentos são templates ($RepresentationID$, $Number$) com caminho absoluto
// ("/sacdn/...?host=...&sc=..."), por isso não dá para assinar cada URL como no
// HLS. Cada caminho passa a apontar para /dseg/{token}/..., onde o token
// assinado fixa a origem (o proxy do Vidlink), a CDN pedida (`host`) e o Referer.
function rewriteMpd(xml, mpdUrl, ref, max) {
  const mpd = new URL(mpdUrl);
  const pre = `${SERVER_BASE}/dseg/${sign({ o: mpd.origin, h: mpd.searchParams.get('host'), r: ref })}`;
  const fix = v => {
    if (v.startsWith('/')) return pre + v;
    if (v.startsWith(mpd.origin + '/')) return pre + v.slice(mpd.origin.length);
    return v;   // relativo: resolve-se contra o URL do manifesto, que já é nosso
  };
  // A faixa de áudio do Vidlink vem com lang="und" e o leitor do Stremio no
  // Android não a activa (o Nuvio activa). Marca-se como a língua pedida.
  const lang = process.env.DASH_AUDIO_LANG || 'en';
  return capDashRepresentations(xml, max || MAX_HEIGHT)
    .replace(/<AdaptationSet\b[^<>]*>/g, tag => {
      if (!tag.includes('contentType="audio"')) return tag;
      return /\blang=/.test(tag) ? tag.replace(/\blang="(?:und)?"/, () => `lang="${lang}"`)
        : tag.replace('<AdaptationSet', () => `<AdaptationSet lang="${lang}"`);
    })
    .replace(/\b(initialization|media|sourceURL)="([^"]+)"/g, (_, a, v) => `${a}="${fix(v)}"`)
    .replace(/<BaseURL>([^<]+)<\/BaseURL>/g, (_, v) => `<BaseURL>${fix(v.trim())}</BaseURL>`);
}

// O pedido de um segmento DASH → URL real, ou null se sair do que o token permite.
function dashSegmentUrl(token, path, query) {
  let u;
  try { u = new URL(token.o + path + query); } catch { return null; }
  // Depois de normalizado: "/sacdn/../x" sairia da pasta permitida.
  if (u.origin !== token.o || !u.pathname.startsWith('/sacdn/')) return null;
  if (u.searchParams.getAll('host').some(h => h !== token.h)) return null;
  return u.href;
}

module.exports = { rewriteManifest, rewriteMpd, dashSegmentUrl, segmentUrl };
