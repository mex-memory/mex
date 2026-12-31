<div align="center">

<h1 id="mex">
  <img src="docs/diagrams/readme/banner.svg" alt="MEX" width="560">
</h1>

**코딩 에이전트에 코드 변화에 맞춰 갱신되는 프로젝트 메모리를 더하세요.**

MEX는 코드 리뷰에서 규칙을 배우고, 저장된 지침이 저장소의 현재 코드와 맞는지 확인합니다. Claude Code와 Codex가 여러 파일에 걸친 변경의 영향도 추적할 수 있도록 돕습니다.

[![npm](https://img.shields.io/npm/v/mex-agent.svg)](https://www.npmjs.com/package/mex-agent)
[![GitHub stars](https://img.shields.io/github/stars/mex-memory/mex?style=flat)](https://github.com/mex-memory/mex/stargazers)
[![Website](https://img.shields.io/badge/website-mexmemory.com-4f7cff)](https://mexmemory.com)
[![Discord](https://img.shields.io/badge/Discord-Join-5865F2?logo=discord&logoColor=white)](https://discord.gg/FEdNsQ4Qt4)<br>
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/LICENSE)
[![Node.js >=22.17](https://img.shields.io/badge/Node.js-%3E%3D22.17-339933?logo=node.js&logoColor=white)](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/package.json)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178c6)](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/package.json)
[![Claude Code](https://img.shields.io/badge/Claude%20Code-hooks-d97757)](#install)
[![Codex](https://img.shields.io/badge/Codex-hooks-10a37f)](#install)

[English](README.md) · [简体中文](README.zh-CN.md) · [繁體中文](README.zh-TW.md) · [Español](README.es.md) · [Português&nbsp;(Brasil)](README.pt-BR.md) · [日本語](README.ja.md) · **한국어** · [Français](README.fr.md) · [Deutsch](README.de.md) · [Русский](README.ru.md)

[설치](#install) · [작동&nbsp;방식](#how-it-works) · [Deep&nbsp;Analysis](#deep-analysis) · [대시보드](#dashboard) · [주요&nbsp;명령어](#key-commands) · [자주&nbsp;묻는&nbsp;질문](#faq)

</div>

<p align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce) and (prefers-color-scheme: dark)" srcset="docs/diagrams/readme/final/click-dark.png">
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/diagrams/readme/final/click-light.png">
    <source media="(prefers-color-scheme: dark)" srcset="docs/diagrams/readme/final/click-dark.gif">
    <img src="docs/diagrams/readme/final/click-light.gif" width="896" alt="Claude가 Click에서 테스트를 작성하고 테스트가 통과합니다. MEX가 이전 리뷰를 보여 주자 Claude는 작업을 마치기 전에 독스트링에서 #3362를 삭제합니다.">
  </picture>
</p>

<p align="center">
  <strong>테스트는 통과했습니다. MEX는 Click 리뷰어들이 거듭 지적해 온 문제를 찾아냈습니다.</strong><br>
  <sub>Click에서 진행한 두 번의 Claude Code 세션을 바탕으로 제작한 애니메이션</sub><br>
  <sub><a href="https://cdn.jsdelivr.net/gh/mex-memory/mex@v0.9.0/docs/diagrams/readme/final/watch-both-runs.mp4">두 실행 영상 보기</a> (0:24) · <a href="https://github.com/pallets/click/pull/3333#issuecomment-4229512514">리뷰 읽기</a> · <a href="docs/testing-0.9/README.md">테스트 기록</a></sub>
</p>

Click 유지관리자는 이슈 번호를 변경 로그에만 적어 달라고 다섯 차례 요청했습니다. 두 세션 모두 Claude가 테스트의 독스트링에 `#3362`를 넣었습니다. MEX가 없는 세션에서는 번호가 그대로 남았습니다. MEX를 사용한 세션에서는 Claude가 [PR #3333](https://github.com/pallets/click/pull/3333#issuecomment-4229512514)의 지침을 보고 번호를 지운 뒤 테스트를 다시 실행했습니다.

<a name="install"></a>

## 설치

macOS, Linux 또는 Windows에서 Node.js 22.17 이상과 Claude Code 또는 Codex가 필요합니다. [MEX 0.8에서 업그레이드하기](#upgrading-from-mex-08)

```sh
npm install -g mex-agent
cd your-repo
mex
```

저장소에서 `mex`를 실행하고 로컬 대시보드에서 프로젝트를 선택해 설정을 시작하세요. 터미널에서 설정하려면 `mex --terminal`을 실행하세요. `npx`로 임시 설치하면 훅을 설치할 수 없으므로 MEX를 전역으로 설치하세요.

**Codex를 사용하시나요?** CLI에서 `/hooks`를 실행하거나 앱에서 **Review hooks**를 선택해 훅을 한 번 승인하세요. 승인하기 전까지 Codex는 훅을 건너뜁니다.

설정 과정에서 MEX는 모델 호출 없이 프로젝트의 명령어, 규칙 파일, 코드 구조를 읽습니다. Deep Analysis는 선택 사항입니다. 이를 건너뛰어도 일부 백그라운드 검사는 에이전트 요금제의 사용량에 포함될 수 있습니다.

에이전트가 자주 잊는 명령어를 저장해 보세요. 프로젝트에 `test:unit` 스크립트가 있다면 다음과 같이 실행합니다.

```sh
mex note "Run npm run test:unit before pushing"
mex check
mex brief --agent claude-code
```

Codex 세션을 미리 보려면 `mex brief --agent codex`를 사용하세요. 두 에이전트는 같은 프로젝트 메모를 사용할 수 있습니다.

<a name="how-it-works"></a>

## 작동 방식

1. **저장하거나 학습합니다.** 직접 메모를 작성하거나 Deep Analysis로 리뷰에서 지침을 추출합니다.
2. **근거를 확인합니다.** MEX는 메모를 해당 파일, 심볼 또는 스크립트와 연결하고 대상이 여전히 존재하는지 확인할 수 있습니다.
3. **세션에 지침을 전달합니다.** 세션을 시작할 때, 프롬프트를 입력할 때, 에이전트가 도구를 사용할 때 훅이 관련 지침을 제공할 수 있습니다.
4. **빠뜨린 단계를 찾습니다.** 에이전트가 작업을 마치기 전에 Stop 검사에서 건너뛴 테스트나 필수 CI 단계를 수행하거나, 변경 내역 파일(changeset)처럼 누락된 파일을 추가하라고 요청할 수 있습니다.

클라이언트별로 10개 과제를 MEX 사용 여부에 따라 두 번씩 실행했습니다. MEX를 사용했을 때 첫 도구 호출 전에 검증된 프로젝트 명령어를 받은 세션은 Codex가 **10회 중 9회**, Claude Code가 **10회 중 8회**였습니다. MEX 없이 이 명령어를 가지고 시작한 세션은 두 클라이언트 모두 **10회 중 0회**였습니다. 이후에 직접 명령어를 찾을 수 있었으며 최종 통과한 과제 수는 같았습니다. [실제 세션 결과 보기](docs/testing-0.9/README.md#live-sessions)

### 여러 파일에 걸친 변경의 영향 추적하기

Hono에는 이름이 [`mergePath`](https://github.com/honojs/hono/blob/676c8f80fcafc49e6e74c847a8f0d9c44cc7faee/src/utils/url.ts#L187)인 함수가 두 개 있습니다. URL 유틸리티 함수를 수정한다면 해당 함수 정의를 호출하는 위치를 찾아 어떤 라우트와 요청이 영향을 받을 수 있는지 확인하세요.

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

`mex graph`를 실행하면 코드 맵을 갱신할 수 있습니다. MEX는 TypeScript, JavaScript, Python, Rust, C#을 지원합니다.

Hono와 Zod에서 이름이 고유한 정의를 표본으로 뽑아 비교한 결과, **200개 중 195개**(**97.5%**)에서 MEX가 찾은 호출 위치는 TypeScript 언어 서비스의 결과와 정확히 일치했습니다. [표본과 불일치한 다섯 사례 살펴보기](docs/testing-0.9/README.md#caller-lists)

<a name="keep-advice-current"></a>

## 지침을 최신 상태로 유지하기

팀원이 `test:unit`의 이름을 `test`로 바꿨다고 가정해 보세요. 저장해 둔 메모에는 여전히 예전 명령어가 적혀 있습니다. MEX는 `package.json`을 확인한 뒤 해당 메모의 전달을 보류하거나 에이전트에게 현재 코드를 안내할 수 있습니다.

```text
$ mex check
  withheld  [personal] Run npm run test:unit before pushing
      supporting key: package.json has no /scripts/test:unit
```

위 출력은 MEX가 메모 전달을 보류한 이유를 보여 주는 발췌본입니다. `mex check`는 모델 호출 없이 로컬에서 실행하고 결과를 저장합니다.

Hono, Fastify, Flask, Click, Novu의 과거 버전을 프로젝트마다 세 개씩 선택해 각 시점의 코드로 지침 전달을 재현했습니다.

- 오래된 지침을 검사한 경우의 **99.2%**(122/123)에서 MEX는 더 이상 유효하지 않은 원문을 전달하지 않았습니다. 89건에서는 아무 지침도 보내지 않았고 33건에서는 현재 코드를 안내했습니다.
- 유효한 지침을 검사한 경우의 **93.2%**(1,668/1,789)에서 원문 전체를 전달했습니다.

같은 항목을 여러 번 검사한 경우도 포함됩니다. 유효할 때와 유효하지 않을 때를 모두 검사한 서로 다른 지침 33개 중 19개는 모든 검사 시점에서 올바르게 처리됐습니다. [과거 버전으로 재현한 방법](docs/testing-0.9/README.md#project-guidance)

## Deep Analysis

팀의 중요한 결정이 풀 리퀘스트 댓글에만 남아 있을 때가 많습니다. Deep Analysis는 리뷰 피드백을 규칙으로 만들고, 현재 체크아웃한 코드와 대조한 뒤 각 규칙에 출처 링크를 첨부합니다.

<p align="center"><a href="docs/diagrams/readme/final/deep-analysis-overview.png"><img src="docs/diagrams/readme/final/deep-analysis-overview.png" alt="Deep Analysis가 프로젝트 이력에서 규칙을 도출하고 코드와 대조한 뒤 에이전트 세션에 전달하는 과정입니다." width="860"></a></p>

```sh
mex learn --dry-run
mex learn
mex learn --review
```

- **먼저 미리 보세요.** 모의 실행에서는 모델을 호출하지 않고 지난 18개월 동안의 자료를 출처별로 집계합니다. `mex learn`은 사용할 에이전트를 표시하고 요금제의 사용량을 소모하기 전에 승인을 요청합니다.
- **규칙을 검토하세요.** MEX는 제안된 규칙을 근거 자료 및 현재 코드와 대조합니다. 일부 규칙은 시험 적용으로 시작합니다. `mex learn --review`를 사용해 마지막 실행에서 얻은 규칙을 유지하거나 삭제하세요.
- **출처.** GitHub.com 또는 GitLab.com 원격 저장소가 필요합니다. GitHub 리뷰를 읽으려면 `gh auth login`으로 로그인하세요. GitLab에서는 로컬 변경 이력과 기여자 문서를 사용합니다. 아직 병합 요청의 토론 내용은 가져오지 않습니다.

Click 예시에서는 테스트를 통과한 뒤 Stop 검사에서 규칙이 표시됐습니다. 리뷰어는 이 규칙이 필요한 이유를 다음과 같이 설명했습니다.

> 문서와 주석은 그 자체만으로 이해할 수 있어야 합니다.
>
> — davidism, [pallets/click 리뷰 #3333](https://github.com/pallets/click/pull/3333#issuecomment-4229512514)

**같은 요청이 나온 풀 리퀘스트 다섯 건**<br>
[#3237](https://github.com/pallets/click/pull/3237#discussion_r2869482651) · [#3245](https://github.com/pallets/click/pull/3245#discussion_r3058311821) · [#3239](https://github.com/pallets/click/pull/3239#discussion_r3058361631) · [#3333](https://github.com/pallets/click/pull/3333#issuecomment-4229512514) · [#3902](https://github.com/pallets/click/pull/3902#discussion_r4443766637)<br>
이후 별도로 정리한 풀 리퀘스트 [#3905](https://github.com/pallets/click/pull/3905).

<p align="center"><a href="docs/diagrams/readme/click-same-fix-5-prs-light.png"><img src="docs/diagrams/readme/click-same-fix-5-prs-light.png" width="760" alt="Click 리뷰 다섯 건에서 문서와 주석에 이슈와 PR을 언급하지 말라고 요청했습니다. 이후 PR #3905에서 관련 내용을 정리했습니다."></a></p>

기능을 설명하기 위해 세션 두 개를 골랐습니다. 소규모 실행 기록에서 이슈 번호가 남은 경우는 MEX가 없을 때 4회 중 3회, MEX를 사용할 때 8회 중 3회였습니다. 관련 규칙이 너무 늦게 전달되거나 세션에 아예 도달하지 않을 수도 있습니다. [녹화 내용 자세히 보기](docs/testing-0.9/README.md#the-click-recording)

<a name="dashboard"></a>

## 대시보드

`mex`를 실행하면 내 컴퓨터에서 대시보드가 열립니다. **Activity**에서 세션을 선택하면 에이전트가 언제 어떤 맥락 정보를 받았는지 확인할 수 있습니다.

아래 Click 세션 예시에서 **Gave 1 rule**은 MEX가 지침을 전달한 시점을 나타냅니다. 강조된 문구가 해당 규칙이며 그 아래의 출처 링크는 PR #3333 리뷰로 연결됩니다.

<p align="center"><a href="docs/diagrams/readme/dashboard-activity-click.png"><img src="docs/diagrams/readme/dashboard-activity-click.png" alt="Click에서 Claude Code 세션을 연 Activity 상세 화면입니다. MEX가 제공한 규칙과 출처인 리뷰가 보입니다." width="760"></a></p>

<p align="center"><sub><a href="docs/diagrams/readme/dashboard-activity-click.png">원본 크기로 보기</a></sub></p>

- **Home**은 지난 7일간의 내역을 요약하고 확인이 필요한 항목을 표시합니다.
- **Knowledge**에서는 규칙과 원문을 확인하고 **Check now**로 검사를 실행할 수 있습니다. 규칙을 편집하거나 잘못된 규칙으로 표시할 수도 있습니다.
- **Settings**에서는 에이전트 연결, 백그라운드 작업, 개인정보 보호 및 제거 옵션을 관리합니다.

<a name="key-commands"></a>

## 주요 명령어

| 명령어 | 기능 |
| --- | --- |
| `mex` | 대시보드를 열거나 설정을 시작합니다. |
| `mex note "<text>"` | 이 프로젝트에 개인 메모를 저장합니다. |
| `mex recall "<query>"` | 저장된 지침을 찾습니다. |
| `mex check` | 메모를 코드와 다시 대조합니다. |
| `mex graph` | 코드 맵을 만들거나 갱신합니다. |
| `mex learn` | 승인 후 Deep Analysis를 시작합니다. |
| `mex jobs` | 실행 중인 작업을 확인합니다. |
| `mex off --for 2h` | 이 저장소에서 MEX를 두 시간 동안 일시 중지합니다. |
| `mex uninstall` | 연동을 해제하고 메모는 보존합니다. |

전체 명령어는 `mex --help`로 확인하세요.

<a name="privacy-cost-and-footprint"></a>

## 개인정보 보호, 비용 및 리소스 사용

- **로컬 저장소.** 개인 메모는 이 컴퓨터에 저장됩니다. MEX가 맥락 정보를 제공하면 에이전트가 그 내용을 받습니다. MEX 계정, API 키 또는 MCP 서버는 필요하지 않습니다.
- **에이전트 사용량.** 승인 후 Deep Analysis는 Claude Code 또는 Codex 요금제를 사용합니다. 유휴 상태에서는 7~14일마다 갱신할 수 있습니다. 한 번만 분석하려면 `mex learn --no-weekly`를 실행하세요.
- **백그라운드 검사.** 일부 자동 검사는 요금제의 사용량에 포함됩니다. 기본적으로 MEX는 최근 사용량에 가중치를 적용한 값의 3%를 기준으로 주간 사용 예산을 추산합니다. 일부 검사에는 최소 할당량이 있습니다. 이 예산은 청구 금액의 상한선이 아닙니다. 자동 작업을 일시 중지해도 수동 명령은 실행할 수 있습니다.
- **원격 측정.** 기본적으로 사용 횟수를 집계합니다. 보고서에는 임의로 생성한 설치 ID가 들어가며 코드, 파일 경로, 프롬프트, 저장소 이름은 포함되지 않습니다. 언제든지 보고서를 확인하거나 전송을 거부할 수 있습니다.

각 명령어로 자동 작업을 일시 중지하거나, 원격 측정 보고서를 확인하거나, 전송을 거부할 수 있습니다.

```sh
mex config set background.enabled off
mex telemetry inspect
mex telemetry off
```

<a name="faq"></a>

## 자주 묻는 질문

**기존 `CLAUDE.md`와 `AGENTS.md`를 그대로 사용해도 되나요?**

네. MEX는 기존 파일을 읽기만 하고 수정하지 않습니다. 대신 Git이 무시하는 자체 규칙 파일을 추가할 수 있습니다. 메모에는 코드 변경을 감지하는 검사 항목도 포함할 수 있습니다.

**프로젝트 지식을 팀과 어떻게 공유하나요?**

MEX는 Git으로 관리하는 규칙 파일과 `.mex/learned/`의 기존 메모를 읽습니다. `mex handoff`를 실행하면 `.mex/handoffs/`에 인수인계 파일이 생성됩니다. 파일을 검토하고 커밋해 팀과 공유하세요. 개인 메모는 로컬에만 남습니다. MEX 0.9에는 `mex share` 명령어가 없습니다.

**MEX를 끄려면 어떻게 하나요?**

이 저장소에서 `mex off`를 실행하세요. 연동을 제거하려면 `mex uninstall --dry-run`으로 변경 사항을 미리 보고, `mex uninstall`을 실행한 다음 `npm uninstall -g mex-agent`를 실행합니다.

<a name="upgrading-from-mex-08"></a>

## MEX 0.8에서 업그레이드하기

관련 없는 변경 사항을 먼저 저장하고 `npm install -g mex-agent`로 CLI를 업데이트한 뒤 기존 저장소에서 `mex`를 실행하세요. 마이그레이션을 적용하기 전에 미리 보기를 확인하세요.

```sh
mex upgrade
mex upgrade --diff
```

건너뛴 항목과 개인 메모를 검토한 뒤 미리 보기에 나온 리비전으로 `mex upgrade --apply --expect <revision>`을 실행하세요. 조건에 맞는 타임라인의 결정 사항은 개인 메모로 전환됩니다. 원본 이벤트 로그는 그대로 유지됩니다.

Git이 추적하는 변경 사항은 검토용 로컬 브랜치에 반영됩니다. 기본적으로 원격 저장소에 푸시하지 않습니다. 병합 전에 팀원 모두 0.9로 업데이트하세요. 0.8의 Hub, 위키 명령어, MCP 서버, Inbox, Relay는 지원이 종료되었습니다. [마이그레이션 가이드](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/COMPATIBILITY.md)

<a name="more"></a>

## 더 알아보기

[릴리스 노트](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/RELEASE_NOTES.md) · [변경 로그](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/CHANGELOG.md) · [원격 측정](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/TELEMETRY.md) · [보안](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/SECURITY.md) · [테스트 기록](docs/testing-0.9/README.md) · [Discord](https://discord.gg/FEdNsQ4Qt4) · [mexmemory.com](https://mexmemory.com) · [MIT 라이선스](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/LICENSE)
