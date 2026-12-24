'use strict';
// Legendas externas, pelo addon público de legendas do Stremio
// (opensubtitles-v3.strem.io): protocolo de addon normal, sem conta nem chave.
//
// Antes usava-se a pesquisa de rest.opensubtitles.org com download directo do
// dl.opensubtitles.org. Em Dez/2026 os downloads passaram a ter uma protecção
// contra robôs (401 "Making sure you're not a bot"): a lista aparecia, mas
// nenhuma legenda abria. Não se contorna — usa-se o serviço feito para isto.
//
// O addon não diz o nome do release, por isso não há % de correspondência: a
// ordem é a dele. Se falhar, os streams ficam só com as legendas da fonte.
const { web } = require('./net');

const BASE    = (process.env.SUBTITLES_ADDON || 'https://opensubtitles-v3.strem.io').replace(/\/+$/, '');
const ENABLED = process.env.OPENSUBTITLES !== 'off';
// `pob` (português do Brasil) entra por defeito porque é de longe o mais
// abundante. A ordem aqui é a ordem em que aparecem na lista do Stremio.
const LANGS   = (process.env.OPENSUBTITLES_LANGS || 'por,pob,eng').split(',').map(s => s.trim()).filter(Boolean);
const TIMEOUT = parseInt(process.env.OPENSUBTITLES_TIMEOUT_MS) || 8000;
const MAX_PER_LANG = parseInt(process.env.OPENSUBTITLES_MAX) || 3;

const stats = { ok: 0, vazias: 0, falhas: 0, ultimaFalha: null };

// → [{ url, lang, name }] (lang em ISO 639-2, como o Stremio espera).
async function fetchExternalSubtitles(imdbId, type, season, episode) {
  if (!ENABLED) return [];
  const id = type === 'series' ? `${imdbId}:${season}:${episode}` : imdbId;
  try {
    const res = await web.get(`${BASE}/subtitles/${type}/${encodeURIComponent(id)}.json`, {
      timeout: TIMEOUT, validateStatus: () => true,
    });
    const todas = res.data && res.data.subtitles;
    if (res.status !== 200 || !Array.isArray(todas)) throw new Error(`HTTP ${res.status}`);
    const out = [];
    for (const lang of LANGS) {
      todas.filter(s => s && s.lang === lang && /^https?:/.test(s.url || '')).slice(0, MAX_PER_LANG)
        .forEach((s, i) => out.push({ url: s.url, lang, name: `OpenSubtitles ${i + 1}` }));
    }
    stats[out.length ? 'ok' : 'vazias']++;
    console.log(`[subs] ${id}: ${todas.length} no addon, ${out.length} escolhida(s)`);
    return out;
  } catch (e) {
    stats.falhas++;
    stats.ultimaFalha = { at: new Date().toISOString(), motivo: e.message };
    console.log(`[subs] ${id} falhou: ${e.message}`);
    return [];
  }
}

module.exports = { fetchExternalSubtitles, searchStats: () => ({ ...stats }) };
