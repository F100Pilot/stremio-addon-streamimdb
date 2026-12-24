'use strict';
// Configuração partilhada. Tem de ser o primeiro require do server.js: é aqui
// que o .env é lido.
const path = require('path');

// O .env manda sobre o ambiente do processo: o PM2 guarda as variáveis com que
// foi arrancado, e uma chave trocada no .env continuava a perder para a antiga.
// Valores vazios não contam, para um "TMDB_API_KEY=" por preencher não apagar
// o que já lá está.
const parsed = require('dotenv').config({ path: path.join(__dirname, '.env') }).parsed || {};
for (const [k, v] of Object.entries(parsed)) if (v !== '') process.env[k] = v;

const PORT = process.env.PORT || 7000;

module.exports = {
  PORT,
  VERSION: require('./package.json').version,
  SERVER_BASE: (process.env.SERVER_URL || `http://localhost:${PORT}`).replace(/\/$/, ''),
  // Um só User-Agent para tudo o que vai às fontes: o que se mede é o que se serve.
  UA: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36',
  // Para o /health confirmar que uma chave trocada está mesmo a ser usada.
  TMDB_KEY_ORIGIN: parsed.TMDB_API_KEY ? '.env' : process.env.TMDB_API_KEY ? 'ambiente do processo' : 'em falta',
};
