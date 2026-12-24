<div align="center">

<h1 id="mex">
  <img src="docs/diagrams/readme/banner.svg" alt="MEX" width="560">
</h1>

**Donnez à votre agent de programmation une mémoire qui évolue avec votre code.**

MEX apprend des revues de code, confronte les consignes enregistrées au contenu du dépôt et aide Claude Code et Codex à suivre les répercussions d’un changement d’un fichier à l’autre.

[![npm](https://img.shields.io/npm/v/mex-agent.svg)](https://www.npmjs.com/package/mex-agent)
[![GitHub stars](https://img.shields.io/github/stars/mex-memory/mex?style=flat)](https://github.com/mex-memory/mex/stargazers)
[![Website](https://img.shields.io/badge/website-mexmemory.com-4f7cff)](https://mexmemory.com)
[![Discord](https://img.shields.io/badge/Discord-Join-5865F2?logo=discord&logoColor=white)](https://discord.gg/FEdNsQ4Qt4)<br>
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/LICENSE)
[![Node.js >=22.17](https://img.shields.io/badge/Node.js-%3E%3D22.17-339933?logo=node.js&logoColor=white)](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/package.json)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178c6)](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/package.json)
[![Claude Code](https://img.shields.io/badge/Claude%20Code-hooks-d97757)](#install)
[![Codex](https://img.shields.io/badge/Codex-hooks-10a37f)](#install)

[English](README.md) · [简体中文](README.zh-CN.md) · [繁體中文](README.zh-TW.md) · [Español](README.es.md) · [Português&nbsp;(Brasil)](README.pt-BR.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · **Français** · [Deutsch](README.de.md) · [Русский](README.ru.md)

[Installation](#install) · [Fonctionnement](#how-it-works) · [Deep&nbsp;Analysis](#deep-analysis) · [Tableau&nbsp;de&nbsp;bord](#dashboard) · [Commandes&nbsp;principales](#key-commands) · [FAQ](#faq)

</div>

<p align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce) and (prefers-color-scheme: dark)" srcset="docs/diagrams/readme/final/click-dark.png">
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/diagrams/readme/final/click-light.png">
    <source media="(prefers-color-scheme: dark)" srcset="docs/diagrams/readme/final/click-dark.gif">
    <img src="docs/diagrams/readme/final/click-light.gif" width="896" alt="Dans Click, Claude écrit un test qui réussit. MEX lui présente une revue antérieure et Claude retire #3362 de la docstring avant de terminer.">
  </picture>
</p>

<p align="center">
  <strong>Les tests ont réussi. MEX a repéré ce que l’équipe de Click avait déjà signalé à plusieurs reprises.</strong><br>
  <sub>Illustration tirée de deux sessions de Claude Code dans Click</sub><br>
  <sub><a href="https://cdn.jsdelivr.net/gh/mex-memory/mex@v0.9.0/docs/diagrams/readme/final/watch-both-runs.mp4">Voir les deux sessions</a> (0:24) · <a href="https://github.com/pallets/click/pull/3333#issuecomment-4229512514">Lire la revue</a> · <a href="docs/testing-0.9/README.md">Notes sur les tests</a></sub>
</p>

Un mainteneur de Click a demandé à cinq reprises de réserver les numéros de tickets au journal des modifications. Dans les deux sessions, Claude a inséré `#3362` dans la docstring d’un test. Sans MEX, la référence est restée en place. Avec MEX, Claude a lu la consigne de la [PR #3333](https://github.com/pallets/click/pull/3333#issuecomment-4229512514), retiré la référence et relancé les tests.

<a name="install"></a>

## Installation

Il vous faut Node.js 22.17 ou une version ultérieure sous macOS, Linux ou Windows, ainsi que Claude Code ou Codex. [Mise à niveau depuis MEX 0.8](#upgrading-from-mex-08)

```sh
npm install -g mex-agent
cd your-repo
mex
```

Exécutez `mex` dans votre dépôt, choisissez le projet dans le tableau de bord local et lancez la configuration. Pour la faire dans le terminal, exécutez `mex --terminal`. Installez MEX globalement, car une installation temporaire avec `npx` ne permet pas d’installer les hooks.

**Vous utilisez Codex ?** Autorisez les hooks une fois avec `/hooks` dans la CLI ou **Review hooks** dans l’application. D’ici là, Codex les ignore.

Lors de la configuration, MEX lit les commandes, les fichiers de règles et la structure du code sans faire appel à un modèle. Deep Analysis est facultatif. Même si vous l’ignorez, certaines vérifications en arrière-plan peuvent consommer une partie du forfait de votre agent.

Essayez d’enregistrer une commande que votre agent oublie souvent. Si votre projet dispose d’un script `test:unit`, exécutez les commandes suivantes.

```sh
mex note "Run npm run test:unit before pushing"
mex check
mex brief --agent claude-code
```

Pour prévisualiser le contexte de départ de Codex, utilisez `mex brief --agent codex`. Les deux agents peuvent utiliser les mêmes notes de projet.

<a name="how-it-works"></a>

## Fonctionnement

1. **Enregistrez une note ou laissez MEX apprendre.** Rédigez une note avec vos propres mots ou laissez Deep Analysis extraire des consignes des revues.
2. **Vérifiez le fondement de la note.** MEX peut associer une note au fichier, au symbole ou au script qu’elle décrit et vérifier s’il existe toujours.
3. **Transmettez les consignes à l’agent.** Les hooks peuvent fournir le contexte utile au démarrage de la session, à la réception d’une demande ou lorsque l’agent utilise un outil.
4. **Repérez les étapes oubliées.** Avant que l’agent ne termine, le contrôle Stop peut lui demander de reprendre son travail s’il a omis un test ou une étape obligatoire de CI, ou s’il manque un fichier tel qu’un changeset.

Nous avons testé dix tâches par client, chacune avec et sans MEX. Avant le premier appel à un outil, Codex a reçu les commandes vérifiées du projet dans **9 sessions sur 10** avec MEX, et Claude Code dans **8 sur 10**. Sans MEX, chacun a démarré avec ces commandes dans **0 session sur 10**. Les deux agents pouvaient néanmoins les retrouver ensuite. Le nombre de tâches réussies au final est resté le même. [Voir les sessions des agents](docs/testing-0.9/README.md#live-sessions)

### Suivre les effets d’un changement d’un fichier à l’autre

Hono contient deux fonctions nommées [`mergePath`](https://github.com/honojs/hono/blob/676c8f80fcafc49e6e74c847a8f0d9c44cc7faee/src/utils/url.ts#L187). Si vous modifiez celle qui traite les URL, demandez où cette définition précise est appelée pour repérer les routes et les requêtes susceptibles d’être touchées.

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

Exécutez `mex graph` pour actualiser la carte du code. MEX prend en charge TypeScript, JavaScript, Python, Rust et C#.

Pour **195 des 200** définitions au nom unique de notre échantillon dans Hono et Zod (**97,5 %**), MEX a trouvé exactement les mêmes sites d’appel que le service de langage TypeScript. [Examiner l’échantillon et les cinq écarts](docs/testing-0.9/README.md#caller-lists)

<a name="keep-advice-current"></a>

## Garder les consignes à jour

Supposons qu’un membre de votre équipe renomme `test:unit` en `test`. La note que vous avez enregistrée mentionne encore l’ancienne commande. MEX consulte `package.json` et peut écarter la note ou orienter l’agent vers le code actuel.

```text
$ mex check
  withheld  [personal] Run npm run test:unit before pushing
      supporting key: package.json has no /scripts/test:unit
```

Cet extrait montre pourquoi MEX a écarté la note. La commande `mex check` s’exécute en local et enregistre les résultats sans faire appel à un modèle.

Nous avons vérifié les consignes sur trois révisions de chacun des cinq projets de l’échantillon (Hono, Fastify, Flask, Click et Novu).

- Dans **99,2 %** des vérifications portant sur des consignes obsolètes, MEX a omis le texte périmé (122/123). Dans 89 cas, il n’a rien transmis. Dans 33 cas, il a renvoyé l’agent vers le code actuel.
- Dans **93,2 %** des vérifications portant sur des consignes valides, MEX a transmis le texte intégral (1 668/1 789).

Certaines entrées ont été vérifiées plusieurs fois. Sur les 33 consignes distinctes testées à la fois comme valides et comme obsolètes, 19 ont été traitées correctement à chaque vérification. [Méthode de vérification sur l’historique](docs/testing-0.9/README.md#project-guidance)

## Deep Analysis

Certaines des décisions les plus utiles de votre équipe se trouvent dans les commentaires des pull requests. Deep Analysis transforme les remarques des revues en règles, les confronte au code de votre copie de travail et associe chaque règle à sa source.

<p align="center"><a href="docs/diagrams/readme/final/deep-analysis-overview.png"><img src="docs/diagrams/readme/final/deep-analysis-overview.png" alt="Comment Deep Analysis tire une règle de l’historique du projet, la vérifie à partir du code et la présente à l’agent en cours de session." width="860"></a></p>

```sh
mex learn --dry-run
mex learn
mex learn --review
```

- **Consultez d’abord l’aperçu.** La simulation compte les sources des 18 derniers mois sans faire appel à un modèle. La commande `mex learn` indique l’agent à utiliser et vous demande votre accord avant de consommer une partie de votre forfait.
- **Examinez les règles.** MEX confronte les règles proposées à leurs sources et au code actuel. Certaines commencent par une période d’essai. Utilisez `mex learn --review` pour conserver ou écarter des règles issues de la dernière analyse.
- **Sources.** Il vous faut un dépôt distant sur GitHub.com ou GitLab.com. Pour accéder aux revues GitHub, connectez-vous avec `gh auth login`. Sur GitLab, MEX utilise l’historique local et la documentation destinée aux contributeurs. Il n’importe pas encore les discussions des merge requests.

Dans l’exemple de Click, le contrôle Stop a fait ressortir la règle après la réussite du test. L’auteur de la revue avait expliqué l’importance de cette convention.

> La documentation et les commentaires doivent se suffire à eux-mêmes.
>
> — davidism, [Revue sur pallets/click #3333](https://github.com/pallets/click/pull/3333#issuecomment-4229512514)

**La même demande revient dans cinq pull requests**<br>
[#3237](https://github.com/pallets/click/pull/3237#discussion_r2869482651) · [#3245](https://github.com/pallets/click/pull/3245#discussion_r3058311821) · [#3239](https://github.com/pallets/click/pull/3239#discussion_r3058361631) · [#3333](https://github.com/pallets/click/pull/3333#issuecomment-4229512514) · [#3902](https://github.com/pallets/click/pull/3902#discussion_r4443766637)<br>
Une opération de nettoyage a suivi dans la PR [#3905](https://github.com/pallets/click/pull/3905).

<p align="center"><a href="docs/diagrams/readme/click-same-fix-5-prs-light.png"><img src="docs/diagrams/readme/click-same-fix-5-prs-light.png" width="760" alt="Cinq revues dans Click demandent de retirer les références aux tickets et aux PR de la documentation et des commentaires. La PR de nettoyage #3905 a suivi."></a></p>

Nous avons choisi deux sessions pour illustrer cette fonctionnalité. Dans notre petit échantillon, le numéro du ticket est resté dans 3 exécutions sur 4 sans MEX et dans 3 sur 8 avec MEX. Une règle pertinente peut arriver tard ou ne jamais parvenir à l’agent pendant la session. [À propos de l’enregistrement](docs/testing-0.9/README.md#the-click-recording)

<a name="dashboard"></a>

## Tableau de bord

Exécutez `mex` pour ouvrir le tableau de bord sur votre ordinateur. Dans **Activity**, sélectionnez une session pour voir quel contexte l’agent a reçu et à quel moment.

Dans l’illustration de la session Click ci-dessous, la mention **Gave 1 rule** indique que MEX a transmis une règle. Le texte surligné en donne le contenu. Le lien placé en dessous mène à la revue de la PR #3333.

<p align="center"><a href="docs/diagrams/readme/dashboard-activity-click.png"><img src="docs/diagrams/readme/dashboard-activity-click.png" alt="Détail de la vue Activity pour une session de Claude Code dans Click, avec la règle transmise par MEX et la revue d’origine." width="760"></a></p>

<p align="center"><sub><a href="docs/diagrams/readme/dashboard-activity-click.png">Voir en taille réelle</a></sub></p>

- **Home** résume les sept derniers jours et signale les éléments qui méritent votre attention.
- Dans **Knowledge**, vous pouvez examiner une règle, consulter sa source, lancer **Check now**, modifier la règle ou la signaler comme incorrecte.
- **Settings** permet de gérer les connexions des agents, les tâches en arrière-plan, la confidentialité et les options de désinstallation.

<a name="key-commands"></a>

## Commandes principales

| Commande | Fonction |
| --- | --- |
| `mex` | Ouvre le tableau de bord ou lance la configuration. |
| `mex note "<text>"` | Enregistre une note personnelle pour ce projet. |
| `mex recall "<query>"` | Recherche les consignes enregistrées. |
| `mex check` | Vérifie de nouveau les notes à partir du code. |
| `mex graph` | Crée ou actualise la carte du code. |
| `mex learn` | Lance Deep Analysis après votre accord. |
| `mex jobs` | Affiche les tâches en cours. |
| `mex off --for 2h` | Suspend MEX dans ce dépôt pendant deux heures. |
| `mex uninstall` | Supprime les intégrations et conserve vos notes. |

Exécutez `mex --help` pour afficher toutes les commandes.

<a name="privacy-cost-and-footprint"></a>

## Confidentialité, coût et ressources

- **Stockage local.** Vos notes personnelles restent sur cet ordinateur. Quand MEX fournit du contexte, votre agent le reçoit. MEX ne nécessite ni compte, ni clé d’API, ni serveur MCP.
- **Utilisation du forfait de l’agent.** Avec votre accord, Deep Analysis utilise votre forfait Claude Code ou Codex. L’analyse peut être actualisée tous les 7 à 14 jours en période d’inactivité. Pour une analyse ponctuelle, exécutez `mex learn --no-weekly`.
- **Vérifications en arrière-plan.** Certaines vérifications automatiques utilisent votre forfait. Par défaut, MEX se base sur 3 % de votre consommation récente pondérée pour estimer un budget hebdomadaire. Certaines vérifications bénéficient d’un quota minimal. Ce budget ne plafonne pas votre facture. Vous pouvez suspendre les tâches automatiques tout en continuant à lancer des commandes manuellement.
- **Télémétrie.** Les compteurs d’utilisation sont activés par défaut. Les rapports utilisent un identifiant d’installation aléatoire. Ils ne contiennent ni code, ni chemins de fichiers, ni prompts, ni noms de dépôts. Vous pouvez consulter les rapports ou désactiver la télémétrie à tout moment.

Utilisez la commande correspondante pour suspendre les tâches automatiques, consulter les données de télémétrie ou désactiver leur envoi.

```sh
mex config set background.enabled off
mex telemetry inspect
mex telemetry off
```

## FAQ

**Puis-je conserver mes fichiers `CLAUDE.md` et `AGENTS.md` actuels ?**

Oui. MEX les lit et les laisse intacts. Il peut ajouter ses propres fichiers de règles, ignorés par Git. Les notes peuvent aussi comporter des vérifications qui détectent les changements du code.

**Comment partager des connaissances avec mon équipe ?**

MEX lit les fichiers de règles suivis par Git et les notes existantes dans `.mex/learned/`. Exécutez `mex handoff` pour rédiger une note de passation dans `.mex/handoffs/`. Relisez-la et faites un commit pour la partager. Les notes personnelles restent locales. MEX 0.9 ne propose pas de commande `mex share`.

**Comment désactiver MEX ?**

Exécutez `mex off` dans ce dépôt. Pour retirer les intégrations, examinez d’abord les changements avec `mex uninstall --dry-run`. Exécutez ensuite `mex uninstall` puis `npm uninstall -g mex-agent`.

<a name="upgrading-from-mex-08"></a>

## Mise à niveau depuis MEX 0.8

Enregistrez vos modifications sans rapport avec la migration, mettez à jour la CLI avec `npm install -g mex-agent` et exécutez `mex` dans votre dépôt actuel. Consultez l’aperçu de la migration avant de l’appliquer.

```sh
mex upgrade
mex upgrade --diff
```

Examinez les éléments ignorés et vos notes personnelles, puis exécutez `mex upgrade --apply --expect <revision>` en indiquant la révision qui figure dans l’aperçu. Les décisions admissibles de l’historique deviennent des notes personnelles. Les journaux d’événements d’origine restent intacts.

Les modifications des fichiers suivis par Git sont enregistrées sur une branche locale pour relecture. Par défaut, rien n’est envoyé au dépôt distant. Toute l’équipe doit passer à la version 0.9 avant la fusion. Le Hub de la version 0.8, les commandes du wiki, le serveur MCP, Inbox et Relay ont été retirés. [Guide de migration](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/COMPATIBILITY.md)

<a name="more"></a>

## Pour aller plus loin

[Notes de version](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/RELEASE_NOTES.md) · [Journal des modifications](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/CHANGELOG.md) · [Télémétrie](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/TELEMETRY.md) · [Sécurité](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/SECURITY.md) · [Notes sur les tests](docs/testing-0.9/README.md) · [Discord](https://discord.gg/FEdNsQ4Qt4) · [mexmemory.com](https://mexmemory.com) · [Licence MIT](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/LICENSE)
