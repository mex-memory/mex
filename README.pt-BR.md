<div align="center">

<h1 id="mex">
  <img src="docs/diagrams/readme/banner.svg" alt="MEX" width="560">
</h1>

**Dê ao seu agente de programação uma memória que acompanha a evolução do código.**

O MEX aprende com as revisões de código, compara as orientações salvas com o código do repositório e ajuda o Claude Code e o Codex a rastrear o impacto de mudanças em outros arquivos.

[![npm](https://img.shields.io/npm/v/mex-agent.svg)](https://www.npmjs.com/package/mex-agent)
[![GitHub stars](https://img.shields.io/github/stars/mex-memory/mex?style=flat)](https://github.com/mex-memory/mex/stargazers)
[![Website](https://img.shields.io/badge/website-mexmemory.com-4f7cff)](https://mexmemory.com)
[![Discord](https://img.shields.io/badge/Discord-Join-5865F2?logo=discord&logoColor=white)](https://discord.gg/FEdNsQ4Qt4)<br>
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/LICENSE)
[![Node.js >=22.17](https://img.shields.io/badge/Node.js-%3E%3D22.17-339933?logo=node.js&logoColor=white)](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/package.json)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178c6)](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/package.json)
[![Claude Code](https://img.shields.io/badge/Claude%20Code-hooks-d97757)](#install)
[![Codex](https://img.shields.io/badge/Codex-hooks-10a37f)](#install)

[English](README.md) · [简体中文](README.zh-CN.md) · [繁體中文](README.zh-TW.md) · [Español](README.es.md) · **Português (Brasil)** · [日本語](README.ja.md) · [한국어](README.ko.md) · [Français](README.fr.md) · [Deutsch](README.de.md) · [Русский](README.ru.md)

[Instalação](#install) · [Como&nbsp;funciona](#how-it-works) · [Deep&nbsp;Analysis](#deep-analysis) · [Painel](#dashboard) · [Principais&nbsp;comandos](#key-commands) · [Perguntas&nbsp;frequentes](#faq)

</div>

<p align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce) and (prefers-color-scheme: dark)" srcset="docs/diagrams/readme/final/click-dark.png">
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/diagrams/readme/final/click-light.png">
    <source media="(prefers-color-scheme: dark)" srcset="docs/diagrams/readme/final/click-dark.gif">
    <img src="docs/diagrams/readme/final/click-light.gif" width="896" alt="No Click, o Claude escreve um teste que passa. O MEX mostra uma revisão anterior e o Claude remove #3362 da docstring antes de terminar.">
  </picture>
</p>

<p align="center">
  <strong>Os testes passaram. O MEX identificou o que os revisores do Click já tinham apontado várias vezes.</strong><br>
  <sub>Ilustração baseada em duas sessões do Claude Code no Click</sub><br>
  <sub><a href="https://cdn.jsdelivr.net/gh/mex-memory/mex@v0.9.0/docs/diagrams/readme/final/watch-both-runs.mp4">Assistir às duas sessões</a> (0:24) · <a href="https://github.com/pallets/click/pull/3333#issuecomment-4229512514">Ler a revisão</a> · <a href="docs/testing-0.9/README.md">Notas sobre os testes</a></sub>
</p>

Um mantenedor do Click pediu cinco vezes que os colaboradores mencionassem os números das issues apenas no histórico de alterações. Nas duas sessões, o Claude incluiu `#3362` na docstring de um teste. Sem o MEX, a referência ficou lá. Com o MEX, o Claude viu a orientação do [PR #3333](https://github.com/pallets/click/pull/3333#issuecomment-4229512514), removeu a referência e executou os testes de novo.

<a name="install"></a>

## Instalação

Você precisa do Node.js 22.17 ou mais recente no macOS, Linux ou Windows e do Claude Code ou Codex. [Como atualizar a partir do MEX 0.8](#upgrading-from-mex-08)

```sh
npm install -g mex-agent
cd your-repo
mex
```

Execute `mex` no repositório, escolha o projeto no painel local e inicie a configuração. Se preferir usar o terminal, execute `mex --terminal`. Instale o MEX globalmente porque uma instalação temporária via `npx` não permite instalar os hooks.

**Usa o Codex?** Aprove os hooks uma única vez com `/hooks` na CLI ou **Review hooks** no aplicativo. Até lá, o Codex ignora os hooks.

Na configuração, o MEX lê os comandos, os arquivos de regras e a estrutura do código sem chamar nenhum modelo. O Deep Analysis é opcional. Algumas verificações em segundo plano podem consumir a franquia do plano do agente mesmo que você pule a análise.

Experimente salvar um comando que seu agente costuma esquecer. Se o projeto tiver um script `test:unit`, execute os comandos a seguir.

```sh
mex note "Run npm run test:unit before pushing"
mex check
mex brief --agent claude-code
```

Para ver o que o Codex receberá ao iniciar a sessão, use `mex brief --agent codex`. Os dois agentes podem usar as mesmas notas do projeto.

<a name="how-it-works"></a>

## Como funciona

1. **Salve uma nota ou deixe o MEX aprender.** Escreva uma nota com suas palavras ou deixe o Deep Analysis extrair orientações das revisões.
2. **Confira a base da orientação.** O MEX pode vincular uma nota ao arquivo, símbolo ou script que ela descreve e verificar se ele ainda existe.
3. **Leve as orientações para a sessão.** Os hooks podem fornecer contexto relevante no início da sessão, quando você envia uma instrução ou quando o agente usa uma ferramenta.
4. **Detecte etapas esquecidas.** Antes de o agente encerrar a sessão, a verificação de Stop pode pedir que ele revise o trabalho se pulou um teste ou uma etapa obrigatória de CI ou se faltou um arquivo, como um changeset.

Testamos dez tarefas por cliente, cada uma com e sem o MEX. Antes da primeira chamada a uma ferramenta, o Codex recebeu os comandos verificados do projeto em **9 de 10** sessões com o MEX e o Claude Code em **8 de 10**. Sem o MEX, cada agente começou com esses comandos em **0 de 10** sessões. Ambos ainda podiam encontrá-los depois. O total de tarefas concluídas com sucesso foi o mesmo com e sem o MEX. [Ver as sessões com os agentes](docs/testing-0.9/README.md#live-sessions)

### Rastreie o impacto de uma mudança em outros arquivos

O Hono tem duas funções chamadas [`mergePath`](https://github.com/honojs/hono/blob/676c8f80fcafc49e6e74c847a8f0d9c44cc7faee/src/utils/url.ts#L187). Se você alterar a função auxiliar de URL, consulte os pontos de chamada dessa definição específica para identificar as rotas e requisições que podem ser afetadas.

```text
$ mex graph callers src/utils/url.ts:mergePath
Callers (25):
  src/hono-base.ts:271  in basePath
  src/hono-base.ts:401  in mount
  src/hono-base.ts:406  in #addRoute
  src/hono-base.ts:409  in #addRoute
  src/hono-base.ts:530  in request
  …
```

Execute `mex graph` para atualizar o mapa do código. O MEX oferece suporte a TypeScript, JavaScript, Python, Rust e C#.

Em **195 das 200** definições com nomes únicos da amostra do Hono e do Zod (**97,5%**), o MEX retornou exatamente os mesmos pontos de chamada que o serviço de linguagem do TypeScript. [Ver a amostra e os cinco casos de divergência](docs/testing-0.9/README.md#caller-lists)

<a name="keep-advice-current"></a>

## Orientações atualizadas

Imagine que alguém da equipe renomeie `test:unit` para `test`. Sua nota ainda indica o comando antigo. O MEX confere o `package.json` e pode omitir a nota ou direcionar o agente para o código atual.

```text
$ mex check
  withheld  [personal] Run npm run test:unit before pushing
      supporting key: package.json has no /scripts/test:unit
```

Esta saída abreviada mostra por que o MEX omitiu a nota. O comando `mex check` é executado localmente e salva os resultados sem chamar nenhum modelo.

Repetimos as verificações das orientações em três revisões de cada projeto da amostra (Hono, Fastify, Flask, Click e Novu).

- Em **99,2%** das verificações de orientações obsoletas, o MEX omitiu o texto desatualizado (122/123). Em 89 casos, não enviou nada. Em 33, indicou o código atual.
- Em **93,2%** das verificações de orientações válidas, o MEX retornou o texto completo (1.668/1.789).

Algumas entradas foram verificadas mais de uma vez. Das 33 orientações distintas testadas tanto no estado válido quanto no obsoleto, 19 receberam o tratamento correto em todas as verificações. [Como reproduzimos o histórico](docs/testing-0.9/README.md#project-guidance)

## Deep Analysis

Algumas das decisões mais úteis da equipe ficam nos comentários de pull requests. O Deep Analysis transforma o feedback das revisões em regras, confere cada uma na cópia local do código e inclui um link para a fonte.

<p align="center"><a href="docs/diagrams/readme/final/deep-analysis-overview.png"><img src="docs/diagrams/readme/final/deep-analysis-overview.png" alt="Como o Deep Analysis usa o histórico do projeto para extrair uma regra, conferi-la no código e levá-la a uma sessão do agente." width="860"></a></p>

```sh
mex learn --dry-run
mex learn
mex learn --review
```

- **Confira antes de começar.** A simulação conta as fontes dos últimos 18 meses sem chamar nenhum modelo. O comando `mex learn` mostra qual agente será usado e pede sua aprovação antes de consumir a franquia do plano.
- **Revise as regras.** O MEX compara as regras propostas com as evidências e o código atual. Algumas começam em fase de teste. Use `mex learn --review` para manter ou descartar regras da última análise.
- **Fontes.** Você precisa de um repositório remoto no GitHub.com ou no GitLab.com. Para acessar as revisões do GitHub, faça login com `gh auth login`. No GitLab, o MEX usa o histórico local e a documentação para colaboradores. Ele ainda não importa discussões de merge requests.

No exemplo do Click, a verificação de Stop apresentou a regra depois que o teste passou. O revisor já tinha explicado por que essa convenção é importante.

> A documentação e os comentários precisam fazer sentido por si sós.
>
> — davidism, [Revisão em pallets/click #3333](https://github.com/pallets/click/pull/3333#issuecomment-4229512514)

**O mesmo pedido apareceu em cinco pull requests**<br>
[#3237](https://github.com/pallets/click/pull/3237#discussion_r2869482651) · [#3245](https://github.com/pallets/click/pull/3245#discussion_r3058311821) · [#3239](https://github.com/pallets/click/pull/3239#discussion_r3058361631) · [#3333](https://github.com/pallets/click/pull/3333#issuecomment-4229512514) · [#3902](https://github.com/pallets/click/pull/3902#discussion_r4443766637)<br>
Depois, houve uma correção separada no PR [#3905](https://github.com/pallets/click/pull/3905).

<p align="center"><a href="docs/diagrams/readme/click-same-fix-5-prs-light.png"><img src="docs/diagrams/readme/click-same-fix-5-prs-light.png" width="760" alt="Cinco revisões do Click pedindo que os colaboradores não incluíssem referências a issues ou PRs na documentação e nos comentários, seguidas pelo PR de limpeza #3905."></a></p>

Escolhemos duas sessões para ilustrar o recurso. Na nossa pequena amostra, o número da issue permaneceu em 3 de 4 execuções sem o MEX e em 3 de 8 com ele. Uma regra relevante pode chegar tarde ou nem chegar à sessão. [Sobre a gravação](docs/testing-0.9/README.md#the-click-recording)

<a name="dashboard"></a>

## Painel

Execute `mex` para abrir o painel no seu computador. Em **Activity**, selecione uma sessão para ver que contexto o agente recebeu e em que momento.

Na ilustração da sessão do Click abaixo, **Gave 1 rule** indica que o MEX forneceu uma regra. O texto em destaque é a regra. Logo abaixo, há um link para a revisão original do PR #3333.

<p align="center"><a href="docs/diagrams/readme/dashboard-activity-click.png"><img src="docs/diagrams/readme/dashboard-activity-click.png" alt="Detalhe de Activity em uma sessão do Claude Code no Click, com a regra fornecida pelo MEX e a revisão de origem." width="760"></a></p>

<p align="center"><sub><a href="docs/diagrams/readme/dashboard-activity-click.png">Ver em tamanho original</a></sub></p>

- **Home** resume os últimos sete dias e destaca os itens que precisam da sua atenção.
- Em **Knowledge**, você pode examinar uma regra, abrir a fonte, executar **Check now**, editar a regra ou marcá-la como incorreta.
- Em **Settings**, você gerencia as conexões dos agentes, as tarefas em segundo plano, a privacidade e as opções de desinstalação.

<a name="key-commands"></a>

## Principais comandos

| Comando | O que faz |
| --- | --- |
| `mex` | Abre o painel ou inicia a configuração. |
| `mex note "<text>"` | Salva uma nota pessoal para este projeto. |
| `mex recall "<query>"` | Busca orientações salvas. |
| `mex check` | Verifica as notas novamente com base no código. |
| `mex graph` | Cria ou atualiza o mapa do código. |
| `mex learn` | Inicia o Deep Analysis após sua aprovação. |
| `mex jobs` | Mostra as tarefas em andamento. |
| `mex off --for 2h` | Pausa o MEX neste repositório por duas horas. |
| `mex uninstall` | Remove as integrações e mantém suas notas. |

Execute `mex --help` para ver todos os comandos.

<a name="privacy-cost-and-footprint"></a>

## Privacidade, custo e uso de recursos

- **Armazenamento local.** As notas pessoais ficam neste computador. Quando o MEX fornece contexto, o agente o recebe. O MEX não exige conta, chave de API nem servidor MCP.
- **Uso do agente.** Com sua aprovação, o Deep Analysis usa seu plano do Claude Code ou do Codex. A análise pode ser atualizada a cada 7–14 dias em períodos de inatividade. Para uma análise única, execute `mex learn --no-weekly`.
- **Verificações em segundo plano.** Algumas verificações automáticas usam seu plano. Por padrão, o MEX usa 3% do consumo ponderado recente para estimar um orçamento semanal. Algumas verificações têm uma cota mínima. Esse orçamento não limita o valor da fatura. Você pode pausar o trabalho automático e continuar executando comandos manualmente.
- **Telemetria.** As contagens de uso vêm ativadas por padrão. Os relatórios usam um identificador aleatório de instalação e não incluem código, caminhos de arquivos, prompts nem nomes de repositórios. Você pode consultar os relatórios ou desativar a telemetria a qualquer momento.

Use o comando correspondente para pausar o trabalho automático, consultar a telemetria ou desativá-la.

```sh
mex config set background.enabled off
mex telemetry inspect
mex telemetry off
```

<a name="faq"></a>

## Perguntas frequentes

**Posso manter meus arquivos `CLAUDE.md` e `AGENTS.md`?**

Sim. O MEX lê esses arquivos e os mantém intactos. Ele pode adicionar seus próprios arquivos de regras, ignorados pelo Git. As notas também podem incluir verificações que detectam mudanças no código.

**Como compartilho conhecimento com a equipe?**

O MEX lê arquivos de regras versionados e notas existentes em `.mex/learned/`. Execute `mex handoff` para registrar um resumo em `.mex/handoffs/`. Revise o arquivo e faça um commit para compartilhá-lo. As notas pessoais ficam no seu computador. O MEX 0.9 não inclui o comando `mex share`.

**Como desativo o MEX?**

Execute `mex off` neste repositório. Para remover as integrações, confira as mudanças com `mex uninstall --dry-run`, execute `mex uninstall` e depois `npm uninstall -g mex-agent`.

<a name="upgrading-from-mex-08"></a>

## Como atualizar a partir do MEX 0.8

Salve as alterações que não fazem parte da migração, atualize a CLI com `npm install -g mex-agent` e execute `mex` no repositório atual. Confira a prévia da migração antes de aplicá-la.

```sh
mex upgrade
mex upgrade --diff
```

Revise os itens ignorados e as notas pessoais. Em seguida, execute `mex upgrade --apply --expect <revision>` com a revisão exibida na prévia. As decisões do histórico que atendem aos critérios viram notas pessoais. Os registros de eventos originais permanecem intactos.

As alterações em arquivos versionados ficam em uma branch local para revisão. Por padrão, nada é enviado ao repositório remoto. Toda a equipe precisa atualizar para a versão 0.9 antes do merge. O Hub da versão 0.8, os comandos da wiki, o servidor MCP, o Inbox e o Relay foram descontinuados. [Guia de migração](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/COMPATIBILITY.md)

<a name="more"></a>

## Saiba mais

[Notas da versão](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/RELEASE_NOTES.md) · [Histórico de alterações](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/CHANGELOG.md) · [Telemetria](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/TELEMETRY.md) · [Segurança](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/SECURITY.md) · [Notas sobre os testes](docs/testing-0.9/README.md) · [Discord](https://discord.gg/FEdNsQ4Qt4) · [mexmemory.com](https://mexmemory.com) · [Licença MIT](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/LICENSE)
