# StreamIMDb Connector v1.5.0

## Comandos
```
npm install
npm test             # servidor real contra uma CDN falsa
node server.js       # porta 7000 ou process.env.PORT
node diag_geral.js https://<domínio>   # fontes, vídeo e legendas de 5 títulos
```
Deploy: servidor caseiro (Proxmox, IP residencial) via PM2 + Cloudflare Tunnel.
Reiniciar: `pm2 restart stremio-addon --update-env`

## Estrutura
- `config.js` — lê o `.env` (que manda sobre o ambiente do PM2), porta, versão, User-Agent
- `net.js` — cliente HTTP (`web`) para tudo o que vem de fora; **recusa IPs locais**. Também
  `cdnHeaders` (Referer/Origin) e `hedged` (repete em paralelo um pedido pendurado)
- `server.js` — rotas: addon, proxy (`/hls` `/sg` `/seg` `/dash` `/dseg` `/sub`), `/health`, `/plays`
- `access.js` — endereço privado opcional (`ACCESS_KEY`)
- `acessos.js` — registo privado (hora, título, resultado; sem IPs) em `acessos.log`, só no servidor.
  Ler: `node acessos.js 50`
- `addon.js` — manifesto Stremio + handler de streams (valida o id)
- `scraper.js` — lista por título: fontes, legendas, medição, cache, sobrecarga
- `providers/browser.js` — resolver por browser (Chromium headless), último recurso dos players
  externos; recusa IPs privados em cada pedido
- `providers/` — um ficheiro por fonte (`vixsrc.js`, `vidlink.js`, `vidrock.js`, `vidnest.js`,
  `beamcube.js`, `archive.js`); `index.js` tem o contrato, o registo e a procura em todas. Partilhados:
  `manifest.js` (ler o manifesto), `quality.js` (alturas), `gcm.js` (AES-GCM),
  `passos.js` (onde parou cada procura, para o `/health`). Fonte nova = ficheiro novo + `register`.
  O `name` vai nos endereços já entregues: nunca mudar
- `hls_rewrite.js` — reescrita dos manifestos HLS e DASH; `hls_parse.js` — leitura de playlists
- `prefetch.js` — no play, adianta variante, áudio, chave e 1.os segmentos
- `next_episode.js` — nos últimos 3 min de um episódio prepara o seguinte
  (`/health` → `seguinte`: preparados e usados)
- `stream_probe.js` — mede o débito por título e ordena
- `sub_fetch.js` — descarrega legendas e converte para WebVTT; `subtitles_os.js` — legendas externas
- `langs.js` — línguas (639-1 por dentro, 639-2 para o Stremio); `tmdb.js` — IMDb → TMDB
- `plays.js` — cronologia dos últimos arranques por leitor (sem IPs nem títulos) e uso da última hora
- `health.js` — testa as fontes de 5 em 5 min até ao manifesto. Só avisa (email, Telegram,
  webhook) com **todas** as fontes em baixo há mais de 5 min; quedas e recuperações de uma não
- `proxy_token.js` — tokens assinados com validade
- `diag_geral.js`, `diag_probe.js` (medição de UM título), `diag_entrega.js` (localhost vs túnel)
- `deploy/` — auto-deploy e avisos; `public/index.html` — página inicial

Para diagnosticar um leitor que não arranca: `/plays` mostra o que ele pediu, quando,
e em que passo parou. `/health`: `segmentos` (o que a CDN de cada fonte responde) e `uso`
(leitores, procuras e títulos na última hora, só em números).

## Regras de segurança (não regredir)
- Pedidos a endereços vindos de fontes usam sempre `web` (`net.js`), nunca `axios`
  directo: é o que impede uma fonte de chegar à rede de casa. A excepção são os
  alertas do `health.js`, configurados pelo dono.
- As rotas do proxy só aceitam tokens de `proxy_token.js` (24 h; legendas 30 dias).
  `PROXY_SECRET` no `.env`. **O Stremio reutiliza listas guardadas há horas ou dias**:
  um master expirado, ou recusado pela fonte, renova-se (`openMaster` + `renewSource`,
  com o título e a fonte que vão no token). Nunca invalidar endereços já entregues —
  em 24/12/2026 isso deixou o Stremio sem abrir nada. `/health` (`enderecos`) e
  `/plays` (`motivo`) mostram os recusados e os renovados.
- Com `ACCESS_KEY` no `.env`, manifesto e listas só em `/{chave}/…`; sem a chave, lista vazia. As
  rotas de vídeo ficam de fora de propósito (têm tokens, e os endereços guardados têm de abrir).
  `/health` → `acesso`. Os testes a listas em produção passam a precisar da chave: não a pedir no chat.
- `/dseg` e `/sg` validam o caminho **depois** de normalizado.
- Média nunca sai como `text/html` (a VixSrc disfarça os segmentos de `.html`).
- O repositório é público: nada de chaves, domínios ou emails novos nos ficheiros.
- `/health` e `/plays` são públicos: sem títulos, IPs nem texto vindo de terceiros (esse
  fica no log).
- Texto de fontes lê-se tag a tag (`[^<>]*`, `[^{}]*`), nunca com expressões que atravessem
  o ficheiro (`[\s\S]*?`, `[^>]*…[^>]*`): 40 KB feitos à medida prendiam o servidor 29 s.
  `test/seguranca.test.js` mede-o. Manifestos têm tecto (`MAX_MANIFEST`).

## Fontes
Mostram-se **todas** as que resolverem: cada uma traz faixas diferentes. Título:
`S1E1 · 720p · VixSrc · 🔊 EN/IT`; `EN*` = estimado pelo TMDB. Acima de 720p há uma
segunda entrada "720p" da mesma fonte (`STREAM_ALT_HEIGHT`).

### VixSrc
API → página embed → master. O master pede-se **como o leitor do site**: todos os
`params` da página (`token`, `expires`, `asn`, …), `h=1` só com `canPlayFHD = true`,
Referer do embed. Se for recusado, `VIX_FORMS` tenta outras formas e fica com a que
funcionar; sem master, a entrada não aparece. Em Dez/2026 mandar sempre `h=1` deu 403
em todos os títulos durante 41 h, com o health a dizer OK — por isso o health vai até
ao master (`health.vixsrcDiag`). A qualidade máxima é a que ela anunciar (720p ou 1080p).

É uma fonte **italiana**: `lang=en` no pedido, e a reescrita marca o inglês como
default **e** lista-o primeiro (o Stremio Android ignora o `DEFAULT` e escolhe pela
ordem). As legendas ficam PT, EN, resto.

### Vidlink
O id vai codificado por `enc-dec.app`. Só com `x-playback-environment: dash-hevc` a API
dá DASH; sem isso vêm `.mp4` que a CDN recusa a toda a gente (427/428/429). O manifesto
pede-se pelo proxy do Vidlink (`vidlinkDashUrl()`, réplica da `v()` do leitor do site:
`{VIDLINK_PROXY}/sacdn{path}?…&host=…&sc={base64url(cookie)}`), que exige o Referer dele.
A resolução lê-se do manifesto (o nome do ficheiro nem sempre a traz), comparando o
vídeo principal com os `alternates`; o que a CDN recusa não aparece. `/health`
(`vidlink.alturas`) mostra as que tem dado — em Dez/2026, quase sempre 480p.
`vidlink.passos` e `.recentes` dizem onde ficou cada procura (enc-dec, API, manifesto).
O enc-dec deixa pedidos pendurados: até 4, um a cada 1,5 s, 8 s no total (`vidlink.pedidos`: qual
ganhou). O código dura uns 2 min: com 3 ou mais nunca serviu (Dez/2026), por isso não vale a pena
guardá-lo em disco; reutiliza-se só até aos 90 s. A API não se repete logo: um 504 ou uma resposta
sem vídeo repetidos não salvaram nenhum título e só atrasaram o erro (Dez/2026).
É lento: a lista espera `VIDLINK_SOFT_MS` depois da VixSrc. Se não chegar fica de fora até à lista
seguinte (`confirmed`). Já não se criam entradas `⏳` (token sem `u`), que davam 502 quando não havia
vídeo, mas as que o Stremio guardou continuam a abrir.

### VidRock e VidNest
As duas respondem cifrado em AES-256-GCM (`gcm.js`), com uma chave que vem do bundle JS do
site e **roda**. A que está no código é a de Dez/2026; quando mudar, põe-se a nova no `.env`
(`VIDROCK_KEY`, `VIDNEST_SECRET`; `VIDNEST_API` se mudarem de domínio). O `/health`
(`vidrockDiag`, `vidnestDiag`) diz "desencriptação falhou" quando é isso.
- **VidRock**: várias "lanes"; abrem-se todas e fica a de maior resolução. A CDN rotula
  os segmentos TS de `audio/ogg`, `video/webm`, `video/mp4`…: saem sempre `video/MP2T` (`segmentType`).
  O servidor de legendas dela fica pendurado: o vídeo espera por ele 1 s, não mais.
- **VidNest**: servidores `flixhq` → `allmovies` → `yflix`, até um abrir. Só HLS: um MP4 iria
  directo para o leitor, com o IP de quem vê. A CDN dela deixa às vezes uma playlist
  pendurada 10-17 s e responde logo ao pedido seguinte — é para isso que existe o `hedged`.
  Também recusa segmentos com 429: espera-se (`pauses429`, ou o `Retry-After`) e repete-se.
- Têm espera máxima (`VIDROCK_SOFT_MS`, `VIDNEST_SOFT_MS`), senão uma lenta segurava a lista.
  Mas só aparecem **confirmadas** (`confirmed`), nunca como `⏳`: em 25/12/2026 isso encheu a
  lista de entradas sem vídeo, que davam 502.
- `/health` (`vidrock`, `vidnest`): `passos` e `recentes`, como no Vidlink. Se uma falhar, a lista
  guarda-se 20 s em vez de 5 min; se responder que não tem o título (404, sem lanes), 5 min.

### Beamcube
`embed.beamcube.top` é a fachada pública do `fli.cx`: a API (`/api/play?id=tt...`) devolve
o endereço do master HLS em claro, sem Turnstile nem cifra. Aceita o
vídeo em `sources`/`source`/`streams`/`stream` e o campo `file`/`url`/`link`/`src`; se não houver
HLS, o `/health` (`beamcube.recentes`) mostra a forma da resposta (só nomes de campos, sem URLs).
Quando o `fli.cx` não tem vídeo próprio mas conta players `outside`, segue-se cada um: `/api/servers`
→ página de embed → `.m3u8` (directo ou através de um iframe, até 2 saltos). O `referer` do stream é a
origem do embed. Seguem-se também os scripts e endpoints da MESMA origem (ex.: `/api/script`). Se nada disso der e
houver Chromium, entra o resolver por browser (ver abaixo). Nada disto expõe hosts ou URLs no `/health`. Pelo IMDb id directo, sem
conversão TMDB para o vídeo. As legendas vêm separadas (`/api/subs?...`) e já são `.vtt`.
O `/health` (`beamcubeDiag`) usa a própria API deles (`/embed/{tipo}/{tmdb}.json`) para
converter TMDB → IMDb e testar o caminho todo. O `name` nos endereços guardados é
`Beamcube`: nunca muda. A Cloudflare do `fli.cx` recusa (403) a UA Windows+Chrome do
addon, tanto na API como nas legendas: o provider manda uma UA de Linux+Chrome, e as
legendas levam-na no token (`a`) para o `/sub` a usar no fetch (o vídeo está noutra CDN
e não precisa). Tem espera máxima (`BEAMCUBE_SOFT_MS`) e só aparece confirmada; não insiste.

### Repetição em segundo plano
Quando uma fonte com `softMs` (Vidlink, VidNest) falha, `providers/index.js` repete a procura
completa de 30 em 30 s, até 5 min, no máximo 5 títulos por fonte. O vídeo fica pronto 10 min, para o ↻.
`/health`: `insistencias` de cada fonte. Se ela respondeu que não tem o título, não se insiste.
O VidRock fica de fora (`insiste: false`): repetir não recuperou nenhum de 10 títulos (Dez/2026).

### Internet Archive
API pública, só filmes. A licença é declarada por quem carrega e **não é de fiar** (King Kong
1933 "domínio público"): só entram filmes com mais de 95 anos e a colecção curada
`open-film-trust`, com a duração a bater certo com o TMDB. O MP4 vai directo para o leitor,
sem proxy nem token. É `limited`: não conta para o estado do serviço nem para os alertas.

### Resolver por browser (`providers/browser.js`)
Último recurso, só para os players externos do Beamcube: há players que são aplicações
JavaScript (Next.js, por vezes com um módulo Turnstile) e **só montam o endereço do vídeo
quando o código corre** — não há nada para extrair do HTML nem dos scripts. Abre-se a página
num Chromium headless e guarda-se o 1.º manifesto (`.m3u8`/`.mpd`) que ela pedir.

- **Precisa do Chromium no servidor.** Sem ele (ou sem `playwright`) fica inerte e diz porquê
  em `/health` → `beamcube.browser` (`disponivel`, `motivo`). Nunca parte a lista.
- **Segurança:** o browser NÃO passa pelo `web` do `net.js`, por isso cada pedido dele é
  interceptado e **recusado se o host for (ou resolver para) um IP privado** — a mesma regra do
  `net.js` — e só se deixa passar http(s) (e `data:`/`blob:`). `test/browser_rede.test.js`
  confirma que nada chega à rede local. Não regredir isto.
- **Custo:** um browser por servidor, reaproveitado e fechado ao fim de `BROWSER_IDLE_MS` sem uso;
  **uma resolução de cada vez** (fila), com tecto de `BROWSER_TIMEOUT_MS`. `BROWSER_RESOLVER=off` desliga.
- O Turnstile pode na mesma recusar um browser headless: aí fica `browser:nada`.
- Testado com Chromium a sério (`test/browser.test.js`): uma página que só pede o m3u8 por JS.

### Histórico (sem sucesso até agora)
Atrás de Turnstile/Cloudflare, sem forma conhecida de passar sem um browser real: streamimdb.me,
primewire/primesrc, smashystream/anyembed, vidsrc.pm, Videasy (403). Sem leitor (só anúncios):
2embed.cc/.skin, multiembed. Mortas: vaplayer, movie-web, vidsrc.in. O resolver por browser (Chromium)
foi retirado em Dez/2026. Não são proibidas de testar — só não resultaram; o Beamcube, por exemplo, pode
cair numa destas pelos seus players externos, e aí fica `challenge` no `/health`.

## Proxy
- Tudo passa por nós (IP residencial, e as CDNs exigem Referer que o Stremio não manda).
- A reescrita decide pela **tag anterior**, nunca pela extensão: a VixSrc serve
  sub-playlists por query, sem `.m3u8`.
- `#EXT-X-KEY` também é proxiada, e as URIs relativas resolvem-se contra o URL **final**
  (depois de redirecções). Sem isto o player fica a carregar para sempre.
- Segmentos em `/sg/{token da pasta}/{ficheiro}.ts`; chave e casos raros em `/seg`.
  Segmentos de legenda vão por `/sub`, em `text/vtt`.
- **Nunca comprimir vídeo**: o gzip gasta CPU por segmento e estraga o Content-Length.
  Se a CDN comprimir, descomprime-se e tira-se o Content-Length (senão o player espera
  bytes que nunca chegam).
- Não há renovação de tokens da fonte: se expirarem a meio, é preciso reabrir o título.

## Legendas
Vão dentro de cada stream (`Stream.subtitles`), não no recurso global: cada fonte é um
encode diferente e as de uma não sincronizam com a outra. Primeiro as da própria fonte
(VixSrc: manifesto; Vidlink: `stream.captions`, tirando as que dão 404); depois
`subtitles_os.js` junta só as línguas em falta, do addon público do Stremio
(`opensubtitles-v3.strem.io`; sincronia não garantida). O download directo do
OpenSubtitles tem protecção anti-robô desde Dez/2026 e não se contorna: o addon
devolve endereços do `dl.opensubtitles.org`, que responde 401. Por isso cada legenda
externa é testada (`subtitleExists`) antes de entrar na lista e as 401/403/404 caem —
aparecem só as que mesmo abrem (`scraper.addExternalSubtitles`). O resultado guarda-se 10 min.

## Medição de débito por título (`stream_probe.js`)
Uma fonte pode **responder** e mesmo assim engasgar: em Out/2026 a API da
VixSrc dava 200 o tempo todo enquanto a CDN entregava menos do que a variante
pedia. Nenhum "a fonte está viva?" apanha isso — mede-se se os segmentos chegam
mais depressa do que são consumidos.

- **Métrica:** *factor de tempo real* = segundos de vídeo descarregados por
  segundo decorrido, a puxar segmentos em **sequência** como um player.
  `>= 1.5` ok · `1.0–1.5` marginal · `< 1.0` lento (vai parar para carregar).
- **Vários segmentos, não um:** com ficheiros pequenos o tempo é dominado pela
  latência de abrir a ligação, não pela banda. Um único segmento de 240 KB deu
  0.4 Mbps e quase nos fez culpar a CDN quando os outros players tocavam bem.
- **Mede a variante de topo** (a que o player tenta primeiro), com o mesmo UA e
  Referer/Origin do proxy `/seg`.
- **Só mede CDN → servidor.** O troço servidor → túnel → cliente é outro
  (`diag_entrega.js`). "ok" aqui não garante que não engasgue por upload.
- **Latência:** a medição arranca logo que a fonte resolve, em paralelo com TMDB
  e legendas. No fim espera no máximo `STREAM_PROBE_WAIT_MS` (0,7s). Se não
  acabou, o stream sai sem medição e a medição termina em segundo plano **nos
  mesmos objectos que estão na cache** — os pedidos seguintes reordenam já com ela.
  Com uma CDN lenta isto custa até ~2s na 1.ª abertura de cada título.
- **Ordem** (`orderStreams`, devolve array novo, não mexe na cache):
  estado medido (ok > sem medição > marginal > lento > erro) → língua preferida
  (`STREAM_PREFER_LANG`) → factor → ordem original. Só reordena: **nada é
  escondido**; os lentos ficam no fim com "🐌 lenta" no título.
- **Health check:** uma fonte cuja mediana (≥5 amostras, última hora) fique
  abaixo de 1.0 marca o serviço como *degradado* (sem aviso). Tem
  histerese (entra < 1.0, sai ≥ 1.2) para não oscilar. O mesmo se metade ou mais das
  medições falharem (sai abaixo de 30%): uma fonte pode dar manifesto e não dar vídeo. O `/health` expõe as
  fontes e os últimos 20 títulos medidos em `scraper.probe`.

Não confundir com `diag_quality.js` (variantes anunciadas) nem `diag_entrega.js`
(túnel): este é o que corre em produção, por título.

## Auto-deploy (servidor caseiro)
De 5 em 5 minutos o **servidor** vai buscar a `origin/Server`; se há commits
novos, actualiza, reinicia o PM2 e confirma que arrancou. Não há porta aberta
nem endpoint de deploy: é o servidor que puxa, não o GitHub que empurra.

Instalar (uma vez, como root, no servidor):
```
cd /root/stremio-addon-streamimdb && git pull
sudo bash deploy/install-autodeploy.sh
```
Ver / pausar / retomar / remover:
```
sudo bash deploy/install-autodeploy.sh --status
touch /var/lib/stremio-autodeploy/PAUSE      # pausa (ou .no-autodeploy no repo)
rm    /var/lib/stremio-autodeploy/PAUSE      # retoma
sudo bash deploy/install-autodeploy.sh --uninstall
```
Logs: `journalctl -u stremio-autodeploy -n 50` (ou `/var/log/stremio-autodeploy.log` se for cron).

**O que faz, por ordem, e quando recusa/reverte:**
1. `git fetch`; sem rede ou sem commits novos → sai em silêncio.
2. **Recusa e avisa (uma vez por commit)** se: o servidor não está na branch
   certa · tem commits que o remoto não tem (divergiu) · tem alterações locais
   não commitadas (um hotfix à mão — nunca as atropela).
3. `git merge --ff-only` (só em linha recta, nunca decide um merge por ti).
4. `node --check` a todos os `.js`. **Erro de sintaxe → rollback sem reiniciar**:
   o serviço nem chega a cair.
5. `npm install` só se o `package.json`/lock mudou.
6. `pm2 restart --update-env` e espera até 45s que o `/health` responda.
   **Não responde → `git reset --hard` ao commit anterior, reinicia e avisa.**
7. Um commit que falhou **não é tentado outra vez** até chegar outro (senão
   repetia-se de 5 em 5 minutos). Um commit partido bloqueia os seguintes até
   ser corrigido — é o comportamento certo, não um bug.

Avisos (sucesso, rollback, recusa) saem pelos canais do `.env` — email SMTP,
Telegram, webhook — via `deploy/notify.js`.

**Cuidados:**
- **Cada push para a `Server` passa a ser produção em ≤5 min.** O rollback apanha
  serviços que não arrancam, mas não regressões subtis (ex.: engasga só com
  certos títulos). Para testar sem ir para produção, usa outra branch.
- **Quem pode fazer push para a `Server` executa código como root no servidor.**
  Convém ter a branch protegida e 2FA na conta do GitHub.
- O `npm install` corre scripts de instalação das dependências (cadeia de
  fornecimento); só corre quando o `package.json` muda.
- O `/health` responder 200 não significa que as fontes estejam boas (pode estar
  *degradado*). Só se verifica que o processo arrancou.
- Testado num ambiente simulado (remoto local, `pm2`/`npm` falsos): commit
  saudável, `package.json`, serviço doente, sintaxe partida, hotfix local,
  divergência, pausa, `node_modules` sujo, duas execuções em simultâneo, sem
  rede. Em produção desde Out/2026.

## Env Vars
| Variável | Default |
|---|---|
| `TMDB_API_KEY` | — (obrigatória; `/health` diz de onde vem em `chaveTmdb`) |
| `PROXY_SECRET` | aleatório por processo (definir no .env p/ os endereços sobreviverem a reinícios) |
| `ACCESS_KEY` | — (sem ela o addon é público) |
| `ACESSOS_LOG` | `acessos.log` na pasta do addon (`off` desliga) |
| `SERVER_URL` | base pública (Cloudflare Tunnel) |
| `CACHE_TTL_MS` / `TMDB_CACHE_TTL_MS` | `300000` / `3600000` |
| `MAX_QUEUE` | `8` pesquisas em simultâneo |
| `MAX_STREAM_HEIGHT` / `STREAM_ALT_HEIGHT` | `0` (sem tecto) / `720` (2.ª entrada; 0 desliga) |
| `VIXSRC_LANG` / `DASH_AUDIO_LANG` | `en` / `en` |
| `VIDLINK_SOFT_MS` / `VIDLINK_TIMEOUT_MS` | `2000` / `30000` |
| `VIDLINK_PROXY` / `VIDLINK_PLAYBACK_ENV` | ver `providers/vidlink.js` |
| `VIDROCK_KEY` / `VIDNEST_SECRET` / `VIDNEST_API` | as de Dez/2026, no código |
| `VIDROCK_SOFT_MS` / `VIDNEST_SOFT_MS` | `10000` / `6000` |
| `VIDROCK_TIMEOUT_MS` / `VIDNEST_TIMEOUT_MS` | `15000` |
| `BEAMCUBE_SOFT_MS` / `BEAMCUBE_TIMEOUT_MS` | `10000` / `12000` |
| `BROWSER_RESOLVER` / `BROWSER_TIMEOUT_MS` / `BROWSER_IDLE_MS` | ligado se houver Chromium / `20000` / `60000` |
| `CHROMIUM_PATH` | procura `/usr/bin/chromium`, `chromium-browser`, `google-chrome` |
| `PREFETCH` / `NEXT_EPISODE` | ligados; `off` desliga |
| `STREAM_PROBE*`, `STREAM_PREFER_LANG`, `STREAM_SPEED_LABEL` | ver `.env.example` |
| `OPENSUBTITLES` / `_LANGS` / `_MAX` / `_TIMEOUT_MS` | ligado / `por,pob,eng` / `3` / `8000` |
| `SUBTITLES_ADDON` / `SUBS_WAIT_MS` | addon público / `3000` |
| `HEALTH_CHECK_INTERVAL_MS` | `300000` (0 desliga) |
| `ALERT_WEBHOOK`, `TELEGRAM_*`, `SMTP_*`, `ALERT_EMAIL` | — |

## Branches
- **`Server`** — produção do servidor caseiro (a que o Proxmox faz pull).
- **`main`** — Vercel (serverless); código diferente, não fazer merge entre as duas.
- `Experimental`, `backup/working-v1` — histórico.

Pendentes em `TODO.md`.
