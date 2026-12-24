<div align="center">

<h1 id="mex">
  <img src="docs/diagrams/readme/banner.svg" alt="MEX" width="560">
</h1>

**Gib deinem Coding-Agenten ein Gedächtnis, das mit deinem Code Schritt hält.**

MEX lernt aus Code-Reviews, prüft gespeicherte Hinweise anhand deines Repositorys und hilft Claude Code und Codex, Änderungen über Dateigrenzen hinweg nachzuvollziehen.

[![npm](https://img.shields.io/npm/v/mex-agent.svg)](https://www.npmjs.com/package/mex-agent)
[![GitHub stars](https://img.shields.io/github/stars/mex-memory/mex?style=flat)](https://github.com/mex-memory/mex/stargazers)
[![Website](https://img.shields.io/badge/website-mexmemory.com-4f7cff)](https://mexmemory.com)
[![Discord](https://img.shields.io/badge/Discord-Join-5865F2?logo=discord&logoColor=white)](https://discord.gg/FEdNsQ4Qt4)<br>
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/LICENSE)
[![Node.js >=22.17](https://img.shields.io/badge/Node.js-%3E%3D22.17-339933?logo=node.js&logoColor=white)](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/package.json)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178c6)](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/package.json)
[![Claude Code](https://img.shields.io/badge/Claude%20Code-hooks-d97757)](#install)
[![Codex](https://img.shields.io/badge/Codex-hooks-10a37f)](#install)

[English](README.md) · [简体中文](README.zh-CN.md) · [繁體中文](README.zh-TW.md) · [Español](README.es.md) · [Português&nbsp;(Brasil)](README.pt-BR.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [Français](README.fr.md) · **Deutsch** · [Русский](README.ru.md)

[Installation](#install) · [So&nbsp;funktioniert&nbsp;MEX](#how-it-works) · [Deep&nbsp;Analysis](#deep-analysis) · [Dashboard](#dashboard) · [Wichtige&nbsp;Befehle](#key-commands) · [Häufige&nbsp;Fragen](#faq)

</div>

<p align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce) and (prefers-color-scheme: dark)" srcset="docs/diagrams/readme/final/click-dark.png">
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/diagrams/readme/final/click-light.png">
    <source media="(prefers-color-scheme: dark)" srcset="docs/diagrams/readme/final/click-dark.gif">
    <img src="docs/diagrams/readme/final/click-light.gif" width="896" alt="Claude schreibt für Click einen Test, der besteht. MEX zeigt einen früheren Review-Kommentar an. Vor Abschluss der Aufgabe entfernt Claude #3362 aus dem Docstring.">
  </picture>
</p>

<p align="center">
  <strong>Die Tests waren grün. MEX erkannte, was bei Click schon mehrfach im Review beanstandet wurde.</strong><br>
  <sub>Darstellung anhand von zwei Claude-Code-Sitzungen im Click-Projekt</sub><br>
  <sub><a href="https://cdn.jsdelivr.net/gh/mex-memory/mex@v0.9.0/docs/diagrams/readme/final/watch-both-runs.mp4">Beide Durchläufe ansehen</a> (0:24) · <a href="https://github.com/pallets/click/pull/3333#issuecomment-4229512514">Review lesen</a> · <a href="docs/testing-0.9/README.md">Hinweise zu den Tests</a></sub>
</p>

Ein Click-Maintainer hatte fünfmal darum gebeten, Issue-Nummern nur im Changelog zu erwähnen. In beiden Sitzungen schrieb Claude `#3362` in den Docstring eines Tests. Ohne MEX blieb die Nummer stehen. Mit MEX sah Claude den Hinweis aus [PR #3333](https://github.com/pallets/click/pull/3333#issuecomment-4229512514), entfernte den Verweis und führte die Tests erneut aus.

<a name="install"></a>

## Installation

Du brauchst Node.js ab Version 22.17 unter macOS, Linux oder Windows sowie Claude Code oder Codex. [Upgrade von MEX 0.8](#upgrading-from-mex-08)

```sh
npm install -g mex-agent
cd your-repo
mex
```

Führe `mex` in deinem Repository aus, wähle das Projekt im lokalen Dashboard und starte die Einrichtung. Im Terminal geht das mit `mex --terminal`. Installiere MEX global, da eine temporäre `npx`-Installation keine Hooks einrichten kann.

**Du nutzt Codex?** Gib die Hooks einmalig mit `/hooks` in der CLI oder über **Review hooks** in der App frei. Bis dahin überspringt Codex sie.

Bei der Einrichtung erfasst MEX deine Befehle, Regeldateien und die Struktur des Codes ohne Modellaufruf. Deep Analysis ist optional. Auch wenn du darauf verzichtest, können manche Hintergrundprüfungen das Kontingent deines Agenten nutzen.

Speichere einen Befehl, den dein Agent häufig vergisst. Für ein Projekt mit einem `test:unit`-Skript geht das so.

```sh
mex note "Run npm run test:unit before pushing"
mex check
mex brief --agent claude-code
```

Mit `mex brief --agent codex` siehst du stattdessen die Vorschau für eine Codex-Sitzung. Beide Agenten können dieselben Projektnotizen verwenden.

<a name="how-it-works"></a>

## So funktioniert MEX

1. **Speichern oder lernen.** Schreibe eine Notiz in eigenen Worten oder lass Deep Analysis aus Reviews Hinweise ableiten.
2. **Grundlage prüfen.** MEX kann eine Notiz mit der darin genannten Datei, dem Symbol oder dem Skript verknüpfen und prüfen, ob das jeweilige Ziel noch existiert.
3. **Hinweise einblenden.** Hooks können passende Hinweise beim Sitzungsstart, bei einer Eingabe oder beim Aufruf eines Werkzeugs liefern.
4. **Versäumte Schritte erkennen.** Vor Abschluss der Aufgabe kann eine Stop-Prüfung den Agenten auffordern, einen Test oder einen vorgeschriebenen CI-Schritt nachzuholen oder eine fehlende Datei wie ein Changeset anzulegen.

Wir verglichen pro Client zehn Aufgaben jeweils mit und ohne MEX. Mit MEX erhielt Codex in **9 von 10** Sitzungen geprüfte Projektbefehle vor dem ersten Werkzeugaufruf, Claude Code in **8 von 10**. Ohne MEX starteten beide in jeweils **0 von 10** Sitzungen mit diesen Befehlen. Sie konnten die Befehle später selbst finden. Die Zahl der am Ende bestandenen Aufgaben blieb gleich. [Zu den Tests mit laufenden Agenten](docs/testing-0.9/README.md#live-sessions)

### Änderungen über Dateigrenzen hinweg verfolgen

In Hono gibt es zwei Funktionen namens [`mergePath`](https://github.com/honojs/hono/blob/676c8f80fcafc49e6e74c847a8f0d9c44cc7faee/src/utils/url.ts#L187). Wenn du die URL-Hilfsfunktion änderst, frage gezielt nach den Aufrufstellen dieser Definition. So siehst du, welche Routen und Anfragen betroffen sein könnten.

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

Aktualisiere den Codegraphen mit `mex graph`. MEX unterstützt TypeScript, JavaScript, Python, Rust und C#.

Bei **195 von 200** stichprobenartig ausgewählten Definitionen mit eindeutigen Namen in Hono und Zod (**97,5 %**) fand MEX exakt dieselben Aufrufstellen wie der TypeScript-Sprachdienst. [Stichprobe und fünf Abweichungen ansehen](docs/testing-0.9/README.md#caller-lists)

<a name="keep-advice-current"></a>

## Hinweise aktuell halten

Angenommen, jemand im Team benennt `test:unit` in `test` um. Deine gespeicherte Notiz nennt noch den alten Befehl. MEX prüft `package.json` und kann die Notiz zurückhalten oder den Agenten auf den aktuellen Code verweisen.

```text
$ mex check
  withheld  [personal] Run npm run test:unit before pushing
      supporting key: package.json has no /scripts/test:unit
```

Die gekürzte Ausgabe zeigt, warum MEX die Notiz zurückgehalten hat. `mex check` läuft lokal und speichert die Ergebnisse ohne Modellaufruf.

Wir prüften die Projekthinweise für Hono, Fastify, Flask, Click und Novu jeweils an drei Versionen aus der Git-Historie.

- In **99,2 %** der Prüfungen veralteter Hinweise gab MEX den überholten Text nicht aus (122/123). In 89 Fällen lieferte MEX keinen Hinweis, in 33 verwies es auf den aktuellen Code.
- Bei **93,2 %** der Prüfungen gültiger Hinweise lieferte MEX den vollständigen Text (1.668/1.789).

Einzelne Einträge wurden mehrfach geprüft. Von 33 verschiedenen Aussagen, die wir sowohl im gültigen als auch im veralteten Zustand testeten, behandelte MEX 19 an jedem Prüfpunkt korrekt. [So haben wir die historischen Versionen getestet](docs/testing-0.9/README.md#project-guidance)

## Deep Analysis

Manche der wichtigsten Entscheidungen deines Teams stehen in Kommentaren zu Pull Requests. Deep Analysis leitet aus dem Feedback Regeln ab, prüft sie anhand des lokal ausgecheckten Codes und verlinkt jede Regel mit ihrer Quelle.

<p align="center"><a href="docs/diagrams/readme/final/deep-analysis-overview.png"><img src="docs/diagrams/readme/final/deep-analysis-overview.png" alt="So leitet Deep Analysis aus der Projekthistorie eine Regel ab, prüft sie am Code und stellt sie in einer Agentensitzung bereit." width="860"></a></p>

```sh
mex learn --dry-run
mex learn
mex learn --review
```

- **Erst die Vorschau.** Der Probelauf zählt die Quellen der letzten 18 Monate ohne Modellaufruf. `mex learn` zeigt dir, welcher Agent zum Einsatz kommt, und bittet um Freigabe, bevor das Kontingent deines Tarifs genutzt wird.
- **Regeln prüfen.** MEX gleicht vorgeschlagene Regeln mit ihren Quellen und dem aktuellen Code ab. Einige gelten zunächst auf Probe. Mit `mex learn --review` kannst du Regeln aus dem letzten Durchlauf behalten oder verwerfen.
- **Quellen.** Du brauchst ein Remote auf GitHub.com oder GitLab.com. Für GitHub-Reviews meldest du dich mit `gh auth login` an. Bei GitLab nutzt MEX die lokale Git-Historie und die Dokumentation für Mitwirkende. Diskussionen zu Merge Requests werden noch nicht importiert.

Im Click-Beispiel brachte die Stop-Prüfung die Regel ins Spiel, nachdem der Test bestanden war. Im Review wurde die Konvention so begründet.

> Dokumentation und Kommentare müssen für sich allein verständlich sein.
>
> — davidism, [Review in pallets/click #3333](https://github.com/pallets/click/pull/3333#issuecomment-4229512514)

**Dieselbe Bitte tauchte in fünf Pull Requests auf**<br>
[#3237](https://github.com/pallets/click/pull/3237#discussion_r2869482651) · [#3245](https://github.com/pallets/click/pull/3245#discussion_r3058311821) · [#3239](https://github.com/pallets/click/pull/3239#discussion_r3058361631) · [#3333](https://github.com/pallets/click/pull/3333#issuecomment-4229512514) · [#3902](https://github.com/pallets/click/pull/3902#discussion_r4443766637)<br>
Eine separate Bereinigung folgte in [#3905](https://github.com/pallets/click/pull/3905).

<p align="center"><a href="docs/diagrams/readme/click-same-fix-5-prs-light.png"><img src="docs/diagrams/readme/click-same-fix-5-prs-light.png" width="760" alt="Fünf Click-Reviews mit der Bitte, in Dokumentation und Kommentaren auf Issue- und PR-Verweise zu verzichten. Anschließend folgte die Bereinigung in PR #3905."></a></p>

Wir haben zwei Sitzungen zur Veranschaulichung ausgewählt. In unserer kleinen Stichprobe blieb die Issue-Nummer ohne MEX in 3 von 4 Durchläufen stehen, mit MEX in 3 von 8. Eine relevante Regel kann die Sitzung zu spät oder gar nicht erreichen. [Zur Aufzeichnung](docs/testing-0.9/README.md#the-click-recording)

## Dashboard

Mit `mex` öffnest du das Dashboard auf deinem Rechner. Wähle unter **Activity** eine Sitzung aus, um zu sehen, welchen Kontext der Agent wann erhalten hat.

In der abgebildeten Click-Sitzung markiert **Gave 1 rule** den Hinweis von MEX. Der hervorgehobene Text ist die Regel. Die Quellenangabe darunter verlinkt das Review zu PR #3333.

<p align="center"><a href="docs/diagrams/readme/dashboard-activity-click.png"><img src="docs/diagrams/readme/dashboard-activity-click.png" alt="Detailansicht unter Activity für eine Claude-Code-Sitzung in Click mit der von MEX gelieferten Regel und dem zugehörigen Review." width="760"></a></p>

<p align="center"><sub><a href="docs/diagrams/readme/dashboard-activity-click.png">In voller Größe anzeigen</a></sub></p>

- **Home** fasst die letzten sieben Tage zusammen und hebt hervor, was deine Aufmerksamkeit erfordert.
- Unter **Knowledge** kannst du eine Regel ansehen, ihre Quelle öffnen, **Check now** ausführen, die Regel bearbeiten oder als falsch markieren.
- Unter **Settings** findest du die Agentenverbindungen, Hintergrundaufgaben, Datenschutzeinstellungen und Optionen zur Deinstallation.

<a name="key-commands"></a>

## Wichtige Befehle

| Befehl | Funktion |
| --- | --- |
| `mex` | Dashboard öffnen oder Einrichtung starten. |
| `mex note "<text>"` | Eine persönliche Notiz für dieses Projekt speichern. |
| `mex recall "<query>"` | Gespeicherte Hinweise finden. |
| `mex check` | Notizen erneut am Code prüfen. |
| `mex graph` | Codegraphen erstellen oder aktualisieren. |
| `mex learn` | Deep Analysis nach Freigabe starten. |
| `mex jobs` | Laufende Aufgaben anzeigen. |
| `mex off --for 2h` | MEX in diesem Repository für zwei Stunden pausieren. |
| `mex uninstall` | Integrationen entfernen und Notizen behalten. |

Mit `mex --help` siehst du alle Befehle.

<a name="privacy-cost-and-footprint"></a>

## Datenschutz, Kosten und Ressourcen

- **Lokale Speicherung.** Persönliche Notizen liegen auf diesem Rechner. Wenn MEX Kontext bereitstellt, erhält ihn dein Agent. MEX benötigt weder Konto noch API-Schlüssel noch MCP-Server.
- **Nutzung des Agenten.** Nach deiner Freigabe nutzt Deep Analysis deinen Tarif für Claude Code oder Codex. Bei Inaktivität kann die Analyse alle 7–14 Tage aktualisiert werden. Für einen einmaligen Durchlauf nutze `mex learn --no-weekly`.
- **Hintergrundprüfungen.** Einige automatische Prüfungen nutzen deinen Tarif. Standardmäßig verwendet MEX 3 % der gewichteten Nutzung der letzten Zeit als Richtwert für das Wochenbudget. Für manche Prüfungen gibt es ein Mindestkontingent. Das Budget begrenzt deinen Rechnungsbetrag nicht. Du kannst automatische Aufgaben pausieren und manuelle Befehle weiter ausführen.
- **Telemetrie.** Nutzungszähler sind standardmäßig aktiviert. Berichte verwenden eine zufällige Installations-ID und enthalten weder Code noch Dateipfade, Prompts oder Repository-Namen. Du kannst den Bericht jederzeit einsehen oder die Übermittlung deaktivieren.

Mit den folgenden Befehlen kannst du jeweils automatische Aufgaben pausieren, den Telemetriebericht einsehen oder die Übermittlung deaktivieren.

```sh
mex config set background.enabled off
mex telemetry inspect
mex telemetry off
```

<a name="faq"></a>

## Häufige Fragen

**Kann ich meine bisherigen Dateien `CLAUDE.md` und `AGENTS.md` behalten?**

Ja. MEX liest diese Dateien und lässt sie unverändert. Es kann eigene Regeldateien anlegen, die Git ignoriert. Notizen können außerdem Prüfungen enthalten, die Änderungen am Code erkennen.

**Wie teile ich Wissen mit meinem Team?**

MEX liest versionierte Regeldateien und vorhandene Notizen in `.mex/learned/`. Mit `mex handoff` schreibst du eine Übergabe nach `.mex/handoffs/`. Prüfe die Datei und teile sie per Commit mit dem Team. Persönliche Notizen bleiben lokal. Den Befehl `mex share` gibt es in MEX 0.9 nicht.

**Wie schalte ich MEX ab?**

Führe in diesem Repository `mex off` aus. Um die Integrationen zu entfernen, prüfe die Änderungen mit `mex uninstall --dry-run`, führe `mex uninstall` aus und anschließend `npm uninstall -g mex-agent`.

<a name="upgrading-from-mex-08"></a>

## Upgrade von MEX 0.8

Sichere sonstige Änderungen, aktualisiere die CLI mit `npm install -g mex-agent` und führe `mex` in deinem bestehenden Repository aus. Prüfe die Vorschau, bevor du die Migration anwendest.

```sh
mex upgrade
mex upgrade --diff
```

Prüfe die übersprungenen Einträge und persönlichen Notizen. Führe dann `mex upgrade --apply --expect <revision>` mit der Revision aus der Vorschau aus. Geeignete Entscheidungen aus der Timeline werden zu persönlichen Notizen. Die ursprünglichen Ereignisprotokolle bleiben erhalten.

Versionierte Änderungen landen auf einem lokalen Branch zur Prüfung. Standardmäßig wird nichts gepusht. Vor dem Merge sollten alle im Team auf 0.9 aktualisieren. Hub, Wiki-Befehle, MCP-Server, Inbox und Relay aus 0.8 entfallen. [Migrationsleitfaden](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/COMPATIBILITY.md)

<a name="more"></a>

## Weitere Informationen

[Versionshinweise](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/RELEASE_NOTES.md) · [Änderungsprotokoll](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/CHANGELOG.md) · [Telemetrie](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/TELEMETRY.md) · [Sicherheit](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/SECURITY.md) · [Hinweise zu den Tests](docs/testing-0.9/README.md) · [Discord](https://discord.gg/FEdNsQ4Qt4) · [mexmemory.com](https://mexmemory.com) · [MIT-Lizenz](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/LICENSE)
