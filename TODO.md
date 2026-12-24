# TODO

- [ ] **Endereço secreto para o addon** (decidido em Dez/2026: ainda não avançar).
  O servidor de casa recebe pedidos de ~480 títulos/24h, de muita gente, e o
  vídeo passa todo pela ligação de casa.
  - O addon responde só em `{SERVER_URL}/<código>/manifest.json`; sem código
    definido no `.env`, tudo continua como agora.
  - Um script no servidor gera o código, guarda-o no `.env`, reinicia e mostra
    o endereço. O código nunca vai para o git nem para o `/health`.
  - Decidir se `/health` também fica protegido (mostra os títulos pedidos).
  - Depois: reinstalar no Stremio e no Nuvio, avisar quem deve continuar a ter
    acesso, e pôr o código no `UPSTREAM_URL` do Vercel.
