'use strict';
// Em que passo ficou cada procura de uma fonte (→ /health). Só códigos e tempos: nada de
// títulos nem de texto vindo de fora.
function registo() {
  const stats = { passos: {}, recentes: [] };
  const anota = (passo, t0) => {
    stats.passos[passo] = (stats.passos[passo] || 0) + 1;
    stats.recentes.unshift({ at: new Date().toISOString(), passo, ms: Date.now() - t0 });
    stats.recentes.length = Math.min(stats.recentes.length, 20);
  };
  return { stats, anota };
}

module.exports = { registo };
