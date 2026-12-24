// As chaves ficam no .env, nunca aqui: o repositório é público.
module.exports = {
  apps: [{ name: 'stremio-addon', script: 'server.js', env: { PORT: 7000 } }],
};
