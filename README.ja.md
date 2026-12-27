<div align="center">

<h1 id="mex">
  <img src="docs/diagrams/readme/banner.svg" alt="MEX" width="560">
</h1>

**コードの変化に合わせて、コーディングエージェントの記憶も更新。**

MEX はコードレビューから学び、保存した指針をリポジトリの現状と照らし合わせます。Claude Code と Codex がファイルをまたいで変更の影響を追うのにも役立ちます。

[![npm](https://img.shields.io/npm/v/mex-agent.svg)](https://www.npmjs.com/package/mex-agent)
[![GitHub stars](https://img.shields.io/github/stars/mex-memory/mex?style=flat)](https://github.com/mex-memory/mex/stargazers)
[![Website](https://img.shields.io/badge/website-mexmemory.com-4f7cff)](https://mexmemory.com)
[![Discord](https://img.shields.io/badge/Discord-Join-5865F2?logo=discord&logoColor=white)](https://discord.gg/FEdNsQ4Qt4)<br>
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/LICENSE)
[![Node.js >=22.17](https://img.shields.io/badge/Node.js-%3E%3D22.17-339933?logo=node.js&logoColor=white)](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/package.json)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178c6)](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/package.json)
[![Claude Code](https://img.shields.io/badge/Claude%20Code-hooks-d97757)](#install)
[![Codex](https://img.shields.io/badge/Codex-hooks-10a37f)](#install)

[English](README.md) · [简体中文](README.zh-CN.md) · [繁體中文](README.zh-TW.md) · [Español](README.es.md) · [Português&nbsp;(Brasil)](README.pt-BR.md) · **日本語** · [한국어](README.ko.md) · [Français](README.fr.md) · [Deutsch](README.de.md) · [Русский](README.ru.md)

[インストール](#install) · [仕組み](#how-it-works) · [Deep&nbsp;Analysis](#deep-analysis) · [ダッシュボード](#dashboard) · [主なコマンド](#key-commands) · [よくある質問](#faq)

</div>

<p align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce) and (prefers-color-scheme: dark)" srcset="docs/diagrams/readme/final/click-dark.png">
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/diagrams/readme/final/click-light.png">
    <source media="(prefers-color-scheme: dark)" srcset="docs/diagrams/readme/final/click-dark.gif">
    <img src="docs/diagrams/readme/final/click-light.gif" width="896" alt="Click で Claude が書いたテストは合格しました。MEX が過去のレビューを示すと、Claude は作業を終える前に docstring から #3362 を削除しました。">
  </picture>
</p>

<p align="center">
  <strong>テストは合格。それでも、Click のレビュアーが何度も指摘してきた問題を MEX が見つけました。</strong><br>
  <sub>Click での二つの Claude Code セッションを基にしたアニメーション</sub><br>
  <sub><a href="https://cdn.jsdelivr.net/gh/mex-memory/mex@v0.9.0/docs/diagrams/readme/final/watch-both-runs.mp4">両方の実行を見比べる</a> (0:24) · <a href="https://github.com/pallets/click/pull/3333#issuecomment-4229512514">レビュー原文を読む</a> · <a href="docs/testing-0.9/README.md">検証の詳細</a></sub>
</p>

Click のメンテナーは、Issue 番号は変更履歴にだけ記載するよう、これまでに五度依頼していました。どちらのセッションでも、Claude はテストの docstring に `#3362` と書きました。MEX なしでは番号が残りました。MEX を使ったセッションでは、Claude が [PR #3333](https://github.com/pallets/click/pull/3333#issuecomment-4229512514) の指摘を読み、番号を削除してテストを再実行しました。

<a name="install"></a>

## インストール

macOS、Linux、Windows のいずれかに、Node.js 22.17 以降と Claude Code または Codex が必要です。 [MEX 0.8 からのアップグレード](#upgrading-from-mex-08)

```sh
npm install -g mex-agent
cd your-repo
mex
```

リポジトリで `mex` を実行し、ローカルのダッシュボードでプロジェクトを選んでセットアップを開始します。ターミナルで設定する場合は `mex --terminal` を実行します。`npx` による一時インストールではフックを登録できないため、MEX はグローバルにインストールしてください。

**Codex をお使いの場合** CLI の `/hooks` またはアプリの **Review hooks** で、初回にフックを承認してください。承認するまで、Codex はフックを実行しません。

セットアップ時はモデルを呼び出さずに、コマンド、ルールファイル、コードの構造を読み取ります。Deep Analysis は任意です。スキップしても、一部のバックグラウンドチェックでエージェントの契約プランを利用することがあります。

エージェントがよく実行し忘れるコマンドを保存してみましょう。`test:unit` スクリプトのあるプロジェクトでは、次のように実行します。

```sh
mex note "Run npm run test:unit before pushing"
mex check
mex brief --agent claude-code
```

Codex のセッション開始時の情報を確認するには、代わりに `mex brief --agent codex` を使います。どちらのエージェントでも同じプロジェクトメモを利用できます。

<a name="how-it-works"></a>

## 仕組み

1. **保存または学習。** 自分の言葉でメモを書くか、Deep Analysis でレビューから指針を抽出します。
2. **根拠を確認。** MEX はメモを、そこに書かれたファイル、シンボル、スクリプトに関連付け、今も存在するかを確認できます。
3. **セッションに指針を提供。** セッション開始時、プロンプトの送信時、エージェントがツールを使うときに、フックを通じて関連する指針を渡せます。
4. **作業の漏れを確認。** エージェントが作業を終える前に、Stop チェックで、未実行のテストや必須の CI 手順、changeset などの不足ファイルへの対応をもう一度促すことができます。

クライアントごとに十件のタスクを選び、MEX の有無で比較しました。MEX を使った場合、最初のツール呼び出し前に検証済みのプロジェクトコマンドを受け取ったセッションは、Codex が **9/10**、Claude Code が **8/10** でした。MEX なしで開始時にコマンドを受け取ったセッションはどちらも **0/10** でしたが、その後に自力で見つけることはできました。最終的な合格数は変わりませんでした。 [実際のセッションの検証結果を見る](docs/testing-0.9/README.md#live-sessions)

### ファイルをまたいで変更の影響を追う

Hono には [`mergePath`](https://github.com/honojs/hono/blob/676c8f80fcafc49e6e74c847a8f0d9c44cc7faee/src/utils/url.ts#L187) という関数が二つあります。URL 用のヘルパーを変更するなら、その定義を指定して呼び出し元を調べると、影響を受けそうなルートやリクエストがわかります。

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

`mex graph` を実行するとコードマップを更新できます。MEX は TypeScript、JavaScript、Python、Rust、C# に対応しています。

Hono と Zod から名前が一意な定義を抽出して調べたところ、MEX が返した呼び出し位置の一覧は **195/200** 件（**97.5%**）で TypeScript 言語サービスの結果と完全に一致しました。 [調査対象と一致しなかった五件を見る](docs/testing-0.9/README.md#caller-lists)

<a name="keep-advice-current"></a>

## 指針を最新の状態に保つ

チームの誰かが `test:unit` を `test` に改名しても、保存済みのメモには古いコマンドが残っています。MEX は `package.json` を確認し、そのメモの送信を見送るか、エージェントに現在のコードを参照するよう促すことができます。

```text
$ mex check
  withheld  [personal] Run npm run test:unit before pushing
      supporting key: package.json has no /scripts/test:unit
```

上の出力例は、MEX がメモの送信を見送った理由を示す抜粋です。`mex check` はモデルを呼び出さずにローカルで実行し、結果を保存します。

Hono、Fastify、Flask、Click、Novu の各プロジェクトで、過去の三つのリビジョンを使って指針の提供を再現しました。

- 古くなった指針を調べたケースの **99.2%**（122/123）で、古い文面は返されませんでした。うち 89 件では何も提示せず、33 件では現在のコードを案内しました。
- 有効な指針を調べたケースの **93.2%**（1,668/1,789）で、全文を返しました。

同じ項目に対する複数回の確認も含みます。有効な状態と古くなった状態の両方で検証した 33 項目のうち、すべての確認時点で正しく処理できたのは 19 項目でした。 [再現方法を見る](docs/testing-0.9/README.md#project-guidance)

## Deep Analysis

チームの重要な決定がプルリクエストのコメントにしか残っていないことがあります。Deep Analysis はレビューの指摘をルールにまとめ、手元のコードに照らして確かめたうえで、各ルールに出典へのリンクを付けます。

<p align="center"><a href="docs/diagrams/readme/final/deep-analysis-overview.png"><img src="docs/diagrams/readme/final/deep-analysis-overview.png" alt="Deep Analysis がプロジェクトの履歴からルールを抽出し、コードと照合してエージェントのセッションに渡すまでの流れ。" width="860"></a></p>

```sh
mex learn --dry-run
mex learn
mex learn --review
```

- **まずプレビュー。** ドライランではモデルを呼び出さず、過去 18 か月の情報源を集計します。`mex learn` は使用するエージェントを表示し、契約プランを利用する前に承認を求めます。
- **ルールを確認。** MEX は候補となるルールを根拠資料や現在のコードと照合します。一部のルールは試用から始まります。`mex learn --review` で直近の分析結果から残すルールと削除するルールを選べます。
- **情報源。** GitHub.com または GitLab.com のリモートリポジトリが必要です。GitHub のレビューを読み取るには `gh auth login` でログインします。GitLab の場合はローカルの履歴とコントリビューター向けの文書を使用します。マージリクエストの議論はまだ取り込めません。

Click の例では、テストの合格後に Stop チェックがルールを提示しました。レビュアーは、このルールがなぜ重要かを次のように説明していました。

> ドキュメントとコメントは、それだけで意味が通じるように書く必要があります。
>
> — davidism, [pallets/click でのレビュー #3333](https://github.com/pallets/click/pull/3333#issuecomment-4229512514)

**同じ依頼があった五件のプルリクエスト**<br>
[#3237](https://github.com/pallets/click/pull/3237#discussion_r2869482651) · [#3245](https://github.com/pallets/click/pull/3245#discussion_r3058311821) · [#3239](https://github.com/pallets/click/pull/3239#discussion_r3058361631) · [#3333](https://github.com/pallets/click/pull/3333#issuecomment-4229512514) · [#3902](https://github.com/pallets/click/pull/3902#discussion_r4443766637)<br>
その後の一括修正 [#3905](https://github.com/pallets/click/pull/3905)。

<p align="center"><a href="docs/diagrams/readme/click-same-fix-5-prs-light.png"><img src="docs/diagrams/readme/click-same-fix-5-prs-light.png" width="760" alt="ドキュメントやコメントに Issue や PR への参照を残さないよう求めた Click の五件のレビューと、その後の修正 PR #3905。"></a></p>

説明用に二つのセッションを選びました。今回の小規模な検証で Issue 番号が残った割合は、MEX なしで 3/4、MEX ありで 3/8 でした。関連するルールが届くのが遅かったり、セッションにまったく届かなかったりすることもあります。 [録画について](docs/testing-0.9/README.md#the-click-recording)

<a name="dashboard"></a>

## ダッシュボード

`mex` を実行すると、お使いのコンピューターでダッシュボードが開きます。**Activity** でセッションを選ぶと、エージェントがいつ、どのようなコンテキストを受け取ったかを確認できます。

下の Click セッションの図で、**Gave 1 rule** は MEX がルールを一つ渡したことを示します。強調されている文章がそのルールで、下の出典リンクから PR #3333 のレビューを開けます。

<p align="center"><a href="docs/diagrams/readme/dashboard-activity-click.png"><img src="docs/diagrams/readme/dashboard-activity-click.png" alt="Click での Claude Code セッションの Activity 詳細。MEX が渡したルールと、その出典となったレビューを表示しています。" width="760"></a></p>

<p align="center"><sub><a href="docs/diagrams/readme/dashboard-activity-click.png">原寸で見る</a></sub></p>

- **Home** は過去一週間の状況をまとめ、対応が必要な項目を表示します。
- **Knowledge** ではルールの内容や出典を確認し、**Check now** で再検証できます。ルールを編集したり、誤りのマークを付けたりすることもできます。
- **Settings** でエージェントの接続、バックグラウンド処理、プライバシー、アンインストールの設定を管理します。

<a name="key-commands"></a>

## 主なコマンド

| コマンド | 機能 |
| --- | --- |
| `mex` | ダッシュボードを開くか、セットアップを開始します。 |
| `mex note "<text>"` | このプロジェクトの個人用メモを保存します。 |
| `mex recall "<query>"` | 保存した指針を検索します。 |
| `mex check` | メモをコードと再照合します。 |
| `mex graph` | コードマップを作成または更新します。 |
| `mex learn` | 承認後に Deep Analysis を開始します。 |
| `mex jobs` | 実行中のジョブを表示します。 |
| `mex off --for 2h` | このリポジトリで MEX を二時間停止します。 |
| `mex uninstall` | メモを残して連携を解除します。 |

コマンドの一覧は `mex --help` で確認できます。

<a name="privacy-cost-and-footprint"></a>

## プライバシー、費用、リソース使用量

- **ローカル保存。** 個人用メモはこのコンピューターに保存されます。MEX がコンテキストを提供すると、その内容がエージェントに渡ります。MEX 用のアカウント、API キー、MCP サーバーは不要です。
- **エージェントの利用。** Deep Analysis は承認後に Claude Code または Codex の契約プランを使用します。アイドル時に 7–14 日間隔で再分析できます。今回限りの分析には `mex learn --no-weekly` を使います。
- **バックグラウンドチェック。** 一部の自動チェックは契約プランを利用します。既定では、MEX は直近の使用量に重み付けした値の 3% を目安に、1 週間の予算を見積もります。一部のチェックには最低利用枠が設定されています。この予算で請求額に上限が設けられることはありません。自動処理を一時停止しても、手動でコマンドを実行できます。
- **テレメトリ。** 使用回数の集計は既定で有効です。レポートはランダムに生成したインストール ID を使い、コード、ファイルパス、プロンプト、リポジトリ名は含めません。内容の確認や送信の停止はいつでも可能です。

自動処理の一時停止、テレメトリの確認、送信の停止には、それぞれ該当するコマンドを使います。

```sh
mex config set background.enabled off
mex telemetry inspect
mex telemetry off
```

<a name="faq"></a>

## よくある質問

**既存の `CLAUDE.md` と `AGENTS.md` はそのまま使えますか？**

はい。MEX は内容を読み取りますが、変更はしません。必要に応じて、Git の追跡対象外となる独自のルールファイルを追加できます。メモにチェックを組み込んでコードの変更を検知することもできます。

**チームで知識を共有するには？**

MEX は Git の追跡対象になっているルールファイルと、`.mex/learned/` にある既存のメモを読み取ります。`mex handoff` を実行すると `.mex/handoffs/` に引き継ぎ文書を作成できます。内容を確認してコミットすれば共有できます。個人用メモはローカルに残ります。MEX 0.9 に `mex share` コマンドはありません。

**無効にするには？**

このリポジトリで `mex off` を実行します。連携を解除するには、まず `mex uninstall --dry-run` で変更内容を確認し、`mex uninstall`、`npm uninstall -g mex-agent` の順に実行します。

<a name="upgrading-from-mex-08"></a>

## MEX 0.8 からのアップグレード

無関係な変更を保存し、`npm install -g mex-agent` で CLI を更新してから、既存のリポジトリで `mex` を実行します。移行を適用する前にプレビューを確認してください。

```sh
mex upgrade
mex upgrade --diff
```

スキップされた項目と個人用メモを確認し、プレビューに表示されたリビジョンを `mex upgrade --apply --expect <revision>` に指定して実行します。対象となるタイムライン上の決定事項は個人用メモになります。元のイベントログはそのまま残ります。

Git が追跡するファイルの変更は、ローカルのレビュー用ブランチにコミットされます。既定ではプッシュされません。マージ前に全員が 0.9 に更新してください。0.8 の Hub、wiki コマンド、MCP サーバー、Inbox、Relay は廃止されました。 [移行ガイド](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/COMPATIBILITY.md)

<a name="more"></a>

## 関連情報

[リリースノート](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/RELEASE_NOTES.md) · [変更履歴](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/CHANGELOG.md) · [テレメトリ](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/TELEMETRY.md) · [セキュリティ](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/SECURITY.md) · [検証の詳細](docs/testing-0.9/README.md) · [Discord](https://discord.gg/FEdNsQ4Qt4) · [mexmemory.com](https://mexmemory.com) · [MIT ライセンス](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/LICENSE)
