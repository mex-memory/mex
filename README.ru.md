<div align="center">

<h1 id="mex">
  <img src="docs/diagrams/readme/banner.svg" alt="MEX" width="560">
</h1>

**Дайте своему ИИ-агенту память, которая обновляется вместе с кодом.**

MEX учится на замечаниях из ревью, сверяет сохранённые рекомендации с кодом в репозитории и помогает Claude Code и Codex отслеживать связи между файлами при изменении кода.

[![npm](https://img.shields.io/npm/v/mex-agent.svg)](https://www.npmjs.com/package/mex-agent)
[![GitHub stars](https://img.shields.io/github/stars/mex-memory/mex?style=flat)](https://github.com/mex-memory/mex/stargazers)
[![Website](https://img.shields.io/badge/website-mexmemory.com-4f7cff)](https://mexmemory.com)
[![Discord](https://img.shields.io/badge/Discord-Join-5865F2?logo=discord&logoColor=white)](https://discord.gg/FEdNsQ4Qt4)<br>
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/LICENSE)
[![Node.js >=22.17](https://img.shields.io/badge/Node.js-%3E%3D22.17-339933?logo=node.js&logoColor=white)](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/package.json)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178c6)](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/package.json)
[![Claude Code](https://img.shields.io/badge/Claude%20Code-hooks-d97757)](#install)
[![Codex](https://img.shields.io/badge/Codex-hooks-10a37f)](#install)

[English](README.md) · [简体中文](README.zh-CN.md) · [繁體中文](README.zh-TW.md) · [Español](README.es.md) · [Português&nbsp;(Brasil)](README.pt-BR.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [Français](README.fr.md) · [Deutsch](README.de.md) · **Русский**

[Установка](#install) · [Как&nbsp;это&nbsp;работает](#how-it-works) · [Deep&nbsp;Analysis](#deep-analysis) · [Панель&nbsp;управления](#dashboard) · [Основные&nbsp;команды](#key-commands) · [Частые&nbsp;вопросы](#faq)

</div>

<p align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce) and (prefers-color-scheme: dark)" srcset="docs/diagrams/readme/final/click-dark.png">
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/diagrams/readme/final/click-light.png">
    <source media="(prefers-color-scheme: dark)" srcset="docs/diagrams/readme/final/click-dark.gif">
    <img src="docs/diagrams/readme/final/click-light.gif" width="896" alt="В проекте Click агент Claude пишет тест, и тот проходит. MEX находит замечание из предыдущего ревью. Перед завершением работы Claude удаляет #3362 из строки документации теста.">
  </picture>
</p>

<p align="center">
  <strong>Тесты прошли. MEX заметил то, на что не раз указывали ревьюеры Click.</strong><br>
  <sub>Иллюстрация по мотивам двух сеансов Claude Code в проекте Click</sub><br>
  <sub><a href="https://cdn.jsdelivr.net/gh/mex-memory/mex@v0.9.0/docs/diagrams/readme/final/watch-both-runs.mp4">Посмотреть оба запуска</a> (0:24) · <a href="https://github.com/pallets/click/pull/3333#issuecomment-4229512514">Прочитать ревью</a> · <a href="docs/testing-0.9/README.md">Подробности тестирования</a></sub>
</p>

Один из сопровождающих Click пять раз просил участников проекта оставлять номера задач в журнале изменений. В обоих сеансах Claude добавил `#3362` в строку документации теста. Без MEX номер там и остался. С MEX агент увидел рекомендацию из [PR #3333](https://github.com/pallets/click/pull/3333#issuecomment-4229512514), убрал ссылку и снова запустил тесты.

<a name="install"></a>

## Установка

Вам понадобятся Node.js 22.17 или новее под macOS, Linux или Windows и один из двух агентов, Claude Code или Codex. [Обновление с MEX 0.8](#upgrading-from-mex-08)

```sh
npm install -g mex-agent
cd your-repo
mex
```

Запустите `mex` в репозитории, выберите проект в локальной панели управления и начните настройку. Для настройки в терминале выполните `mex --terminal`. Установите MEX глобально, поскольку при временной установке через `npx` нельзя установить хуки.

**Пользуетесь Codex?** Один раз разрешите выполнение хуков командой `/hooks` в CLI или кнопкой **Review hooks** в приложении. До этого Codex пропускает хуки.

Во время настройки MEX изучает команды, файлы правил и структуру кода без обращения к модели. Запускать Deep Analysis необязательно. Даже если его пропустить, некоторые фоновые проверки могут расходовать лимит вашего тарифного плана для агента.

Попробуйте сохранить команду, которую ваш агент часто упускает. Для проекта со скриптом `test:unit` выполните следующие команды.

```sh
mex note "Run npm run test:unit before pushing"
mex check
mex brief --agent claude-code
```

Чтобы заранее увидеть контекст сеанса Codex, используйте `mex brief --agent codex`. Оба агента могут пользоваться одними и теми же заметками проекта.

<a name="how-it-works"></a>

## Как это работает

1. **Сохраните заметку или поручите это MEX.** Сформулируйте её своими словами или позвольте Deep Analysis извлечь рекомендации из ревью.
2. **Проверьте основание для рекомендации.** MEX может связать заметку с указанным в ней файлом, символом или скриптом и проверить, существует ли он по-прежнему.
3. **Передайте рекомендацию агенту.** Хуки могут передать подходящие рекомендации в начале сеанса, при получении запроса или при вызове инструмента.
4. **Обнаружьте пропущенный шаг.** Перед завершением работы проверка Stop может попросить агента вернуться к пропущенному тесту, обязательному шагу CI или недостающему файлу, например changeset.

Мы провели по десять парных испытаний для каждого клиента. С MEX агент Codex получил проверенные команды проекта до первого вызова инструмента в **9 из 10** сеансов, а Claude Code — в **8 из 10**. Без MEX у обоих агентов эти команды были в начальном контексте в **0 из 10** сеансов. Агенты могли найти их позже. Итоговое число успешно выполненных задач не изменилось. [Посмотреть реальные сеансы](docs/testing-0.9/README.md#live-sessions)

### Проследите, как изменение затрагивает другие файлы

В Hono есть две функции с именем [`mergePath`](https://github.com/honojs/hono/blob/676c8f80fcafc49e6e74c847a8f0d9c44cc7faee/src/utils/url.ts#L187). Если вы меняете вспомогательную функцию для работы с URL, запросите места вызова именно этого определения, чтобы узнать, какие маршруты и запросы могут быть затронуты.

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

Выполните `mex graph`, чтобы обновить карту кода. MEX поддерживает TypeScript, JavaScript, Python, Rust и C#.

Для **195 из 200** определений с уникальными именами в выборке из Hono и Zod (**97,5 %**) MEX нашёл в точности те же места вызова, что и языковая служба TypeScript. [Изучить выборку и пять расхождений](docs/testing-0.9/README.md#caller-lists)

<a name="keep-advice-current"></a>

## Как MEX следит за актуальностью рекомендаций

Представьте, что коллега переименовал `test:unit` в `test`. В сохранённой заметке по-прежнему указана старая команда. MEX проверит `package.json` и может не показывать эту заметку или направить агента к актуальному коду.

```text
$ mex check
  withheld  [personal] Run npm run test:unit before pushing
      supporting key: package.json has no /scripts/test:unit
```

В этом сокращённом выводе видно, почему MEX не показал заметку. Команда `mex check` выполняется локально и сохраняет результаты без обращения к модели.

Мы проверили рекомендации на трёх версиях каждого из пяти проектов — Hono, Fastify, Flask, Click и Novu.

- В **99,2 %** проверок устаревших рекомендаций агент не получил устаревший текст (122/123). В 89 случаях MEX ничего не передал, а в 33 указал на актуальный код.
- В **93,2 %** проверок актуальных рекомендаций MEX вернул полный текст (1 668/1 789).

Одни и те же записи проверялись несколько раз. Из 33 отдельных утверждений, которые мы проверили в обоих состояниях, MEX правильно обработал 19 на всех этапах проверки. [Как проходила проверка на прошлых версиях](docs/testing-0.9/README.md#project-guidance)

## Deep Analysis

Некоторые из самых полезных решений команды остаются в комментариях к пул-реквестам. Deep Analysis превращает замечания из ревью в правила, сверяет их с текущей рабочей копией и добавляет к каждому правилу ссылку на источник.

<p align="center"><a href="docs/diagrams/readme/final/deep-analysis-overview.png"><img src="docs/diagrams/readme/final/deep-analysis-overview.png" alt="Как Deep Analysis выводит правило из истории проекта, сверяет его с кодом и передаёт агенту во время сеанса." width="860"></a></p>

```sh
mex learn --dry-run
mex learn
mex learn --review
```

- **Сначала посмотрите, что войдёт в анализ.** Пробный запуск подсчитывает источники за последние 18 месяцев без обращения к модели. Команда `mex learn` показывает, какой агент будет задействован, и запрашивает разрешение перед использованием вашего тарифа.
- **Проверьте правила.** MEX сверяет предложенные правила с исходными материалами и текущим кодом. Некоторые правила сначала действуют в пробном режиме. Используйте `mex learn --review`, чтобы сохранить или отклонить правила из последнего запуска.
- **Источники.** Нужен удалённый репозиторий на GitHub.com или GitLab.com. Чтобы использовать ревью с GitHub, войдите через `gh auth login`. Для GitLab MEX использует локальную историю и документацию для участников проекта. Импорт обсуждений из запросов на слияние пока не поддерживается.

В примере с Click проверка Stop показала правило после успешного прохождения теста. Ревьюер объяснил, почему это соглашение важно.

> Документация и комментарии должны быть понятны сами по себе.
>
> — davidism, [Ревью в pallets/click #3333](https://github.com/pallets/click/pull/3333#issuecomment-4229512514)

**Та же просьба звучала в пяти пул-реквестах**<br>
[#3237](https://github.com/pallets/click/pull/3237#discussion_r2869482651) · [#3245](https://github.com/pallets/click/pull/3245#discussion_r3058311821) · [#3239](https://github.com/pallets/click/pull/3239#discussion_r3058361631) · [#3333](https://github.com/pallets/click/pull/3333#issuecomment-4229512514) · [#3902](https://github.com/pallets/click/pull/3902#discussion_r4443766637)<br>
Позже эти ссылки убрали в отдельном пул-реквесте [#3905](https://github.com/pallets/click/pull/3905).

<p align="center"><a href="docs/diagrams/readme/click-same-fix-5-prs-light.png"><img src="docs/diagrams/readme/click-same-fix-5-prs-light.png" width="760" alt="В пяти ревью Click участников просили убрать ссылки на задачи и PR из документации и комментариев. Затем последовал отдельный PR #3905 с исправлениями."></a></p>

Для иллюстрации мы выбрали два сеанса. В нашей небольшой выборке номер задачи остался в 3 из 4 запусков без MEX и в 3 из 8 с MEX. Подходящее правило может появиться слишком поздно или вовсе не попасть в сеанс. [О записи](docs/testing-0.9/README.md#the-click-recording)

<a name="dashboard"></a>

## Панель управления

Запустите `mex`, чтобы открыть панель управления на своём компьютере. В разделе **Activity** выберите сеанс, чтобы увидеть, какой контекст и в какой момент получил агент.

В примере сеанса Click ниже пометка **Gave 1 rule** указывает на рекомендацию, которую передал MEX. Выделенный текст — само правило. Под ним находится ссылка на источник, ревью PR #3333.

<p align="center"><a href="docs/diagrams/readme/dashboard-activity-click.png"><img src="docs/diagrams/readme/dashboard-activity-click.png" alt="Подробности сеанса Claude Code в проекте Click на вкладке Activity. Видны переданное MEX правило и исходное ревью." width="760"></a></p>

<p align="center"><sub><a href="docs/diagrams/readme/dashboard-activity-click.png">Открыть в полном размере</a></sub></p>

- В разделе **Home** собрана сводка за последние семь дней и отмечены пункты, требующие внимания.
- В разделе **Knowledge** можно изучить правило, открыть источник, запустить проверку кнопкой **Check now**, отредактировать правило или отметить его как ошибочное.
- В разделе **Settings** можно управлять подключениями агентов, фоновыми задачами, конфиденциальностью и параметрами удаления.

<a name="key-commands"></a>

## Основные команды

| Команда | Действие |
| --- | --- |
| `mex` | Открыть панель управления или начать настройку. |
| `mex note "<text>"` | Сохранить личную заметку для этого проекта. |
| `mex recall "<query>"` | Найти сохранённые рекомендации. |
| `mex check` | Повторно сверить заметки с кодом. |
| `mex graph` | Создать или обновить карту кода. |
| `mex learn` | Запустить Deep Analysis после подтверждения. |
| `mex jobs` | Посмотреть выполняемые задачи. |
| `mex off --for 2h` | Приостановить MEX в этом репозитории на два часа. |
| `mex uninstall` | Удалить интеграции, сохранив заметки. |

Выполните `mex --help`, чтобы увидеть все команды.

<a name="privacy-cost-and-footprint"></a>

## Конфиденциальность, расходы и ресурсы

- **Локальное хранение.** Личные заметки хранятся на этом компьютере. Когда MEX передаёт контекст, его получает ваш агент. Для работы MEX не нужны учётная запись, ключ API или сервер MCP.
- **Использование агента.** С вашего разрешения Deep Analysis использует ваш тариф Claude Code или Codex. Анализ может обновляться каждые 7–14 дней в периоды простоя. Для однократного анализа выполните `mex learn --no-weekly`.
- **Фоновые проверки.** Некоторые автоматические проверки расходуют лимит вашего тарифа. По умолчанию при оценке недельного бюджета MEX берёт за основу 3 % взвешенного объёма использования за последнее время. Для некоторых проверок предусмотрен минимальный объём ресурсов. Этот бюджет не ограничивает сумму счёта. Автоматические задачи можно приостановить, сохранив возможность запускать команды вручную.
- **Телеметрия.** По умолчанию MEX собирает статистику использования. В отчётах применяется случайный идентификатор установки. Код, пути к файлам, запросы и названия репозиториев в отчёты не попадают. Просмотреть отчёт или отключить телеметрию можно в любой момент.

С помощью соответствующей команды можно приостановить автоматические задачи, проверить данные телеметрии или отключить её.

```sh
mex config set background.enabled off
mex telemetry inspect
mex telemetry off
```

<a name="faq"></a>

## Частые вопросы

**Можно ли сохранить существующие `CLAUDE.md` и `AGENTS.md`?**

Да. MEX читает эти файлы и оставляет их без изменений. Он может добавлять собственные файлы правил, которые Git игнорирует. Заметки также могут содержать проверки, выявляющие изменения в коде.

**Как поделиться знаниями с командой?**

MEX читает файлы правил под контролем версий и существующие заметки в `.mex/learned/`. Выполните `mex handoff`, чтобы сохранить материалы для передачи в `.mex/handoffs/`. Проверьте их и создайте коммит, чтобы поделиться ими. Личные заметки остаются на вашем компьютере. В MEX 0.9 нет команды `mex share`.

**Как отключить MEX?**

Выполните `mex off` для этого репозитория. Чтобы удалить интеграции, сначала просмотрите изменения с помощью `mex uninstall --dry-run`, затем выполните `mex uninstall` и `npm uninstall -g mex-agent`.

<a name="upgrading-from-mex-08"></a>

## Обновление с MEX 0.8

Сохраните изменения, не связанные с обновлением, обновите CLI командой `npm install -g mex-agent` и запустите `mex` в существующем репозитории. Перед миграцией просмотрите предлагаемые изменения.

```sh
mex upgrade
mex upgrade --diff
```

Проверьте пропущенные элементы и личные заметки, затем выполните `mex upgrade --apply --expect <revision>`, подставив идентификатор ревизии из предварительного просмотра. Подходящие решения из хронологии станут личными заметками. Исходные журналы событий останутся без изменений.

Изменения в отслеживаемых файлах попадут в локальную ветку для проверки. По умолчанию MEX ничего не отправляет в удалённый репозиторий. Перед слиянием обновите MEX до 0.9 у всех участников команды. Hub из версии 0.8, команды wiki, сервер MCP, Inbox и Relay больше не поддерживаются. [Руководство по миграции](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/COMPATIBILITY.md)

<a name="more"></a>

## Дополнительно

[Примечания к выпуску](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/RELEASE_NOTES.md) · [Журнал изменений](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/CHANGELOG.md) · [Телеметрия](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/TELEMETRY.md) · [Безопасность](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/SECURITY.md) · [Подробности тестирования](docs/testing-0.9/README.md) · [Discord](https://discord.gg/FEdNsQ4Qt4) · [mexmemory.com](https://mexmemory.com) · [Лицензия MIT](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/LICENSE)
