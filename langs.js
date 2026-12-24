'use strict';
// Línguas das fontes, num só sítio. Chegam como ISO 639-2 ("por"), 639-1 ("pt"),
// nome em inglês ("Portuguese (Brazilian)") ou no próprio idioma ("português").
// Dentro do addon usa-se 639-1; para o Stremio sai 639-2 (toIso3), o único que
// ele reconhece, agrupa e pré-selecciona.

// 639-1, 639-2 (o 1.º é o que vai para o Stremio), nomes.
const TABLE = [
  ['en', ['eng'], ['english', 'inglês']],
  ['pt', ['por'], ['portuguese', 'português']],
  ['pt-br', ['pob'], ['portuguese (brazil)', 'portuguese (brazilian)', 'brazilian portuguese', 'brazilian', 'português (br)']],
  ['es', ['spa'], ['spanish', 'español']],
  ['fr', ['fre', 'fra'], ['french', 'français']],
  ['de', ['ger', 'deu'], ['german', 'deutsch']],
  ['it', ['ita'], ['italian', 'italiano']],
  ['nl', ['dut', 'nld'], ['dutch']],
  ['ru', ['rus'], ['russian', 'русский']],
  ['ar', ['ara'], ['arabic', 'العربية', 'اَلْعَرَبِيَّةُ']],
  ['tr', ['tur'], ['turkish', 'türkçe']],
  ['pl', ['pol'], ['polish']],
  ['ro', ['rum', 'ron'], ['romanian']],
  ['ja', ['jpn'], ['japanese', '日本語']],
  ['ko', ['kor'], ['korean', '한국어']],
  ['zh', ['chi', 'zho'], ['chinese', '中文']],
  ['hi', ['hin'], ['hindi', 'हिन्दी']],
  ['cs', ['cze', 'ces'], ['czech']],
  ['da', ['dan'], ['danish']],
  ['el', ['gre', 'ell'], ['greek']],
  ['fi', ['fin'], ['finnish']],
  ['hu', ['hun'], ['hungarian']],
  ['no', ['nor'], ['norwegian']],
  ['sv', ['swe'], ['swedish']],
  ['he', ['heb'], ['hebrew']],
  ['uk', ['ukr'], ['ukrainian']],
  ['bg', ['bul'], ['bulgarian']],
  ['hr', ['hrv'], ['croatian']],
  ['sk', ['slo', 'slk'], ['slovak']],
  ['id', ['ind'], ['indonesian']],
  ['ms', ['may', 'msa'], ['malay']],
  ['th', ['tha'], ['thai']],
  ['vi', ['vie'], ['vietnamese', 'tiếng việt']],
  ['bn', ['ben'], ['bengali', 'বাংলা']],
  ['ur', ['urd'], ['urdu', 'اُردُو']],
  ['pa', ['pan'], ['punjabi', 'ਪੰਜਾਬੀ']],
  ['sw', ['swa'], ['swahili', 'kiswahili']],
  ['fil', ['fil'], ['filipino']],
];
const TO_1 = new Map(), TO_3 = new Map(), NAMES = [];
for (const [iso1, iso3s, names] of TABLE) {
  TO_3.set(iso1, iso3s[0]);
  for (const k of [iso1, ...iso3s, ...names]) TO_1.set(k, iso1);
  for (const n of names) NAMES.push([n, iso1]);
}
TO_1.set('pt-pt', 'pt'); TO_1.set('nb', 'no');
NAMES.sort((a, b) => b[0].length - a[0].length);   // "portuguese (brazil)" antes de "portuguese"

// → 639-1, ou o próprio texto se for desconhecido (ex.: "eng-forced"), ou null.
function normalizeLang(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return null;
  if (TO_1.has(s)) return TO_1.get(s);
  if (/^[a-z]{2,3}-[a-z0-9-]+$/.test(s)) return s;
  return NAMES.find(([n]) => s.includes(n))?.[1] || s;
}

// Língua de uma faixa de ÁUDIO para o título ("🔊 EN/IT"): só o código curto.
function shortLang(raw) {
  const l = normalizeLang(raw);
  const two = l && (TO_1.get(l.split('-')[0]) || l).match(/^([a-z]{2})(-|$)/);
  return two ? two[1] : null;
}

const toIso3 = lang => TO_3.get(TO_1.get(String(lang || '').toLowerCase())) || String(lang || 'und').toLowerCase();

module.exports = { normalizeLang, shortLang, toIso3 };
