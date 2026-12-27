<div align="center">

<h1 id="mex">
  <img src="docs/diagrams/readme/banner.svg" alt="MEX" width="560">
</h1>

**Dale a tu agente de programación una memoria que evoluciona con tu código.**

MEX aprende de las revisiones de código, contrasta las indicaciones guardadas con el repositorio y ayuda a Claude Code y Codex a rastrear el impacto de los cambios en otros archivos.

[![npm](https://img.shields.io/npm/v/mex-agent.svg)](https://www.npmjs.com/package/mex-agent)
[![GitHub stars](https://img.shields.io/github/stars/mex-memory/mex?style=flat)](https://github.com/mex-memory/mex/stargazers)
[![Website](https://img.shields.io/badge/website-mexmemory.com-4f7cff)](https://mexmemory.com)
[![Discord](https://img.shields.io/badge/Discord-Join-5865F2?logo=discord&logoColor=white)](https://discord.gg/FEdNsQ4Qt4)<br>
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/LICENSE)
[![Node.js >=22.17](https://img.shields.io/badge/Node.js-%3E%3D22.17-339933?logo=node.js&logoColor=white)](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/package.json)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178c6)](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/package.json)
[![Claude Code](https://img.shields.io/badge/Claude%20Code-hooks-d97757)](#install)
[![Codex](https://img.shields.io/badge/Codex-hooks-10a37f)](#install)

[English](README.md) · [简体中文](README.zh-CN.md) · [繁體中文](README.zh-TW.md) · **Español** · [Português&nbsp;(Brasil)](README.pt-BR.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [Français](README.fr.md) · [Deutsch](README.de.md) · [Русский](README.ru.md)

[Instalación](#install) · [Cómo&nbsp;funciona](#how-it-works) · [Deep&nbsp;Analysis](#deep-analysis) · [Panel](#dashboard) · [Comandos&nbsp;principales](#key-commands) · [Preguntas&nbsp;frecuentes](#faq)

</div>

<p align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce) and (prefers-color-scheme: dark)" srcset="docs/diagrams/readme/final/click-dark.png">
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/diagrams/readme/final/click-light.png">
    <source media="(prefers-color-scheme: dark)" srcset="docs/diagrams/readme/final/click-dark.gif">
    <img src="docs/diagrams/readme/final/click-light.gif" width="896" alt="En Click, Claude escribe una prueba que pasa. MEX le muestra una revisión anterior y Claude quita #3362 del docstring antes de terminar.">
  </picture>
</p>

<p align="center">
  <strong>Las pruebas pasaron. MEX detectó lo que los revisores de Click habían señalado una y otra vez.</strong><br>
  <sub>Ilustración basada en dos sesiones de Claude Code en Click</sub><br>
  <sub><a href="https://cdn.jsdelivr.net/gh/mex-memory/mex@v0.9.0/docs/diagrams/readme/final/watch-both-runs.mp4">Ver ambas sesiones</a> (0:24) · <a href="https://github.com/pallets/click/pull/3333#issuecomment-4229512514">Leer la revisión</a> · <a href="docs/testing-0.9/README.md">Notas sobre las pruebas</a></sub>
</p>

En cinco ocasiones, uno de los responsables de Click pidió a los colaboradores que limitaran las referencias a incidencias al registro de cambios. En ambas sesiones, Claude incluyó `#3362` en el docstring de una prueba. Sin MEX, la referencia se quedó ahí. Con MEX, Claude vio la indicación de la [PR #3333](https://github.com/pallets/click/pull/3333#issuecomment-4229512514), quitó la referencia y volvió a ejecutar las pruebas.

<a name="install"></a>

## Instalación

Necesitas Node.js 22.17 o posterior en macOS, Linux o Windows, además de Claude Code o Codex. [Actualizar desde MEX 0.8](#upgrading-from-mex-08)

```sh
npm install -g mex-agent
cd your-repo
mex
```

Ejecuta `mex` en tu repositorio, elige el proyecto en el panel local e inicia la configuración. Si prefieres hacerlo en la terminal, ejecuta `mex --terminal`. Instala MEX de forma global porque una instalación temporal con `npx` no permite instalar los hooks.

**¿Usas Codex?** Aprueba los hooks una sola vez con `/hooks` en la CLI o con **Review hooks** en la aplicación. Hasta entonces, Codex los omite.

Durante la configuración, MEX lee los comandos, los archivos de reglas y la estructura del código sin consultar ningún modelo. Deep Analysis es opcional. Algunas comprobaciones en segundo plano pueden consumir parte de tu plan del agente aunque omitas este análisis.

Prueba a guardar un comando que tu agente suele olvidar. Si tu proyecto tiene un script `test:unit`, ejecuta lo siguiente.

```sh
mex note "Run npm run test:unit before pushing"
mex check
mex brief --agent claude-code
```

Si prefieres ver qué recibirá Codex al iniciar la sesión, usa `mex brief --agent codex`. Ambos agentes pueden usar las mismas notas del proyecto.

<a name="how-it-works"></a>

## Cómo funciona

1. **Guarda una nota o deja que MEX aprenda.** Escribe una nota con tus propias palabras o deja que Deep Analysis extraiga indicaciones de las revisiones.
2. **Comprueba el fundamento de la nota.** MEX puede vincularla al archivo, símbolo o script que describe y comprobar si sigue existiendo.
3. **Lleva las indicaciones a la sesión.** Los hooks pueden aportar contexto relevante al inicio, al recibir una instrucción o cuando el agente usa una herramienta.
4. **Detecta pasos pendientes.** Antes de que el agente termine, una comprobación de Stop puede pedirle que vuelva a revisar su trabajo si omitió una prueba, se saltó un paso obligatorio de CI o falta un archivo, como un changeset.

En diez tareas por cliente, cada una con y sin MEX, Codex recibió los comandos verificados del proyecto antes de usar su primera herramienta en **9 de 10** sesiones con MEX y Claude Code en **8 de 10**. Sin MEX, ambos empezaron con esos comandos en **0 de 10** sesiones. Aun así, podían encontrarlos más adelante. El número final de tareas superadas fue el mismo en ambos casos. [Ver las sesiones con los agentes](docs/testing-0.9/README.md#live-sessions)

### Rastrear el impacto de un cambio en otros archivos

Hono tiene dos funciones llamadas [`mergePath`](https://github.com/honojs/hono/blob/676c8f80fcafc49e6e74c847a8f0d9c44cc7faee/src/utils/url.ts#L187). Si modificas la que gestiona las URL, consulta qué partes del código llaman a esa definición concreta para ver qué rutas y solicitudes podrían verse afectadas.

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

Ejecuta `mex graph` para actualizar el mapa del código. MEX admite TypeScript, JavaScript, Python, Rust y C#.

En **195 de las 200** definiciones con nombres únicos que examinamos en Hono y Zod (**97,5 %**), MEX identificó exactamente los mismos puntos de llamada que el servicio de lenguaje de TypeScript. [Consultar la muestra y los cinco casos en que hubo diferencias](docs/testing-0.9/README.md#caller-lists)

<a name="keep-advice-current"></a>

## Indicaciones al día

Imagina que alguien del equipo cambia el nombre de `test:unit` a `test`. La nota guardada aún indica el comando anterior. MEX comprueba `package.json` y puede omitir la nota o dirigir al agente al código actual.

```text
$ mex check
  withheld  [personal] Run npm run test:unit before pushing
      supporting key: package.json has no /scripts/test:unit
```

Esta salida abreviada muestra por qué MEX omitió la nota. `mex check` se ejecuta localmente y guarda los resultados sin consultar ningún modelo.

Volvimos a comprobar las indicaciones de cada proyecto en tres revisiones de cada repositorio de la muestra (Hono, Fastify, Flask, Click y Novu).

- En el **99,2 %** de las comprobaciones de indicaciones obsoletas, MEX omitió el texto desactualizado (122/123). En 89 casos no envió nada y en 33 remitió al código actual.
- En el **93,2 %** de las comprobaciones de indicaciones vigentes, MEX devolvió el texto completo (1.668/1.789).

Algunas entradas se comprobaron más de una vez. De las 33 afirmaciones distintas que se probaron tanto vigentes como obsoletas, MEX trató correctamente 19 en todas las revisiones. [Cómo se reprodujeron las pruebas](docs/testing-0.9/README.md#project-guidance)

## Deep Analysis

Algunas de las decisiones más útiles de tu equipo quedan en los comentarios de las pull requests. Deep Analysis convierte las observaciones de los revisores en reglas, las contrasta con la copia local del código y enlaza cada regla con su fuente.

<p align="center"><a href="docs/diagrams/readme/final/deep-analysis-overview.png"><img src="docs/diagrams/readme/final/deep-analysis-overview.png" alt="Cómo usa Deep Analysis el historial del proyecto para extraer una regla, contrastarla con el código y llevarla a una sesión del agente." width="860"></a></p>

```sh
mex learn --dry-run
mex learn
mex learn --review
```

- **Consulta las fuentes antes de empezar.** La simulación cuenta las fuentes de los últimos 18 meses sin consultar ningún modelo. `mex learn` indica qué agente se usará y pide tu aprobación antes de consumir parte de tu plan.
- **Revisa las reglas.** MEX contrasta las reglas propuestas con sus fuentes y el código actual. Algunas empiezan en periodo de prueba. Usa `mex learn --review` para conservar o descartar las reglas del último análisis.
- **Fuentes.** Necesitas un repositorio remoto en GitHub.com o GitLab.com. Para acceder a las revisiones de GitHub, inicia sesión con `gh auth login`. En GitLab, MEX usa el historial local y la documentación para colaboradores. Todavía no importa los debates de las merge requests.

En el ejemplo de Click, la comprobación de Stop mostró la regla después de que pasara la prueba. El revisor había explicado por qué importa esta convención.

> La documentación y los comentarios deben entenderse por sí solos.
>
> — davidism, [Revisión en pallets/click #3333](https://github.com/pallets/click/pull/3333#issuecomment-4229512514)

**La misma petición apareció en cinco pull requests**<br>
[#3237](https://github.com/pallets/click/pull/3237#discussion_r2869482651) · [#3245](https://github.com/pallets/click/pull/3245#discussion_r3058311821) · [#3239](https://github.com/pallets/click/pull/3239#discussion_r3058361631) · [#3333](https://github.com/pallets/click/pull/3333#issuecomment-4229512514) · [#3902](https://github.com/pallets/click/pull/3902#discussion_r4443766637)<br>
Después se hizo una limpieza por separado en [#3905](https://github.com/pallets/click/pull/3905).

<p align="center"><a href="docs/diagrams/readme/click-same-fix-5-prs-light.png"><img src="docs/diagrams/readme/click-same-fix-5-prs-light.png" width="760" alt="Cinco revisiones de Click en las que se pidió omitir las referencias a incidencias y PR en la documentación y los comentarios, seguidas de la PR de limpieza #3905."></a></p>

Elegimos dos sesiones para ilustrar la función. En nuestra pequeña muestra, el número de incidencia se mantuvo en 3 de 4 ejecuciones sin MEX y en 3 de 8 con MEX. Una regla relevante puede llegar tarde o no llegar nunca a la sesión. [Sobre la grabación](docs/testing-0.9/README.md#the-click-recording)

<a name="dashboard"></a>

## Panel

Ejecuta `mex` para abrir el panel en tu equipo. En **Activity**, selecciona una sesión para ver qué contexto recibió el agente y en qué momento.

En la ilustración de la sesión de Click, **Gave 1 rule** indica que MEX proporcionó una regla. El texto resaltado es la regla. Debajo aparece un enlace a la revisión original de la PR #3333.

<p align="center"><a href="docs/diagrams/readme/dashboard-activity-click.png"><img src="docs/diagrams/readme/dashboard-activity-click.png" alt="Detalle de Activity de una sesión de Claude Code en Click, con la regla que proporcionó MEX y la revisión de origen." width="760"></a></p>

<p align="center"><sub><a href="docs/diagrams/readme/dashboard-activity-click.png">Ver a tamaño completo</a></sub></p>

- **Home** resume los últimos siete días y destaca los elementos que requieren tu atención.
- En **Knowledge** puedes consultar una regla, abrir su fuente, comprobarla con **Check now**, editarla o marcarla como incorrecta.
- En **Settings** puedes gestionar las conexiones de los agentes, las tareas en segundo plano, la privacidad y las opciones de desinstalación.

<a name="key-commands"></a>

## Comandos principales

| Comando | Qué hace |
| --- | --- |
| `mex` | Abre el panel o inicia la configuración. |
| `mex note "<text>"` | Guarda una nota personal para este proyecto. |
| `mex recall "<query>"` | Busca indicaciones guardadas. |
| `mex check` | Vuelve a contrastar las notas con el código. |
| `mex graph` | Crea o actualiza el mapa del código. |
| `mex learn` | Inicia Deep Analysis tras recibir tu aprobación. |
| `mex jobs` | Muestra las tareas en curso. |
| `mex off --for 2h` | Pone MEX en pausa durante dos horas en este repositorio. |
| `mex uninstall` | Elimina las integraciones y conserva tus notas. |

Ejecuta `mex --help` para ver todos los comandos.

<a name="privacy-cost-and-footprint"></a>

## Privacidad, coste y uso de recursos

- **Almacenamiento local.** Tus notas personales se guardan en este equipo. Cuando MEX proporciona contexto, tu agente lo recibe. MEX no requiere cuenta, clave de API ni servidor MCP.
- **Uso del agente.** Deep Analysis usa tu plan de Claude Code o Codex con tu aprobación. Puede actualizarse cada 7–14 días durante periodos de inactividad. Para ejecutar un único análisis, usa `mex learn --no-weekly`.
- **Comprobaciones en segundo plano.** Algunas comprobaciones automáticas consumen parte de tu plan. De forma predeterminada, MEX usa el 3 % del uso ponderado reciente para estimar un presupuesto semanal. Algunas comprobaciones cuentan con una asignación mínima. Este presupuesto no limita el importe de tu factura. Puedes pausar las tareas automáticas y seguir ejecutando comandos manualmente.
- **Telemetría.** Los recuentos de uso están activados de forma predeterminada. Los informes usan un identificador de instalación aleatorio y excluyen el código, las rutas de archivos, las instrucciones enviadas al agente y los nombres de los repositorios. Puedes consultar los informes o desactivar la telemetría en cualquier momento.

Usa el comando correspondiente para pausar las tareas automáticas, consultar la telemetría o desactivarla.

```sh
mex config set background.enabled off
mex telemetry inspect
mex telemetry off
```

<a name="faq"></a>

## Preguntas frecuentes

**¿Puedo conservar mis archivos `CLAUDE.md` y `AGENTS.md`?**

Sí. MEX los lee y los deja intactos. Puede añadir sus propios archivos de reglas a los que Git no hace seguimiento. Las notas también pueden incluir comprobaciones que detectan cambios en el código.

**¿Cómo comparto conocimientos con mi equipo?**

MEX lee los archivos de reglas bajo control de versiones y las notas existentes en `.mex/learned/`. Ejecuta `mex handoff` para dejar un resumen en `.mex/handoffs/`. Revísalo y haz un commit para compartirlo. Tus notas personales se quedan en tu equipo. MEX 0.9 no incluye el comando `mex share`.

**¿Cómo desactivo MEX?**

Ejecuta `mex off` para este repositorio. Para eliminar las integraciones, comprueba primero los cambios con `mex uninstall --dry-run`, ejecuta `mex uninstall` y después `npm uninstall -g mex-agent`.

<a name="upgrading-from-mex-08"></a>

## Actualizar desde MEX 0.8

Guarda los cambios ajenos a la migración, actualiza la CLI con `npm install -g mex-agent` y ejecuta `mex` en tu repositorio actual. Revisa la vista previa de la migración antes de aplicarla.

```sh
mex upgrade
mex upgrade --diff
```

Revisa los elementos omitidos y las notas personales. Después ejecuta `mex upgrade --apply --expect <revision>` con la revisión que aparece en la vista previa. Las decisiones del historial que cumplen los requisitos se convierten en notas personales. Los registros de eventos originales se conservan intactos.

Los cambios en archivos bajo control de versiones se guardan en una rama local para su revisión. De forma predeterminada, nada se envía al repositorio remoto. Todo el equipo debe actualizar a la versión 0.9 antes de fusionar la rama. Se retiran el Hub de la versión 0.8, los comandos de la wiki, el servidor MCP, Inbox y Relay. [Guía de migración](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/COMPATIBILITY.md)

<a name="more"></a>

## Más información

[Notas de la versión](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/RELEASE_NOTES.md) · [Registro de cambios](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/CHANGELOG.md) · [Telemetría](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/TELEMETRY.md) · [Seguridad](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/SECURITY.md) · [Notas sobre las pruebas](docs/testing-0.9/README.md) · [Discord](https://discord.gg/FEdNsQ4Qt4) · [mexmemory.com](https://mexmemory.com) · [Licencia MIT](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/LICENSE)
