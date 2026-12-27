<div align="center">

<h1 id="mex">
  <img src="docs/diagrams/readme/banner.svg" alt="MEX" width="560">
</h1>

**让编程智能体的记忆跟上代码的变化。**

MEX 从代码审查中学习，对照仓库中的代码核实已保存的建议，并帮助 Claude Code 和 Codex 跨文件追踪改动的影响。

[![npm](https://img.shields.io/npm/v/mex-agent.svg)](https://www.npmjs.com/package/mex-agent)
[![GitHub stars](https://img.shields.io/github/stars/mex-memory/mex?style=flat)](https://github.com/mex-memory/mex/stargazers)
[![Website](https://img.shields.io/badge/website-mexmemory.com-4f7cff)](https://mexmemory.com)
[![Discord](https://img.shields.io/badge/Discord-Join-5865F2?logo=discord&logoColor=white)](https://discord.gg/FEdNsQ4Qt4)<br>
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/LICENSE)
[![Node.js >=22.17](https://img.shields.io/badge/Node.js-%3E%3D22.17-339933?logo=node.js&logoColor=white)](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/package.json)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178c6)](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/package.json)
[![Claude Code](https://img.shields.io/badge/Claude%20Code-hooks-d97757)](#install)
[![Codex](https://img.shields.io/badge/Codex-hooks-10a37f)](#install)

[English](README.md) · **简体中文** · [繁體中文](README.zh-TW.md) · [Español](README.es.md) · [Português&nbsp;(Brasil)](README.pt-BR.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [Français](README.fr.md) · [Deutsch](README.de.md) · [Русский](README.ru.md)

[安装](#install) · [工作原理](#how-it-works) · [Deep&nbsp;Analysis](#deep-analysis) · [仪表盘](#dashboard) · [常用命令](#key-commands) · [常见问题](#faq)

</div>

<p align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce) and (prefers-color-scheme: dark)" srcset="docs/diagrams/readme/final/click-dark.png">
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/diagrams/readme/final/click-light.png">
    <source media="(prefers-color-scheme: dark)" srcset="docs/diagrams/readme/final/click-dark.gif">
    <img src="docs/diagrams/readme/final/click-light.gif" width="896" alt="在 Click 项目中，Claude 编写的测试通过了。MEX 提醒它注意一条以往的审查意见，Claude 在结束任务前从文档字符串中移除了 #3362。">
  </picture>
</p>

<p align="center">
  <strong>测试通过了。MEX 仍然发现了 Click 审查者反复指出的问题。</strong><br>
  <sub>动画根据 Click 项目中的两次 Claude Code 会话制作</sub><br>
  <sub><a href="https://cdn.jsdelivr.net/gh/mex-memory/mex@v0.9.0/docs/diagrams/readme/final/watch-both-runs.mp4">观看两次运行的对比</a> (0:24) · <a href="https://github.com/pallets/click/pull/3333#issuecomment-4229512514">阅读审查原文</a> · <a href="docs/testing-0.9/README.md">测试说明</a></sub>
</p>

Click 的一位维护者先后五次提醒贡献者，只有更新日志里才应出现议题编号。两次会话中，Claude 都在测试的文档字符串里写入了 `#3362`。未使用 MEX 时，编号保留了下来。使用 MEX 时，Claude 看到了来自 [PR #3333](https://github.com/pallets/click/pull/3333#issuecomment-4229512514) 的审查意见，移除了编号，随后重新运行了测试。

<a name="install"></a>

## 安装

需要 macOS、Linux 或 Windows，Node.js 22.17 或更高版本，以及 Claude Code 或 Codex。 [从 MEX 0.8 升级](#upgrading-from-mex-08)

```sh
npm install -g mex-agent
cd your-repo
mex
```

在仓库中运行 `mex`，然后在本地仪表盘中选择项目，开始配置。如果想在终端中配置，请运行 `mex --terminal`。请全局安装 MEX，因为通过 `npx` 临时安装的版本无法安装钩子。

**使用 Codex？** 请在命令行中输入 `/hooks`，或在应用中选择 **Review hooks**，一次性批准钩子。在你批准前，Codex 会跳过这些钩子。

配置期间，MEX 会读取项目命令、规则文件和代码结构，无需调用模型。Deep Analysis 是可选功能。即使跳过它，部分后台检查仍可能消耗智能体套餐的用量。

试着保存一条智能体经常漏掉的命令。如果项目有 `test:unit` 脚本，可以运行以下命令。

```sh
mex note "Run npm run test:unit before pushing"
mex check
mex brief --agent claude-code
```

要预览 Codex 会话的初始上下文，请改用 `mex brief --agent codex`。两个智能体都能使用同一份项目笔记。

<a name="how-it-works"></a>

## 工作原理

1. **保存或学习。** 你可以用自己的话写下笔记，也可以让 Deep Analysis 从审查意见中提炼规则。
2. **核实依据。** MEX 可以将笔记与其中提到的文件、符号或脚本关联起来，检查这些对象是否仍然存在。
3. **在会话中提供建议。** 会话启动、收到提示或智能体使用工具时，钩子都可以提供相关建议。
4. **发现遗漏的步骤。** 在智能体结束任务前，Stop 检查可以让它再检查一次，补跑跳过的测试、完成必需的 CI 步骤，或补上缺失的 changeset 等文件。

我们对每个客户端分别进行了十组配对测试。使用 MEX 时，在首次调用工具之前就收到已核实的项目命令的会话，Codex 有 **9/10**，Claude Code 有 **8/10**。未使用 MEX 时，两者一开始拿到这些命令的会话均为 **0/10**，但之后仍可自行找到。最终通过的任务数没有变化。 [查看实际会话](docs/testing-0.9/README.md#live-sessions)

### 跨文件追踪改动的影响

Hono 有两个函数都叫 [`mergePath`](https://github.com/honojs/hono/blob/676c8f80fcafc49e6e74c847a8f0d9c44cc7faee/src/utils/url.ts#L187)。如果要改动处理 URL 的辅助函数，可以查询这个具体定义的调用方，看看哪些路由和请求可能受影响。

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

运行 `mex graph` 刷新代码图谱。MEX 支持 TypeScript、JavaScript、Python、Rust 和 C#。

我们在 Hono 和 Zod 中抽取了名称唯一的定义，MEX 返回的全部调用位置与 TypeScript 语言服务完全一致的有 **195/200**（**97.5%**）。 [查看样本和五个不一致的案例](docs/testing-0.9/README.md#caller-lists)

<a name="keep-advice-current"></a>

## 让建议保持有效

假设同事把 `test:unit` 改名为 `test`，而你保存的笔记仍然写着旧命令。MEX 会检查 `package.json`，可以暂不发送这条笔记，或引导智能体查看当前代码。

```text
$ mex check
  withheld  [personal] Run npm run test:unit before pushing
      supporting key: package.json has no /scripts/test:unit
```

这段精简后的输出说明了 MEX 为什么没有发送该笔记。`mex check` 在本地运行并保存结果，无需调用模型。

我们分别选取 Hono、Fastify、Flask、Click 和 Novu 的三个历史版本，回放了各项目的指导信息。

- 对过时建议的检查中，**99.2%** 没有返回过时原文（122/123）。其中 89 次未提供任何信息，33 次引导智能体查看当前代码。
- 对仍然有效的建议的检查中，**93.2%** 返回了完整原文（1,668/1,789）。

这些检查包含对同一条目的多次观察。有 33 条不同的陈述在有效和过时两种状态下都经过测试，其中 19 条在每个检查点的处理结果都正确。 [了解回放方法](docs/testing-0.9/README.md#project-guidance)

## Deep Analysis

团队的一些关键决策只记录在拉取请求的评论里。Deep Analysis 会从审查意见中提炼规则，对照当前工作区的代码核实内容，并为每条规则附上来源链接。

<p align="center"><a href="docs/diagrams/readme/final/deep-analysis-overview.png"><img src="docs/diagrams/readme/final/deep-analysis-overview.png" alt="Deep Analysis 如何从项目历史中提炼规则，对照代码进行核实，再将其提供给智能体会话。" width="860"></a></p>

```sh
mex learn --dry-run
mex learn
mex learn --review
```

- **先预览。** 预览会统计过去 18 个月的资料来源数量，无需调用模型。`mex learn` 会显示将使用的智能体，征得你同意后才会使用套餐额度。
- **审核规则。** MEX 会对照原始证据和当前代码核实候选规则。部分规则会先进入试用期。使用 `mex learn --review` 可以保留或丢弃最近一次分析生成的规则。
- **资料来源。** 需要 GitHub.com 或 GitLab.com 上的远程仓库。要读取 GitHub 的审查意见，请先运行 `gh auth login` 登录。对于 GitLab 项目，MEX 使用本地历史和贡献者文档，暂不导入合并请求的讨论。

在 Click 示例中，测试通过后，Stop 检查才提示了这条规则。审查者曾解释过这项约定为何重要。

> 文档和注释必须让人不依赖其他资料就能读懂。
>
> — davidism, [pallets/click 的审查意见 #3333](https://github.com/pallets/click/pull/3333#issuecomment-4229512514)

**同一项要求在五个拉取请求中出现过**<br>
[#3237](https://github.com/pallets/click/pull/3237#discussion_r2869482651) · [#3245](https://github.com/pallets/click/pull/3245#discussion_r3058311821) · [#3239](https://github.com/pallets/click/pull/3239#discussion_r3058361631) · [#3333](https://github.com/pallets/click/pull/3333#issuecomment-4229512514) · [#3902](https://github.com/pallets/click/pull/3902#discussion_r4443766637)<br>
随后另有一次专门的清理，见 [#3905](https://github.com/pallets/click/pull/3905)。

<p align="center"><a href="docs/diagrams/readme/click-same-fix-5-prs-light.png"><img src="docs/diagrams/readme/click-same-fix-5-prs-light.png" width="760" alt="Click 的五次审查要求贡献者避免在文档和注释中引用议题和 PR。之后的 PR #3905 专门清理了这些引用。"></a></p>

我们选取了两次会话演示此功能。在这组小规模测试中，未使用 MEX 时有 3/4 的运行保留了议题编号，使用 MEX 时有 3/8。相关规则可能来得太晚，也可能根本没有传入会话。 [关于这段录像](docs/testing-0.9/README.md#the-click-recording)

<a name="dashboard"></a>

## 仪表盘

运行 `mex` 在本机打开仪表盘。在 **Activity** 中选择一次会话，即可查看智能体何时收到了哪些上下文。

在下图的 Click 会话中，**Gave 1 rule** 标明 MEX 提供了一条规则。高亮文字是规则内容，下面的来源链接指向 PR #3333 的审查意见。

<p align="center"><a href="docs/diagrams/readme/dashboard-activity-click.png"><img src="docs/diagrams/readme/dashboard-activity-click.png" alt="Click 项目中一次 Claude Code 会话的 Activity 详情，显示 MEX 提供的规则及其来源审查意见。" width="760"></a></p>

<p align="center"><sub><a href="docs/diagrams/readme/dashboard-activity-click.png">查看原图</a></sub></p>

- **Home** 汇总过去七天的情况，突出显示需要你关注的事项。
- 在 **Knowledge** 中，你可以查看规则、打开来源、运行 **Check now**、编辑规则或将其标记为错误。
- 在 **Settings** 中，可以管理智能体连接、后台任务、隐私和卸载选项。

<a name="key-commands"></a>

## 常用命令

| 命令 | 用途 |
| --- | --- |
| `mex` | 打开仪表盘或开始配置。 |
| `mex note "<text>"` | 为此项目保存一条个人笔记。 |
| `mex recall "<query>"` | 查找已保存的建议。 |
| `mex check` | 对照代码重新检查笔记。 |
| `mex graph` | 构建或刷新代码图谱。 |
| `mex learn` | 经你批准后启动 Deep Analysis。 |
| `mex jobs` | 查看正在运行的任务。 |
| `mex off --for 2h` | 在此仓库中暂停 MEX 两小时。 |
| `mex uninstall` | 移除集成并保留笔记。 |

运行 `mex --help` 查看全部命令。

<a name="privacy-cost-and-footprint"></a>

## 隐私、费用与资源占用

- **本地存储。** 个人笔记保存在本机。MEX 提供的上下文会传给你的智能体。使用 MEX 无需注册账号、申请 API 密钥或搭建 MCP 服务器。
- **智能体用量。** 经你批准后，Deep Analysis 会使用 Claude Code 或 Codex 的套餐额度。空闲时可每隔 7–14 天刷新一次。如果只想分析一次，请运行 `mex learn --no-weekly`。
- **后台检查。** 部分自动检查会使用套餐额度。默认情况下，MEX 会按近期加权用量的 3% 估算每周预算。部分检查设有最低额度。这项预算不会限制账单金额。你可以暂停自动任务，同时继续手动运行命令。
- **遥测。** 默认启用使用次数统计。报告采用随机生成的安装 ID，不包含代码、文件路径、提示词或仓库名称。你可以随时检查报告或关闭遥测。

使用相应命令暂停自动任务、查看遥测报告或关闭遥测。

```sh
mex config set background.enabled off
mex telemetry inspect
mex telemetry off
```

<a name="faq"></a>

## 常见问题

**能保留现有的 `CLAUDE.md` 和 `AGENTS.md` 吗？**

可以。MEX 会读取这些文件，保留原有内容。它可以添加自己的规则文件，Git 会忽略这些文件。笔记也可以包含用于检测代码变化的检查项。

**如何与团队共享知识？**

MEX 会读取 Git 跟踪的规则文件和 `.mex/learned/` 中的现有笔记。运行 `mex handoff` 可在 `.mex/handoffs/` 下生成交接文档，审核并提交后即可共享。个人笔记保留在本机。MEX 0.9 没有 `mex share` 命令。

**如何关闭 MEX？**

运行 `mex off` 可在此仓库中关闭 MEX。若要移除集成，请先运行 `mex uninstall --dry-run` 预览变更，再依次运行 `mex uninstall` 和 `npm uninstall -g mex-agent`。

<a name="upgrading-from-mex-08"></a>

## 从 MEX 0.8 升级

先保存无关的改动，用 `npm install -g mex-agent` 更新 CLI，然后在现有仓库中运行 `mex`。应用迁移前请先预览。

```sh
mex upgrade
mex upgrade --diff
```

检查跳过的条目和个人笔记，然后将预览中的修订版本号代入 `mex upgrade --apply --expect <revision>` 并运行。符合条件的时间线决策会转为个人笔记。原始事件日志保持不变。

受 Git 跟踪的变更会提交到本地审查分支，默认不会推送。合并前，请让所有成员都升级到 0.9。0.8 中的 Hub、wiki 命令、MCP 服务器、Inbox 和 Relay 均已停用。 [迁移指南](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/COMPATIBILITY.md)

<a name="more"></a>

## 更多信息

[发行说明](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/RELEASE_NOTES.md) · [更新日志](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/CHANGELOG.md) · [遥测](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/TELEMETRY.md) · [安全](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/SECURITY.md) · [测试说明](docs/testing-0.9/README.md) · [Discord](https://discord.gg/FEdNsQ4Qt4) · [mexmemory.com](https://mexmemory.com) · [MIT 许可证](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/LICENSE)
