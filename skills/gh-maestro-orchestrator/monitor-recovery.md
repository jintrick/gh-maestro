# 監視・配送系の異常時対応（参照専用）

対話型セッションでは、Claude Code plugin の monitor `gh-maestro-monitor` 1つが、`when: "always"` で起動し、`msg-poll.js orchestrator --plugin-monitor` の1プロセスで受信監視、ワーカーへの配送、PR監視を行う。通常のMonitorツールは既定5分、最大30分で終了するため、`persistent` を付けたり、30分ごとに同じMonitorを張り直したりしてはならない。

`gh-maestro-monitor` は待機状態（standby）から始まり、以下の条件を満たしたときだけ稼働状態（active）になる:
- ワークスペースを解決できない（gh-maestro を使っていない）プロジェクトでは、stdout/stderr に何も出力せず終了コード 0 で静かに終了する。
- `/gh-maestro` を一度も実行していないワークスペースや非 orchestrator 会話では、待機状態に留まり、lease 取得・GitHub ポーリング・既存監視の奪取を行わない。
- `/gh-maestro` 実行時（`/clear`・`/resume`・`/branch` で会話 ID が変わった後を含む）は、`gh-maestro-session-hook.js` の記録・起動シグナル（`reason: "session-start"`）または `CLAUDE_CODE_SESSION_ID` 一致により即座に稼働する。
- 強制終了後に `claude --resume <会話ID>` で起動し直した場合は、`CLAUDE_CODE_SESSION_ID` の一致により即座に稼働する。
- 起動済みの Claude Code の中で `/resume` した場合は、`SessionStart`（`matcher: "resume"` / `"clear"`）の `orchestrator-resume-hook.js` が復旧シグナル（`state: "active", reason: "resume"`）を書き、同じペインの待機 monitor が即座に旧 monitor を停止して lease を引き継いだうえで、`/resume` 直後の通知欠落窓を避けるため 25 秒待機してから初回スキャンを開始する。これにより `/gh-maestro` を再実行せずにワーカー記録と PR 監視対象を保持したまま復旧できる。
- 同じペインで稼働中または 25 秒待機中に別の会話へ切り替えた（`/resume` / `/clear`）場合は、`orchestrator-resume-hook.js` が `state: "standby", reason: "switch-away"` を書き、monitor は監視を停止し `orchestrator-active-monitor.json` と lease を解放して待機状態へ戻る（以降の直接一致では再稼働せず、新しい `active` 合図まで待機する）。別ペインの非 orchestrator 会話や `GH_MAESTRO_WORKER` を持つワーカー会話は合図を書かない。

通常のセッション終了ではClaude Codeがplugin monitorとその子を停止する。Claude Codeを強制終了するとmonitorが残ることがある。次の対話型セッションで `/resume` または `/gh-maestro` によりplugin monitorが稼働したとき、残ったmonitorと子、旧版の受信監視・PR監視を停止して引き継ぐ。通常のMonitorツールへ手動再接続せず、後発monitorから通知が届くことを確認する。plugin monitors は対話型セッション専用で、`-p` の非対話実行では起動しない。実際に受信・PR監視を開始した配送 monitor だけが `orchestrator-active-monitor.json` を書き、残骸 monitor・非配送 `msg-poll`・25 秒待機中・切替後などこの記録と一致しない状態では `spawn-worker.js` がワーカーの起動を拒否する。

## install後の確認

`node "{{SCRIPTS_PATH}}/install.js"` はplugin manifest・monitors・共有スクリプトを配置し、runtime rootに登録されたworkspaceの旧常駐を `restart-residents.js` で確認する。決定論的endpointを持つplugin monitorはClaude Codeのセッション管理下に残す。installは対話型session用monitorを自分で起動しないため、次のClaude Codeセッションで `/gh-maestro` を実行して新しいplugin monitorを起動する。endpointの識別情報を持たない旧形式（PR1）の記録は、PIDを照会せず持ち主のいない記録（dead）として扱い、既存の後片付けで回収する。扱ったことは記録の出所ごとに一度stderrへ出る。

旧形式の通常Monitorに `MONITOR_REATTACH_REQUIRED` が出た場合は、出力されたコマンドを人間が確認して通常のMonitorで実行する。決定論的endpointを持つplugin monitorに手動で重複起動を行わない。

## monitorの確認

1. `/gh-maestro` を実行した、または `/resume` で復旧した現在の対話型セッションに、plugin monitor `gh-maestro-monitor` がロードされていることを確認する。
2. `node "{{SCRIPTS_PATH}}/process-lifecycle.js" status --workspace $WORKSPACE --script msg-poll.js` でregistryの事実を確認する。生存していても、別セッションのstdoutを現在の画面へ届ける根拠にはしない。
3. Claude Codeの強制終了後に残ったmonitorは、次の対話型セッションで `/resume`（`claude --resume` またはセッション内 `/resume`）または `/gh-maestro` を実行した時点で自動引き継ぎされる。monitorの稼働後に現在のセッションへ通知が届くことを確認する。pluginのロード失敗・引き継ぎ後のmonitor終了・`NEW_MESSAGE` の欠落が続く場合は、対話型セッションを起動し直し `/resume` で戻す。復旧が止まり人間の対応が必要なときだけ、停止している通知経路と必要な操作を示して尋ねる。手動でmonitorを重複起動しない。

`RESIDENT_NOTIFICATION` の `source` が `msg-poll.js` の場合は受信監視の通知である。監視の排他を取得できない通知ではmonitor全体が終了しているので、本文の理由とPIDを確認して原因を解消し、セッションを起動し直す。リポジトリを解決できない通知では、解決できしだい受信と配送が自動で始まる。巡回の例外の通知ではmonitorは動き続けるので、本文の理由を確認して原因を解消する。

監査イベントのファイルが壊れている通知（本文に「監査イベントのファイルが壊れています」とパスと理由がある）では、受信と配送は続いている。該当ファイルは削除も修復もされず残っている。壊れ方を確認して人間へ示し、直す判断は人間が行う。同じファイルの通知は理由が変わるまで繰り返されず、monitorを起動し直すと再度1回出る。

## PR監視・Review Managerの再起動

PR監視対象の変更は固定monitorへIssue番号を渡さず、control recordへ書く。

```sh
node "{{SCRIPTS_PATH}}/activate-pr-monitor.js" \
  --issue <ISSUE> --workspace "$WORKSPACE" --base-branch "$BASE_BRANCH"
```

Review Managerを起動しない軽量経路では、上のコマンドへ `--no-review-manager --no-review-events` を追加する。monitorがruntimeの `pr-monitor-target.json` を読み、世代ごとに同じプロセス内で1回だけ監視する。targetの切替・削除では旧世代のslow子プロセスを停止し、同じ世代を自動再試行しない。

中断したslow実行は結果を回収してテスト申告へ反映し、旧対象のstdout通知は抑止する。既読・HEAD・テスト状態の記録は中断時に保持し、PRのマージまたはクローズ時に消去する。回収に失敗した場合は `RESIDENT_NOTIFICATION` の内容と対象記録を確認する。監視中のGitHub照会には期限があり、取得失敗は各監視の失敗通知または既存の失敗処理で扱う。

途中停止した Review Manager を続行する場合は `node "{{SCRIPTS_PATH}}/start-review-manager.js" --resume <PR> <REPO> "$WORKSPACE" <ISSUE>` を明示する。同じHEADの計画と成功済みジョブを再利用し、未完了ジョブの試行回数は0から数え直す。利用上限などで試行回数の上限まで失敗したレビューも、原因が解消していれば再開できる。記録なし・HEAD変更時は新規開始する。`--resume` なしでは常に新規開始し、古い記録は保持する。前回のジョブ実行器が生存中または同一性を確認できない場合は再開を拒否し、停止しない。記録の破損や読み取り失敗は削除・修復せず停止する。復旧判断を人間に求める場合は、対象ファイルと失敗理由を示して必要な操作を尋ねる。

### Review Manager停止通知

`RESIDENT_NOTIFICATION` の `source` が `worker-delivery`（旧版の独立常駐が稼働中は `worker-supervisor`）で、本文にReview ManagerとPR番号がある場合は停止検知の通知である。PR単位の `<workspace>/.gh-maestro/records/pr/<PR>/review/` 配下にある `manager.running`、`manager.json`、`manager.incomplete`、`manager.generation.json` と `runs/latest.json` を確認する。Review Managerの実行ログは `<workspace>/.gh-maestro/records/pr/<PR>/workers/issue-<N>-review-manager-pr-<PR>/worker.log` にある。

通知または状態ファイルの内容だけでReview Managerが稼働中と判断しない。`worker-status.js list --issue <N> --json --workspace "$WORKSPACE"` の該当PR行で `status` と `running` を確認し、worker.logの末尾にある終了結果・失敗原因と照合する。プロセスの生存確認が判定不能なら稼働・停止のどちらにも決めず、再開しない。失敗状態（`failed`）は成果の確定を意味しないため、異常終了通知の抑止には使わない。

`manager.json` または `manager.incomplete` があれば成果を確認する。原因と継続対象を確認できた場合だけ、前節の `start-review-manager.js --resume` を明示して再開する。通知を契機に自動再起動・プロセス停止・記録削除をしない。

本文が「状態を判定できません」と伝えている場合は、死亡と決めつけず、`manager.running` と必要なcycle metricsを保持して調査する。endpoint確認や記録の読み取りが不確かな間は再開しない。判定不能が解消せず人間の操作が必要な場合は、PR番号・確認できた状態・失敗理由を示して一つの対応を尋ねる。

確認する記録は次のとおりである。

- `PR_MONITOR_TARGET_SET:<json>` が出力され、Issue・generation・workspaceが意図した値である。
- `PR_DETECTED:<PR>`、`SLOW_TEST_STARTED:<json>`、`SLOW_TEST_RESULT:<json>` がplugin monitorの出力として届く。
- PR監視のtargetが消えた後、対象slow stateの `running` が残らず、成果物が無い場合は `unavailable` として記録される。

### PR監視の引き継ぎ失敗・停止

`RESIDENT_NOTIFICATION` の `source` が `poll-pr-monitor.js` で、引き継ぎの失敗またはPR監視の停止を伝える場合、PR監視は止まっており、受信と配送は続いている。本文のPID・PR・HEADまたは記録パスと理由を確認する。旧監視やslowの生存と同一性を確認し、判定不能または停止できない対象と破損した記録は保持して原因を解消する。PR監視は同じセッションでは再開しない。原因を解消した後、対話型セッションを起動し直し、plugin monitorによる引き継ぎと通知を確認する。

旧形式の `poll-pr-monitor.js` / `poll-pr.js` / `poll-reviews.js` が残っている場合、常駐の再起動はそれらを停止せず、セッションの再起動が必要と報告する。次のセッションでplugin monitorが旧監視を停止して引き継ぐ。

### リポジトリを解決できずPR監視が始まらない場合

`source` が `poll-pr-monitor.js` でリポジトリを解決できないと伝える通知では、対象は開始待ちで、30秒間隔の解決が成功しだいPR監視が始まる。セッションの起動し直しも対象の再設定も要らない。通知が出たままPR検出が届かない場合は、本文の理由（認証、ネットワーク、git remote）を確認して原因を解消する。

### slow stateがrunningのまま残った場合

PR監視は対象の監視開始時に `.gh-maestro/poll-slow-test-<PR>.json` を走査する。`running` レコードのslow workerについて、endpointがdead、または記録がendpointを持たない旧形式（持ち主のいない記録として dead）の場合は、workerをkillせず `unavailable` と `SLOW_TEST_RESULT` を記録する。endpointへのI/Oがunknownの場合は状態を確定せず停止する。再実行は行わない。人間の判断が必要なときは、PR・HEAD・layerと取得できていない結果を判断材料として示す。生きたendpointと同じ `instanceId` を確認できる場合だけ、そのworkerを待つ。

monitorを停止するとslow実行も停止する。slowをdetached化して監視から切り離さず、回収処理で結果を確定する。

### PR検出などの通知が届かない場合

1. registryの `script=msg-poll.js` と、plugin monitorのセッション状態を別々に確認する。
2. `pr-monitor-target.json` の読み取りエラーは対象なしとして扱わず、処理を止める。人間に復旧を求めるときは対象ファイルと読み取り理由を示して復旧指示を尋ねる。
3. targetが意図せず消えている場合だけ、`activate-pr-monitor.js` で現在のIssueを再設定する。Review Managerだけを再起動する場合は `start-review-manager.js` の規約に従い、monitorを重複起動しない。

## Issue終了時

後始末は工程9の手順で `finalize-issue.js` を1回実行する。出力に `REVIEW_ARTIFACT_KEPT:pr=<PR> reason=<理由>` が出たら、manager.json は掲載を確かめられず残っている。理由を人間に示し、自動で消し直さない。`finalize-issue.js` は一致するtargetだけを削除し、plugin monitorが次の周回で対象の監視を停止できる状態にする。`reset-session.js` はセッション全体を初期化するためtargetを無条件に削除する。

## ワーカー状態監視と異常対応

worker-status.jsはヘッドレスワーカーの稼働状況と連続稼働時間を確認する。通常はspawn-worker.jsの登録後とmsg-send.jsのコメント投稿成功後に監視paneの存在保証が自動で試みられるため、手動で開かない。listとstatusはワンショット照会であり、paneの起動トリガーではない。

監視paneは作成時のWezTerm接続先と分割元paneを状態記録に保存する。後続の生存確認・終了・再作成はその接続先と明示的な分割元を使う。記録接続先のsocket消滅を確実に判定でき、現在のWezTerm接続先と基準paneが有効な場合だけ現在環境へrebindして記録を更新する。消滅と確定できない照会失敗や現在環境の欠落では、状態記録を保持して停止する。spawn-worker.jsとmsg-send.jsの存在保証失敗はstageと接続先をログに残すが、ワーカー起動・コメント送信の成否は変えない。

状態を確認するときは次を使う。

~~~sh
node "{{SCRIPTS_PATH}}/worker-status.js" list --workspace $WORKSPACE
node "{{SCRIPTS_PATH}}/worker-status.js" status --workspace $WORKSPACE --worker-name <name>
~~~

`list --json` は各ワーカーの `status` として `running`、`abnormal`、`stopped` を返す。`list --issue <N>` はIssueの記録も照合し、registryから消えた異常終了も含める。異常終了通知を受けたら、状態値や状態ファイルだけで稼働中と判断せず、該当worker.log末尾とJSONの `running` を確認する。通常ワーカーのログは `$WORKSPACE/.gh-maestro/records/issue/<N>/workers/<workerName>/worker.log`、Review Managerのログは `$WORKSPACE/.gh-maestro/records/pr/<PR>/workers/issue-<N>-review-manager-pr-<PR>/worker.log` にある。

statusは単一ワーカーの生死を確認する。監視paneの手動開始・再作成が必要な場合だけ次を使い、終了にはclose-paneを使う。

~~~sh
node "{{SCRIPTS_PATH}}/worker-status.js" pane --workspace $WORKSPACE
node "{{SCRIPTS_PATH}}/worker-status.js" close-pane --workspace $WORKSPACE
~~~

他のワーカーと比べて連続稼働時間が突出している場合や、タスク規模に対して不自然に長い場合は、対象workerの記録パスにあるログを読み、処理中か、暴走ループか、無応答かを切り分ける。ログは異常終了・配送断念・長時間無反応の生死確認が必要な場合にだけ読む。新規起動workerが報告せず終了してもログから代理投稿せず、短いresumeメッセージで本人に報告させる。

暴走やハングと判断した場合はstop-worker.jsでプロセスを停止する。閾値による機械的な自動停止は行わず、停止・再開はorchestratorが判断する。人間の判断が必要な場合だけ、対象workerの作業・状態・選択肢を示して尋ねる。報告後にプロセスだけが残った居座りもstop-worker.jsを使う。remove-worker.jsはworktree・branch・登録も消すため、再開可能な停止に使わない。

## 監視ペイン

`status-pane` はplugin monitorとは別のWezTerm設備である。install後の常駐更新が監視ペインを別workspaceから奪わない契約は維持する。必要時だけ次を実行し、失敗した場合はregistryを確認する。監視paneの状態が人間の判断を妨げるときに限り、対象状態と必要な対応を示して尋ねる。

```sh
node "{{SCRIPTS_PATH}}/restart-residents.js" --workspace "$WORKSPACE" --restart-status-pane
```

## 旧形式の受信監視の重複復旧

endpointを持たない旧形式の `msg-poll.js` が複数ある場合だけ、まず次を `--dry-run` で実行して事実を確認する。

```sh
node "{{SCRIPTS_PATH}}/process-lifecycle.js" sweep --workspace "$WORKSPACE" --dry-run
```

対象PIDと `instanceId`（旧記録で無い場合はその事実）を確認し、無関係な常駐を含む無条件のsweepや手動killを行わない。人間の判断が必要なcleanupでは、対象PID・`instanceId`・実施する操作を示して一つの問いで確認する。plugin管理対象を通常Monitorの再接続で置き換えない。
