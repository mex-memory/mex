<div align="center">

<h1 id="mex">
  <img src="docs/diagrams/readme/banner.svg" alt="MEX" width="560">
</h1>

**讓程式設計代理的記憶跟得上程式碼的變化。**

MEX 從程式碼審查中學習，比對儲存庫中的程式碼來驗證已儲存的建議，並協助 Claude Code 和 Codex 跨檔案追蹤變更的影響。

[![npm](https://img.shields.io/npm/v/mex-agent.svg)](https://www.npmjs.com/package/mex-agent)
[![GitHub stars](https://img.shields.io/github/stars/mex-memory/mex?style=flat)](https://github.com/mex-memory/mex/stargazers)
[![Website](https://img.shields.io/badge/website-mexmemory.com-4f7cff)](https://mexmemory.com)
[![Discord](https://img.shields.io/badge/Discord-Join-5865F2?logo=discord&logoColor=white)](https://discord.gg/FEdNsQ4Qt4)<br>
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/LICENSE)
[![Node.js >=22.17](https://img.shields.io/badge/Node.js-%3E%3D22.17-339933?logo=node.js&logoColor=white)](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/package.json)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178c6)](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/package.json)
[![Claude Code](https://img.shields.io/badge/Claude%20Code-hooks-d97757)](#install)
[![Codex](https://img.shields.io/badge/Codex-hooks-10a37f)](#install)

[English](README.md) · [简体中文](README.zh-CN.md) · **繁體中文** · [Español](README.es.md) · [Português&nbsp;(Brasil)](README.pt-BR.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [Français](README.fr.md) · [Deutsch](README.de.md) · [Русский](README.ru.md)

[安裝](#install) · [運作方式](#how-it-works) · [Deep&nbsp;Analysis](#deep-analysis) · [儀表板](#dashboard) · [常用指令](#key-commands) · [常見問題](#faq)

</div>

<p align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce) and (prefers-color-scheme: dark)" srcset="docs/diagrams/readme/final/click-dark.png">
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/diagrams/readme/final/click-light.png">
    <source media="(prefers-color-scheme: dark)" srcset="docs/diagrams/readme/final/click-dark.gif">
    <img src="docs/diagrams/readme/final/click-light.gif" width="896" alt="在 Click 專案中，Claude 撰寫的測試通過了。MEX 提醒它先前的一則審查意見，Claude 在結束工作前從說明字串移除了 #3362。">
  </picture>
</p>

<p align="center">
  <strong>測試都通過了，MEX 仍發現了 Click 審查者一再指出的問題。</strong><br>
  <sub>動畫取材自 Click 專案中的兩次 Claude Code 工作階段</sub><br>
  <sub><a href="https://cdn.jsdelivr.net/gh/mex-memory/mex@v0.9.0/docs/diagrams/readme/final/watch-both-runs.mp4">觀看兩次執行的對照影片</a> (0:24) · <a href="https://github.com/pallets/click/pull/3333#issuecomment-4229512514">閱讀審查原文</a> · <a href="docs/testing-0.9/README.md">測試說明</a></sub>
</p>

Click 的一位維護者曾五次提醒貢獻者，議題編號只應出現在變更日誌。兩次工作階段中，Claude 都在測試的說明字串寫入了 `#3362`。未使用 MEX 時，編號留了下來。使用 MEX 時，Claude 讀到 [PR #3333](https://github.com/pallets/click/pull/3333#issuecomment-4229512514) 的審查意見，移除編號後重新執行測試。

<a name="install"></a>

## 安裝

需要 macOS、Linux 或 Windows，Node.js 22.17 或更新版本，以及 Claude Code 或 Codex。 [從 MEX 0.8 升級](#upgrading-from-mex-08)

```sh
npm install -g mex-agent
cd your-repo
mex
```

在儲存庫中執行 `mex`，然後在本機儀表板選取專案並開始設定。若想在終端機設定，請執行 `mex --terminal`。請全域安裝 MEX，因為透過 `npx` 暫時安裝的版本無法安裝掛鉤。

**使用 Codex？** 請在命令列介面輸入 `/hooks`，或在應用程式選取 **Review hooks**，核准掛鉤一次即可。核准前，Codex 會略過這些掛鉤。

設定時，MEX 會讀取專案指令、規則檔與程式碼結構，無須呼叫模型。Deep Analysis 是選用功能。即使略過這個步驟，部分背景檢查仍可能使用代理訂閱方案的額度。

試著儲存一條代理經常漏掉的指令。如果專案有 `test:unit` 腳本，可以執行以下指令。

```sh
mex note "Run npm run test:unit before pushing"
mex check
mex brief --agent claude-code
```

若要預覽 Codex 工作階段的初始內容，請改用 `mex brief --agent codex`。兩個代理都能使用同一份專案筆記。

<a name="how-it-works"></a>

## 運作方式

1. **儲存或學習。** 你可以用自己的話寫筆記，也可以讓 Deep Analysis 從審查意見中整理出規則。
2. **確認依據。** MEX 可以將筆記連結到其中提及的檔案、符號或腳本，並檢查這些項目是否仍然存在。
3. **在工作階段中提供建議。** 工作階段啟動、收到提示或代理使用工具時，掛鉤都可以提供相關建議。
4. **找出遺漏的步驟。** 在代理結束工作前，Stop 檢查可以請它再確認一次，補跑略過的測試、完成必要的 CI 步驟，或補上缺少的 changeset 等檔案。

我們為每種用戶端各做了十組配對測試。使用 MEX 時，在首次呼叫工具前就收到已驗證專案指令的工作階段，Codex 有 **9/10**，Claude Code 有 **8/10**。未使用 MEX 時，兩者一開始就拿到這些指令的工作階段均為 **0/10**，但之後仍能自行找到。最終通過的任務數相同。 [查看實際工作階段](docs/testing-0.9/README.md#live-sessions)

### 跨檔案追蹤變更的影響

Hono 有兩個函式都叫 [`mergePath`](https://github.com/honojs/hono/blob/676c8f80fcafc49e6e74c847a8f0d9c44cc7faee/src/utils/url.ts#L187)。如果要修改處理 URL 的輔助函式，可以查詢哪些地方呼叫了這個特定的定義，看看哪些路由和請求可能受到影響。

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

執行 `mex graph` 更新程式碼圖譜。MEX 支援 TypeScript、JavaScript、Python、Rust 和 C#。

我們在 Hono 和 Zod 中抽樣檢查名稱不重複的定義，MEX 找出的所有呼叫位置與 TypeScript 語言服務完全一致的有 **195/200**（**97.5%**）。 [查看樣本與五個不一致的案例](docs/testing-0.9/README.md#caller-lists)

<a name="keep-advice-current"></a>

## 讓建議保持有效

假設同事將 `test:unit` 重新命名為 `test`，你儲存的筆記卻仍指向舊指令。MEX 會檢查 `package.json`，可以暫不傳送該筆記，或引導代理查看目前的程式碼。

```text
$ mex check
  withheld  [personal] Run npm run test:unit before pushing
      supporting key: package.json has no /scripts/test:unit
```

這段精簡的輸出說明了 MEX 為什麼沒有傳送該筆記。`mex check` 在本機執行並儲存結果，無須呼叫模型。

我們分別選取 Hono、Fastify、Flask、Click 和 Novu 的三個歷史版本，重播各專案的指引。

- 針對過時建議的檢查中，**99.2%** 未傳回過時原文（122/123）。其中 89 次未提供任何資訊，33 次引導代理查看目前的程式碼。
- 針對仍然有效的建議的檢查中，**93.2%** 傳回了完整原文（1,668/1,789）。

這些檢查包括對同一項目的多次觀察。有 33 項不同的陳述在有效和過時兩種狀態下都經過測試，其中 19 項在每個檢查點的處理結果都正確。 [了解重播方式](docs/testing-0.9/README.md#project-guidance)

## Deep Analysis

團隊的重要決策有時只記錄在提取要求的討論中。Deep Analysis 會將審查意見整理成規則，比對目前工作目錄中的程式碼以驗證規則，並為每條規則附上來源連結。

<p align="center"><a href="docs/diagrams/readme/final/deep-analysis-overview.png"><img src="docs/diagrams/readme/final/deep-analysis-overview.png" alt="Deep Analysis 如何從專案歷史紀錄整理出規則、比對程式碼以驗證規則，再將規則提供給代理的工作階段。" width="860"></a></p>

```sh
mex learn --dry-run
mex learn
mex learn --review
```

- **先預覽。** 預覽會統計過去 18 個月的資料來源數量，無須呼叫模型。`mex learn` 會顯示將使用的代理，經你核准後才會使用訂閱方案的額度。
- **審核規則。** MEX 會根據原始證據和目前的程式碼驗證候選規則。有些規則會先進入試用期。使用 `mex learn --review` 可以保留或捨棄最近一次分析產生的規則。
- **資料來源。** 需要 GitHub.com 或 GitLab.com 上的遠端儲存庫。若要讀取 GitHub 的審查意見，請先執行 `gh auth login` 登入。在 GitLab 專案中，MEX 使用本機歷史紀錄與貢獻者文件，目前尚未匯入合併請求的討論。

在 Click 範例中，測試通過後，Stop 檢查才提示了這條規則。審查者曾說明這項慣例為何重要。

> 文件與註解必須讓人無須參照其他資料就能讀懂。
>
> — davidism, [pallets/click 的審查意見 #3333](https://github.com/pallets/click/pull/3333#issuecomment-4229512514)

**五個提取要求都出現了相同的建議**<br>
[#3237](https://github.com/pallets/click/pull/3237#discussion_r2869482651) · [#3245](https://github.com/pallets/click/pull/3245#discussion_r3058311821) · [#3239](https://github.com/pallets/click/pull/3239#discussion_r3058361631) · [#3333](https://github.com/pallets/click/pull/3333#issuecomment-4229512514) · [#3902](https://github.com/pallets/click/pull/3902#discussion_r4443766637)<br>
後來另有一次專門的清理，詳見 [#3905](https://github.com/pallets/click/pull/3905)。

<p align="center"><a href="docs/diagrams/readme/click-same-fix-5-prs-light.png"><img src="docs/diagrams/readme/click-same-fix-5-prs-light.png" width="760" alt="Click 的五次審查要求貢獻者避免在文件和註解中引用議題和 PR。之後的 PR #3905 專門清理了這些引用。"></a></p>

我們選了兩次工作階段示範這項功能。在這組小規模測試中，未使用 MEX 時有 3/4 的執行結果保留了議題編號，使用 MEX 時有 3/8。相關規則可能來得太晚，也可能始終未送達工作階段。 [關於這段錄影](docs/testing-0.9/README.md#the-click-recording)

<a name="dashboard"></a>

## 儀表板

執行 `mex` 在本機開啟儀表板。在 **Activity** 選取工作階段，即可查看代理在何時收到了哪些相關資訊。

在下方的 Click 工作階段示意圖中，**Gave 1 rule** 表示 MEX 提供了一條規則。醒目標示的文字就是規則內容，下方的來源連結指向 PR #3333 的審查意見。

<p align="center"><a href="docs/diagrams/readme/dashboard-activity-click.png"><img src="docs/diagrams/readme/dashboard-activity-click.png" alt="Click 專案中一次 Claude Code 工作階段的 Activity 詳細資料，顯示 MEX 提供的規則及其來源審查意見。" width="760"></a></p>

<p align="center"><sub><a href="docs/diagrams/readme/dashboard-activity-click.png">查看原圖</a></sub></p>

- **Home** 彙整過去七天的情況，並標示需要你留意的事項。
- 在 **Knowledge** 中，你可以檢視規則、開啟來源、執行 **Check now**、編輯規則或將其標記為錯誤。
- 在 **Settings** 中，可以管理代理連線、背景工作、隱私與解除安裝選項。

<a name="key-commands"></a>

## 常用指令

| 指令 | 用途 |
| --- | --- |
| `mex` | 開啟儀表板或開始設定。 |
| `mex note "<text>"` | 為此專案儲存一則個人筆記。 |
| `mex recall "<query>"` | 搜尋已儲存的建議。 |
| `mex check` | 比對程式碼，重新檢查筆記。 |
| `mex graph` | 建立或更新程式碼圖譜。 |
| `mex learn` | 經你核准後啟動 Deep Analysis。 |
| `mex jobs` | 查看執行中的工作。 |
| `mex off --for 2h` | 在此儲存庫中暫停 MEX 兩小時。 |
| `mex uninstall` | 移除整合並保留筆記。 |

執行 `mex --help` 查看所有指令。

<a name="privacy-cost-and-footprint"></a>

## 隱私、費用與資源使用

- **本機儲存。** 個人筆記保存在本機。MEX 提供的相關資訊會傳給你的代理。使用 MEX 無須註冊帳號、申請 API 金鑰或架設 MCP 伺服器。
- **代理用量。** 經你核准後，Deep Analysis 會使用 Claude Code 或 Codex 訂閱方案的額度。閒置時可每隔 7–14 天更新一次。若只想分析一次，請執行 `mex learn --no-weekly`。
- **背景檢查。** 部分自動檢查會使用訂閱方案的額度。依預設，MEX 會以近期加權用量的 3% 估算每週預算。部分檢查設有最低額度。這項預算不會限制帳單金額。你可以暫停自動工作，同時繼續手動執行指令。
- **遙測。** 預設會統計使用次數。報告採用隨機產生的安裝識別碼，不含程式碼、檔案路徑、提示詞或儲存庫名稱。你可以隨時檢視報告或關閉遙測。

使用對應的指令暫停自動工作、檢視遙測報告或關閉遙測。

```sh
mex config set background.enabled off
mex telemetry inspect
mex telemetry off
```

<a name="faq"></a>

## 常見問題

**可以保留現有的 `CLAUDE.md` 和 `AGENTS.md` 嗎？**

可以。MEX 會讀取這些檔案，並保留原有內容。它可以新增自己的規則檔，Git 會忽略這些檔案。筆記也可以包含能偵測程式碼變更的檢查項目。

**如何與團隊分享知識？**

MEX 會讀取 Git 追蹤的規則檔和 `.mex/learned/` 中的現有筆記。執行 `mex handoff` 可在 `.mex/handoffs/` 下建立交接文件，檢閱並提交後即可分享。個人筆記保留在本機。MEX 0.9 沒有 `mex share` 指令。

**如何停用 MEX？**

執行 `mex off` 可在此儲存庫中停用 MEX。若要移除整合，請先執行 `mex uninstall --dry-run` 預覽變更，再依序執行 `mex uninstall` 和 `npm uninstall -g mex-agent`。

<a name="upgrading-from-mex-08"></a>

## 從 MEX 0.8 升級

先儲存不相關的變更，使用 `npm install -g mex-agent` 更新 CLI，再到現有儲存庫執行 `mex`。套用移轉前請先預覽。

```sh
mex upgrade
mex upgrade --diff
```

檢查略過的項目和個人筆記，然後將預覽中的修訂版本代入 `mex upgrade --apply --expect <revision>` 並執行。符合條件的時間軸決策會轉為個人筆記。原始事件紀錄維持不變。

Git 追蹤的變更會提交至本機審查分支，預設不會推送。合併前，請讓所有成員都升級至 0.9。0.8 的 Hub、wiki 指令、MCP 伺服器、Inbox 和 Relay 均已停用。 [移轉指南](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/COMPATIBILITY.md)

<a name="more"></a>

## 更多資訊

[版本資訊](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/RELEASE_NOTES.md) · [變更日誌](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/CHANGELOG.md) · [遙測](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/TELEMETRY.md) · [安全性](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/SECURITY.md) · [測試說明](docs/testing-0.9/README.md) · [Discord](https://discord.gg/FEdNsQ4Qt4) · [mexmemory.com](https://mexmemory.com) · [MIT 授權條款](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/LICENSE)
