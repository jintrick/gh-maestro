# gh-maestro

GitHubを永続ストアとして、複数のAIエージェントを協調動作させるオーケストレーションシステム。Issue起票からPRマージまでの開発サイクルを自動化する。

## 前提条件

| 項目 | 要件 |
|---|---|
| OS | Windows / Linux / macOS |
| ターミナル | [WezTerm](https://wezfurlong.org/wezterm/)（Issueごとに自動起動する対話型ワーカー assistant のウィンドウに使用。ワーカー本体はターミナルを使わない） |
| ランタイム | Node.js 18以上 |
| orchestrator | **`claude`（Claude Code）のみ。** 他のエージェントでは動作しない（後述） |
| worker（任意） | `claude` / `agy`（Antigravity）/ `codex`（Codex）/ `reasonix` から選択 |
| GitHub CLI | `gh`（`gh auth login` 済み） |
| リポジトリ | `origin` リモートが GitHub を向いていること |

## アーキテクチャ

gh-maestro は **GitHub Issue のコメント** をメッセージバスとして、 orchestrator と worker エージェント間で通信する。

- 各 worker は固有の **アンカー Issue** を持ち、全てのメッセージはその Issue へのコメントとして送受信される
- 起動時の指示は Issue 本文を worker が直接参照し、以降のやり取りを Issue コメント経由で行う

詳細な仕様は `docs/github-comm-plan.md` を参照。

> **注意**: Issue コメントの可視性はリポジトリの可視性に従う。トークン・認証情報・個人情報をメッセージ本文に含めてはならない。

### orchestrator は Claude Code 専用

orchestrator の手順は Claude Code の **plugin monitors**（対話型セッションのバックグラウンドスクリプトの出力を通知として受け取る）を前提に組み立てられている。インストール時に `plugin/.claude-plugin/plugin.json`、`plugin/monitors/monitors.json`、監視用スクリプトが `~/.claude/skills/gh-maestro/` にskills-dir pluginとして配置され、通常起動した次のClaude Codeセッションから自動発見される。`/gh-maestro` 起動時に inbox監視（`msg-poll.js`）と固定PR監視役（`poll-pr-monitor.js`）が起動する。通常のMonitorツールは既定5分・最大30分で終了するため、これらへ `persistent` を設定したり手動で張り直したりしない。Monitor を持たないエージェントでは orchestrator を務められない。

worker は Monitor を必要としない。orchestrator からの追加指示は、orchestrator の inbox監視（`msg-poll.js`）がプロセスの再開（resume）として配送するため、worker 側はポーリングを一切行わない。したがって worker には agy / codex / reasonix を自由に割り当てられる（`skillAgentMap` 参照）。

## インストール

gh-maestro を任意の場所にクローンする（対象プロジェクトとは別の場所）：

```sh
git clone https://github.com/jintrick/gh-maestro.git
cd gh-maestro
```

インストーラーを実行する（一回のみ。更新時も再実行）：

```sh
node scripts/install.js
```

インストール後は、対象プロジェクトの対話型 `claude` セッションを通常起動し、`/gh-maestro` を実行する。インストーラーが `~/.claude/skills/gh-maestro/` をskills-dir pluginとして配置するため、通常起動に `--plugin-dir` は不要である。plugin monitors は対話型セッション専用で、`-p` の非対話実行では起動しない。
互換性のため、ローカルのplugin rootを明示する場合は `claude --plugin-dir "$HOME/.gh-maestro"` でも起動できる。

## 使い方

1. WezTerm 内で対象プロジェクトのルートに移動する
2. `claude`（Claude Code）を起動する
3. `/gh-maestro` を入力する

あとは orchestrator の指示に従って開発を進める。 orchestrator と worker 間の通信はすべて GitHub Issue コメントを介して行われ、指示・報告が永続化される。

```
# 機能追加の場合
あなた: 「ログイン機能を追加したい」
orchestrator: Issue を起草・作成
orchestrator: coder をアンカー Issue と共に起動（coder は Issue 本文を読んで着手）
coder: 実装・PR 作成（進捗・結果を Issue コメントで報告）
orchestrator: plugin monitor がPRを検出して Review Manager をローカル起動（正確性・保守性・堅牢性）
orchestrator: レビュー結果をトリアージ → あなたにマージを依頼

# バグ調査の場合
あなた: 「Issue #12 のバグを調査してほしい」
orchestrator: diagnostician をアンカー Issue と共に起動（diagnostician は Issue 本文を読んで着手）
diagnostician: 根本原因/影響範囲/修正方針を Issue コメントで報告
orchestrator: 調査結果をあなたに提示 → 対応方針を判断
```

## AI Code Review

PRが作成されると、ローカルでAIレビュワー `reviewer`（Review Manager）が自動的に実行され、4観点を独立してレビューし、観点ごとに別々のレビューをGitHub PRに投稿する。

**レビューが走るのは初回のPR作成時だけである。** その後コーダーが修正をpushしても再レビューは実行されない（`PR_PUSH` は通知されるが、レビューは再実行されない）。再レビューが必要なときは `start-review-manager.js` を手動で起動する。

| 観点 | 内容 |
|---|---|
| Correctness | 不変条件・境界値・状態遷移・API互換性・認可 |
| Maintainability | 命名・lint抑制・アンチパターン・複雑性・責務分離 |
| Resilience & Security | 異常系・非同期・セキュリティ脆弱性・外部障害耐性 |
| Test Quality | テスト品質・偽りの緑・性質検証・副作用遮断 |

エンジンには `gh-maestro-reviewer` スキルを使用する。

### 動作の仕組み

plugin monitor が固定コマンドの `poll-pr-monitor.js` を起動し、runtimeの `pr-monitor-target.json` に設定されたIssueを `poll-pr.js` へ渡す。`poll-pr.js` がPRを検出すると、`start-review-manager.js` がバックグラウンドで起動し、以下の処理を実行する。

1. `run-review-manager.js` が各観点のサブエージェント（Reviewer）を並列で実行
2. 各Reviewerが観点別ディレクトリ（`correctness/`・`maintainability/`・`resilience-security/`・`test-quality/`）の基準ファイルに沿ってレビューを実行
3. レビュー結果が統合され、`review-publisher.js` を介して GitHub PR にコメントとして投稿される

### ポーリングプロセスの自律終了

PR・レビューの監視プロセスは、放置しても溜まらないよう自分で終わる。手動で止める必要はない。

| プロセス | 役割 | 終了条件 |
|---|---|---|
| `poll-pr-monitor.js` | 固定plugin monitorとしてtargetを読み、Issueごとの `poll-pr.js` を起動・停止する | セッション終了、target削除、同一世代のpoll-pr終了 |
| `poll-pr.js` | targetのIssueに対する PR の出現を待つ。検出したら Review Manager を起動し、`poll-reviews.js` を子プロセスとして起動して出力を中継する | 子の `poll-reviews.js` が終了したとき |
| `poll-reviews.js` | PR のコメント・レビュー・push・マージを監視して出力する | `PR_MERGED` を検出したとき（`cleanup()` 後に exit 0） |

加えて両者とも **dead-man's switch** を持つ。ポーリングの毎周回で親セッション（オーケストレーター）の生存を確認し、消えていれば PID レジストリを解除して自動終了する。セッションを閉じても孤児プロセスが残らない。

稼働中のプロセスはruntime rootのPID registryに登録され、`reset-session.js` がまとめて掃除できる。PR監視対象を変更するときは、Issue番号を固定monitorの引数へ追加せず、次でtargetを更新する:

```sh
node "$HOME/.gh-maestro/scripts/activate-pr-monitor.js" --issue <N> --workspace "$WORKSPACE" --base-branch "$BASE_BRANCH"
```

## スキルの構造

スキルは `skills/` 配下に1ディレクトリ1スキルで管理する。

```
skills/
  agents.yaml                    # エージェント定義（インストール先・プレースホルダー値）
  _partials/                     # 複数SKILL.mdで共有する部分テンプレート（先頭 _ は配布対象外）
  gh-maestro/                    # /gh-maestro 起動スキル
  gh-maestro-orchestrator/
    SKILL.md                     # テンプレート（{{SCRIPTS_PATH}} を使用）
  gh-maestro-coder/              # 以下ワーカー系
  gh-maestro-senior-coder/
  gh-maestro-diagnostician/
  gh-maestro-explorer/
  gh-maestro-architect/
  gh-maestro-base/               # 動的ワーカー生成の骨格
  gh-maestro-reviewer/           # Review Manager（観点別基準ファイルを同梱）
  gh-maestro-assistant/          # Issueごとに自動起動する対話型ワーカー
  gh-maestro-pending-triage/     # 保留Issueのトリアージ
  gh-maestro-install/            # インストール/更新
scripts/                         # 全スクリプト（CLI・モジュール）のソース。install.js もここ
```

**スクリプトの配置（重要）**: スクリプトはすべて `scripts/` に置く（CLI スクリプトも
`link-node-modules` のようなモジュールも区別なく同居）。インストール時、`scripts/` は
**そのまま `~/.gh-maestro/scripts/` にミラー**される（リポジトリの `scripts/` と1:1対応）。
スキルのインストール先（`~/.claude/skills/<skill>/` 等）には `SKILL.md` のみが置かれ、
`scripts/` サブディレクトリは作られない。

`SKILL.md` 内の `{{SCRIPTS_PATH}}` は、インストール時にこの集約先 `~/.gh-maestro/scripts` の
**絶対パス**に置換される（全エージェント・全スキルで同一）。これにより参照は1規約・配置は1か所に統一される。
スクリプト同士は同居しているので `require('./xxx')` で相互参照でき、リポジトリ実行・
インストール先実行のどちらでも解決する。

**新スキルの追加**: `skills/` 配下にディレクトリを作成して `SKILL.md` を置く。スクリプトが要るなら `scripts/` に追加する。

**新エージェントの追加**: `agents.yaml` にエントリを追加してインストールスクリプトを再実行する。

## worker の実行ログ

worker は画面を持たないバックグラウンドプロセスとして動く。標準出力/標準エラーは実行中から逐次
`<workspace>/.gh-maestro/records/issue/<N>/workers/<workerName>/worker.log` へ書き込まれる（1ワーカー1ファイル、初回起動もresumeも同じファイルに追記）。

worker の報告は Issue コメントとして届くため、通常このログを読む必要はない。異常終了の切り分けや、
実行中の経過を追いたいときに参照する。

Review Manager のログは `<workspace>/.gh-maestro/records/pr/<PR>/workers/issue-<N>-review-manager-pr-<PR>/worker.log` にある。

## レビュー
 
Review Manager（`run-review-manager.js`）は `gh-maestro-reviewer` スキルを使い、
Correctness / Maintainability / Resilience & Security / Test Quality の4観点を独立Reviewerに分けてPRを評価する。

観点別基準は `skills/gh-maestro-reviewer/` 配下の各観点ディレクトリにある基準ファイルを編集する。
全ジョブ共通の禁止事項は `common.md` に集約され、各葉は `pre-review.md` と
`post-review.md` に分かれている。1ジョブのプロンプトにはcommon、pre、postをこの順で
渡し、指摘を書き終えるまでpostを読まず、その後にpostと照合する手順を明記する。

```
skills/gh-maestro-reviewer/
  common.md                 # 全ジョブ共通の禁止事項
  correctness/              # Correctness観点
    api-contract/             API互換性・契約
      pre-review.md           事前指示
      post-review.md           事後確認表
    concurrency/              並行処理・競合
      pre-review.md
      post-review.md
    logic-invariants/         不変条件・境界値
      pre-review.md
      post-review.md
  maintainability/          # Maintainability観点
    structure-naming/
      pre-review.md           命名・構造・アンチパターン（事前指示）
      post-review.md          事後確認表
  resilience-security/      # Resilience & Security観点
    failure-recovery/
      pre-review.md           異常系・障害耐性
      post-review.md
    hostile-input/
      pre-review.md           セキュリティ脆弱性・不正入力
      post-review.md
  test-quality/             # Test Quality観点
    test-quality/
      pre-review.md           テスト品質（事前指示）
      post-review.md          事後確認表
```

## 設定（config.json）

`~/.gh-maestro/config.json`（グローバル）と `<workspace>/.gh-maestro/config.json`（ワークスペースローカル）で動作設定を上書きできる。解決順序は以下のとおり（後勝ち）。

1. `scripts/agent-defaults.json`（デフォルト、リポジトリ由来）
2. `~/.gh-maestro/config.json`（グローバル）
3. `<workspace>/.gh-maestro/config.json`（ワークスペースローカル）

### agents

エージェント単位の設定を上書きする。キーにエージェントID、値に上書きしたいフィールドを指定する。

```json
{
  "agents": {
    "claude-ds": {
      "command": "pwsh",
      "extraArgs": ["-Command", "claude-ds --dangerously-skip-permissions"],
      "promptFlag": null
    }
  }
}
```

各エージェントのデフォルト値は `scripts/agent-defaults.json` を参照。

**セキュリティ**: ワークスペースローカルの `config.json` からは `command`・`extraArgs`・`execArgs`・`extends`（後述）の上書きはできない（悪意あるリポジトリによる任意コマンド実行の防止）。グローバルの `~/.gh-maestro/config.json` では実行系の他フィールドを設定できるが、`agents.<id>.execArgs` は設定できない。通常起動と Review Manager・レビュー・council の両方へ渡す共通引数は `extraArgs` に書く。`execArgs` は既定値の中で経路固有の引数（例: `--cd {workspace}`）を保持するために予約されている。

#### extends — 既存エージェントを土台にしたカスタムエージェント

gh-maestroが実際に細かい起動設定を必要とするのは claude / codex / agy / reasonix の4種のCLIランタイムだけで、他はモデル選択等を内部で行うラッパー（PowerShell関数等）に過ぎないことが多い。`extends` に既存のエージェントIDを指定すると、そのエージェントの設定を丸ごと土台にでき、`agent-defaults.json` を編集せずに `~/.gh-maestro/config.json` だけで新しいエージェントを登録できる。

```json
{
  "agents": {
    "codex-terra": { "extends": "codex", "command": "codex-terra" }
  }
}
```

**注意（マージ挙動の非対称性）**: `extends` を指定したオーバーライドは、通常のフィールド単位マージ（前述の例のように一部フィールドだけ差し替える）とは異なり、`extends` 先の設定を丸ごと土台にした**総入れ替え**になる。そのエージェントIDが既に `agent-defaults.json` に存在していても、そのデフォルト値は使われず、`extends` 先の設定に置き換わる。

配列フィールドのうち `extraArgs`・`nonInteractiveTokens` は、継承元の配列内容に自分の内容を**末尾追記（マージ）**する。順序は「継承元の配列 → 自分の配列」の連結で、継承元で指定していた非対話トークン（`--print` 等）は失われない。`execArgs` は既定エージェントの経路固有引数であり、ユーザーの `config.json` に書くと起動時にエラーになる。`resumeCommand` は追記対象外で、上書き時は従来どおり完全置換される（再開時に末尾要素をセッション参照で置き換える挙動と整合）。`extends` を使わない通常のオーバーライド（前述の `agents` の例）では従来どおり全配列フィールドが完全置換される。**完全置換**（継承元の配列を捨てて自分の配列だけにする）したい場合は `extends` を使わずに定義する。`extends` は `agent-defaults.json` 内のエージェントのみを対象にでき、`config.json` だけで定義した別のカスタムエージェントを連鎖して継承することはできない。

#### planExtraArgs — 計画中だけ使うモデル

`gh-maestro-coder` と `gh-maestro-senior-coder` は、計画が承認されるまで（差し戻しで計画を直す間も含む）は上位のモデル、工程6で承認された後の実装とレビュー指摘への修正は下位のモデルで動かせる。上位のモデルは、`skillAgentMap` が指すエージェント定義の中に `planExtraArgs` として書く。

```json
"agents": {
  "agy-flash": {
    "extends": "agy",
    "extraArgs": ["--model", "gemini-3.8-flash-medium"],
    "planExtraArgs": ["--model", "gemini-4-argon-low"]
  }
}
```

- 計画中は、その定義の `extraArgs` の代わりに `planExtraArgs` を使う。置き換わるのはその定義自身が書いた分だけで、`extends` で受け継いだ引数（上の例なら `agy` の権限指定やタイムアウト）は残る。
- どちらで再開するかは、ワーカーごとの計画中／実装中の記録（`.gh-maestro/records/issue/<N>/workers/<ワーカー名>/model-phase.json`）だけで決まる。初回起動の前に計画中が書かれ、工程6の承認（`set-response-contract.js`）で実装中になる。
- 承認後は、同じ会話を `extraArgs` で再開する。モデルだけが替わり、会話は引き継がれる。
- 実装中に計画の前提が崩れたり、計画に無い判断が要ったりしたら、実装担当は `msg-send.js --plan-revision` で計画修正の依頼を送る。依頼が配送されると、同じ会話を `planExtraArgs`（未設定なら `extraArgs`）で再開し、記録は計画中になる。直した計画がもう一度承認されると、`extraArgs` に戻る。
- orchestrator も、承認済みの coder / senior-coder に `msg-send.js --plan-revision` で計画の立て直しを依頼できる（人間の依頼やレビューの指摘で設計を見直すときなど）。宛先は同じ会話を `planExtraArgs` で再開して計画を直す。通常のメッセージ（レビュー修正の依頼など）は記録どおりのモデルで再開する。
- 記録を計画中に変えるのは、依頼を配送してワーカーが起動したことを確かめた後である。投稿に失敗した依頼や、起動に失敗した配送（配送失敗として再試行される）では記録は変わらない。起動した後で記録を書けなかったときは、記録が実装中のまま残ることが orchestrator に通知される。記録が壊れているときはワーカーを起動しない。宛先ワーカーの Issue と違う Issue へは依頼を投稿できない。
- 記録が無い旧形式のワーカー（この仕組みより前に起動したもの）は、旧形式の承認記録（`implementation-approved.json`）があれば実装中、無ければ workers.json の `modelPhase` が `planning` のとき計画中、それも無ければ実装中として読み替える。旧形式の記録を読むのはこの読み替えだけで、承認・計画修正の依頼の配送で記録が書かれた後は使わない。
- 上位と下位は同じ定義の中に書くので、必ず同じ CLI になる（会話の記録は CLI ごとのもので、CLI をまたいで引き継げないため）。
- `planExtraArgs` が無い定義は、今までどおり計画も実装も `extraArgs` で動く。
- `planExtraArgs` が文字列の配列でないときは、警告を出して `extraArgs` で動く。`config.json` は書き換えない。
- 対象は coder と senior-coder だけ。他のワーカーは `planExtraArgs` を使わない。

判断の背景: `docs/adr/0055-plan-model-inside-agent-definition.md`、`docs/adr/0056-agent-args-resolved-by-layer.md`

### test.layers

テスト実行方法をプロジェクトの `config.json` に宣言する。`test.layers` は組み込み既定値、`~/.gh-maestro/config.json`、`<workspace>/.gh-maestro/config.json` の順に層単位・フィールド単位で解決され、3段すべてが実行コマンドを指定できる。`test.layers` を宣言した場合は、そのプロジェクトが宣言した層だけを使い、未宣言の分離側を推測しない。

`command` は shell 文字列ではなく、実行ファイルを先頭に置く argv 配列で指定する。`fileArgs` は分離側へテストファイルを渡す前に挿入する固定引数である。`mapping` は変更ファイルの `<name>` を対応するテストファイルへ展開する規則である。宣言した層はインストール済み `scripts/run-tests.js` で実行し、変更ファイルから対応する分離側テストを選ぶ場合は `--changed` を付ける。

```json
{
  "test": {
    "layers": {
      "every": {
        "scope": "full",
        "command": ["npm", "test"]
      },
      "changed": {
        "scope": "partial",
        "command": ["npm", "run", "test:changed"],
        "fileArgs": ["--"],
        "mapping": [
          { "changed": "src/<name>.js", "test": "test/<name>.test.js" }
        ]
      }
    }
  }
}
```

個別テストはプロジェクトのテストランナーへ対象を直接指定して実行する。`run-tests.js` の full 層は全件実行に使う。worktreeから実行する場合は `--workspace <workspace>` で設定を置いたworkspaceを指定する。終了コード（0はpass、それ以外はfail）を成果物へ記録し、テストフレームワークの件数を読み取れた場合は件数も追加する。`push-and-declare.js` はテストを実行せず、成果物が欠落・破損している場合や対象の内容と一致しない場合は、結果を不明として申告する。個別実行の範囲と成否は申告表に記す。

### skillAgentMap

スキル名→エージェントIDのマッピングを定義する。`gh-maestro-orchestrator` がワーカー起動時に使用する。確認・変更は `scripts/config.js` を使用する。

```json
{
  "skillAgentMap": {
    "gh-maestro-coder": "claude-ds",
    "gh-maestro-base": "agy",
    "gh-maestro-reviewer": "codex"
  }
}
```

### profiles

`skillAgentMap` の名前付きプリセット。`scripts/config.js use` で切り替える。各プロファイルは `skillAgentMap` を持ち、アクティブなプロファイルのマッピングがトップレベルの `skillAgentMap` より優先される。

```json
{
  "profiles": {
    "default": {
      "skillAgentMap": {
        "gh-maestro-coder": "claude-ds",
        "gh-maestro-reviewer": "codex"
      }
    },
    "peak": {
      "skillAgentMap": {
        "gh-maestro-coder": "agy",
        "gh-maestro-base": "agy"
      }
    }
  }
}
```
