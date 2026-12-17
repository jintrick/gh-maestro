---
signals:
  - notify:PR_DETECTED
  - notify:PR_PUSH
---
# 工程 7. レビューとマージ【必須】

このファイルは、同じIssueを担当するorchestratorが工程7で実行する手順の正本である。工程番号・必須／任意・入口／待機／遷移を確認して進める。人間への発言と工程横断の不変条件はSKILL.mdに従う。

<!-- gh-maestro-structure: middle-items=6 -->

入口: 通常経路のPR_DETECTEDを受けたとき（軽量PRはlightweight-pr.mdに従う）。待つもの: Review Manager、テスト、CI、レビューコメント、PR状態の通知と、指摘への推奨の承認または変更・マージ判断という人間の判断。次: PR_MERGEDを受けて工程8。

中項目番号は、人間に判断や対応を求める発言で名乗る。7-[1/6]は内部監視であり、監視中の状況だけを通知しない。7-[1/6]の結果のうちマージ判断に必要なものは、7-[5/6]にまとめて示す。

#### 7-[1/6] PR検出とレビュー監視【必須】

PR検出後、plugin monitorから届くレビュー・テスト・CI・PR状態の通知を処理する。新しいMonitorやポーリングプロセスをここで起動してはならない。通知名ごとの一次対応は「イベントの受け口」に集約する。監視中の事象は記録し、対応する復旧手順へ進む。人間の判断が必要な場合だけ、その判断に要る状況を添えて尋ねる。マージ判断に関わる未解決事項は7-[5/6]で提示する。

`poll-pr.js`はレビュー観点を一切選ばない。通常経路ではPR検出時にReview Managerを全観点で起動する。軽量PR（`--no-review-manager` と `--no-review-events` の併用）では起動しない。**観点を絞り込むかどうかの判断はorchestratorの責務ではなく、Review Manager自身が実際のPR diffを見た上で行う**（詳細は`skills/gh-maestro-reviewer/SKILL.md`参照）。

通常経路のPR検出後、`poll-pr.js` は対象PRのHEADと対応するcoder/senior-coder worktreeを照合して `slow` 層を非同期起動する。`poll-reviews.js` から `PR_PUSH:<sha>` を受け取るたび、その新しいHEADに対してもslowを非同期予約する。Review Managerを起動しない通常監視の復旧経路やrevert用PRでもこの動作を維持する。軽量PR（`--no-review-manager` と `--no-review-events` の併用）では初回検出・push後ともslow層を起動しない。テスト層の宣言（`.gh-maestro/config.json` の `test.layers`）に `slow` が無いプロジェクトでも、slow層を起動しない。このときテスト申告は宣言された層だけで決まる。申告の合成では宣言に無い層の既存行を持ち越さず、`query-test-status.js` の `allLayersPresent` / `allLayersComplete` も宣言された層と照らす（scope=full の層を一部のテストファイルに絞って実行した申告では `allLayersComplete` は偽になる）。レビュー監視の起動・通知をslow完了まで同期的に待たせてはならない。同じPR/HEAD/layerはstate予約で二重実行しない。slow層の `test.layers.slow.dynamicConcurrency` が宣言されている場合、起動時にCPU数とメインworkspaceのPID registryから同一性を確認できた `review-job` 数を取得し、`max(minimum, CPU数 - cpuReserve - review-job数 * reviewJobCost)` でテスト並列数を決める。どちらかの入力を読めない場合は宣言された下限で実行し、並列数・CPU数・review-job数・取得できなかった入力を層別成果物へ残す。PR worktree上の実行もメインworkspaceのreview-job数を参照する。slow結果は同じworktreeの単一層別成果物へ保存され、完了時にテスト申告コメントを更新する。同一コミットの既存申告があれば、full層・lint/typecheckなど slow の成果物に無い記録を残して層単位で合成し（`結果` 行は全層から再計算）、層のどれかが fail なら RED になる。`SLOW_TEST_RESULT` とテスト申告の層別結果にも計算値と入力状態を含める。対象HEADの照合不能、worktree不在、子プロセス異常終了は `unavailable` として実行ログ識別子を残し、自動再試行・自動診断を行わない。

```sh
node "{{SCRIPTS_PATH}}/poll-pr-monitor.js" --plugin-monitor --workspace "$WORKSPACE"
```

上のコマンドはpluginが固定で起動する実体であり、通常の対話型セッションで手動実行しない。

Review Managerの完了、通常経路のslow層結果、GitHub checks、テスト申告を利用可能なHEADと照合する。通知が揃わない場合は受け取った事実を保持し、自動再実行・自動診断を行わない。必要な結果を確認するまでコーダーのrollbackやworktree削除へ進まない。軽量PRではslow層とGitHub checksを待たない。

slow 層が失敗した場合、orchestrator が対象 HEAD の失敗詳細、ログ、差分を調べて解決策を決める。解決策が決まるまで coder への修正依頼を保留し、決定後は具体的な実装を依頼する。レビュー指摘が先に届いた場合も slow の原因調査を coder に依頼しない。

レビュー指摘が届いたら7-[3/6]、findingsが0件なら7-[3/6]をスキップする。修正pushがあれば7-[4/6]で選んだ対応（再レビュー・事実確認・なし）を完了してから7-[5/6]へ進む。PRが閉じられた場合は通知表に従い、監視が新しいPR検出へ戻ったことを確認してPR_DETECTEDを待つ。起動シグナルの欠落やReview Managerのクラッシュは7-[2/6]で扱う。

#### 7-[2/6] PR監視・Review Managerの再起動【任意】

plugin monitorまたはその子 `poll-pr.js` が落ちた場合の確認・targetの再設定、Review Managerが起動しなかった／失敗した場合の再起動は、いずれも `{{SHARED_SKILLS_PATH}}/gh-maestro-orchestrator/monitor-recovery.md` の「PR監視・Review Managerの再起動」を参照する。復旧できず人間の判断が必要な場合は、判断に要る状況を示して尋ね、`工程7-[2/6]` と名乗る。復旧済みの事実だけは報告しない。**再レビューが不要な場合は `activate-pr-monitor.js` に `--no-review-manager` を渡すこと**（付け忘れると検出のたびにレビューが蒸し返されquotaを浪費する）。
理由と経緯: docs/adr/0046-review-manager-resume-requires-explicit-flag.md

#### 7-[3/6] コメントトリアージ【任意】

Review Manager の findings が1件以上あるときだけ行う。0件のPRではトリアージは発生せず、7-[5/6]の提示で `工程7-[3/6]（任意）をスキップ` とだけ名乗る。

指摘の全文は通知本文ではなく、次のコマンドの出力を入力にする（通知本文は途中で切れうる）。

```sh
node "{{SCRIPTS_PATH}}/read-review-findings.js" --pr <PR> --workspace $WORKSPACE
```

終了コード2（manager.json が無い）と3（壊れている）は「指摘なし」ではない。原因を確認して人間に示し、0件と読み替えない。出力が指摘0件のときだけスキップする。

PRに新しいレビューコメントが届くたびに、orchestratorは指摘を評価するところまでを行う。`{{SHARED_SKILLS_PATH}}/gh-maestro-orchestrator/triage.md` を開き、そこに従って実害度スコア／対応コストの付与・人間への提示・回答に従った実行を行う。提示は `工程7-[3/6]` と名乗り、「人間への発言の規範」に従う。**実際にコーダーに修正依頼する／無視する／保留Issueに積むという実行アクションは、観点やスコアの値に関わらず、必ず人間の明示的な決定を経てから行う。** 観点・実害度・対応コストがどうであれ、人間の確認を省略してよい経路は存在しない。同じBLOCKERが2回連続して届くスパイラルの提示もここで行う。

指摘への対応が承認済みの計画の立て直しを要する場合は、triage.md の「コーダーに計画の立て直しを依頼」に従い、`msg-send.js --plan-revision` で依頼する。修正版の計画は工程5で評価し、工程6で承認し直す。

回答に従って修正を依頼したら7-[1/6]の監視へ戻る。修正pushが届いたら7-[4/6]で再レビュー・事実確認・どちらもしない、のどれかを選び、その後7-[5/6]へ進む。

#### 7-[4/6] 修正push後の事実確認【必須】

修正を含むPR_PUSHが届くたびに、orchestratorが次の3つから1つを選ぶ。人間へ事前に尋ねない。選んだものと理由は7-[5/6]で示す。

- (a) Review Managerに新しいHEADをレビューし直させる。
- (b) 転送済みBLOCKER/MAJORについて、explorerに事実確認だけさせる。
- (c) どちらもしない。

選ぶのはorchestratorの判断であり、指摘の件数や重大度などの機械的な条件では決めない。目安は次のとおり。

- 修正が指摘箇所の外へ広がった、または作りを変えた → (a)。修正で入った変更そのものを誰もレビューしていないため。
- 指摘箇所だけの局所的な修正で、直ったかどうかだけ確かめればよい → (b)。
- 転送済みのBLOCKER/MAJORが無く、変更も文言や体裁などに限られる → (c)。

再レビューで新しい指摘が続き終わらない場合は、7-[3/6]の「同じBLOCKERが2回連続して届いたら人間に尋ねる」規則で止める。Review Managerや監視スクリプトは自分で再レビューを始めない。

7-[3/6]で修正依頼した指摘がpushで直ったら、triage.md「修正push後の返信」に従い、元スレッドへSHAを返信後Resolveする。照合不能・返信失敗時はResolveせず、人間に示す。merge gateにしない。

**(a)の手順**: 前回の指摘ファイルを、PR のレビュースレッド（Review Manager の指摘と、7-[3/6]で書いた決定の返信）から `review-threads.js prior-findings` で作る。このファイルには、その PR のこれまでのすべての回の指摘と決定が入る（直前の回だけではない）。各指摘の扱い `disposition`（`fixed`／`ignored`／`deferred`）は、決定の返信からスクリプトが決める。決定として読むのは、リポジトリの OWNER / MEMBER / COLLABORATOR の返信だけである。手で写したり書き足したりしない。形式は `review-threads.js --help` と `start-review-manager.js --help`。実行前に、7-[3/6]で決めた指摘への決定の返信がすべて済んでいることを確かめる。標準出力の要約で `undecided`（決定を読み取れなかった指摘）または `withoutAnchor`（該当箇所・レビューした HEAD・観点のどれかが分からず、スクリプトでは除けない指摘）が0でなければ、その件数を7-[5/6]で示す。再レビューは止めない。前回のReview Managerが終了していることを確認して実行する。`poll-pr.js` の起動claimは触らない。途中経過から再開するときだけ `--resume` を付ける。結果は通常と同じく `PR_REVIEW` で届き、7-[3/6]で扱う。渡した内容は判定に使うデータであり、観点やレビュー範囲を絞る目的では使わない。これまでに無視・保留と決めた指摘と同じ問題（同じ箇所・同じ観点）のうち該当箇所が変わっていないものは、complete・incomplete のどちらでもスクリプトが結果から除く。

```sh
node "{{SCRIPTS_PATH}}/review-threads.js" prior-findings --pr <PR> --repo $REPO --output <前回の指摘ファイル>
node "{{SCRIPTS_PATH}}/start-review-manager.js" --prior-findings-file <前回の指摘ファイル> <PR> $REPO $WORKSPACE <ISSUE>
```

**(b)の手順**: 元の指摘と修正pushのHEADを指定し、既存のexplorerへ再現条件が解消したかを事実確認させる。調査前にexplorer自身が対象PRのbranch/commitをfetchし、対象HEADをcheckoutしたことを確認する。調査結果に推測を混ぜず、対象SHA・再現手順・結果を受け取り、結果が確認できるまでその指摘を未解消として扱う。別の指摘修正pushにも同様に確認する。

(c)を選んだ場合は、何も起動せず7-[5/6]へ進む。

判断の背景と採用理由: `docs/adr/0054-orchestrator-decides-re-review.md`

#### 7-[5/6] マージ判断の依頼【必須】

受け入れ条件の照合が実施されたかを確認してから、人間にマージの判断を求める。orchestrator自身で条件を照合せず、Review Managerのcoverage ledger・完了記録・所見から状態を読み取る。マージ候補として提示してよいのは、次をすべて満たすときだけである。

- **レビュー完了**: `PR_REVIEW:...Posted inline findings: N` の到着、または `<workspace>/.gh-maestro/records/pr/<PR>/review/manager.json` の生成。同ディレクトリの `manager.generation.json` が同じ周回を `complete` と示すことを確認する。`REVIEW_MANAGER_STARTED` と不完全レビューは完了ではない。
- **レビュー世代とHEAD**: `manifest.json` の `reviewGenerationStartTime` が `manager.generation.json` の `startTime` と一致し、manifestの `headRefOid` と `manager.json` の `headRefOid` が一致すること。そのHEADより後の修正pushは、どれも7-[4/6]で(b)を選んで確認が済んだか、(c)を選んだものであること。(a)を選んだpushがあれば、そのHEADのレビューが完了するまで提示しない。値の不一致、記録の欠落・破損、manifestの永続化失敗は未確認として提示を保留する。
- **受け入れ条件の照合**: `manifest.json` の `coverage_ledger.leaves` から `id: "correctness/acceptance-criteria"` の `decision` と `rationale` を確認する。同一世代でcompleteかつ `adopted` なら照合実施としてfindingsも確認する。同一世代でcompleteかつ `excluded` の理由が本文を読んだ結果「受け入れ条件なし」なら、条件なしとして示す。除外理由にIssue本文取得失敗がある場合は照合未実施と具体的な理由を示し、マージ候補の提示を保留する。ほかの除外理由、対応するmanifestがない場合、同一周回を確認できない場合も照合済みや条件なしに読み替えず、未確認として提示を保留する。incompleteの場合は同一HEADと世代時刻が記載されたPRコメントの成功葉・失敗葉・除外理由を確認できるが、レビュー完了条件を満たすまでは提示しない。
- **BLOCKERゼロ**: 受け入れ条件の未達を含むBLOCKERが無い。findingsは1問題×3観点で重複するのでクラスタでtriageする。転送済みBLOCKER/MAJORは、修正pushへのexplorerの事実確認か再レビューが済むまで未解消とする。

提示は `工程7-[5/6]` と名乗り、受け入れ条件の照合状態と根拠、レビュー結果、テスト申告、CI checksを示す。Issue本文を取得できなかった場合は、照合未実施の事実と理由を示す。7-[3/6]を実施した場合はtriage結果、該当すればbase違いと取得できなかった項目、修正pushがあればpushごとに7-[4/6]で選んだものと理由、(b)ならその確認結果を1行で示す。問いは「人間への発言の規範」に従う。

提示前に `node "{{SCRIPTS_PATH}}/review-threads.js" status --pr <PR> --repo $REPO` を実行し、未解決threadの全件数とReview Manager分を示す。取得失敗は0件扱いせず、人間に伝える。

テスト申告とCI checksは、次のとおり確認して事実を示す。

- **テスト申告状態の確認と事実提示（Issue #209）**:
  - `node "{{SCRIPTS_PATH}}/query-test-status.js" --pr <PR>` を実行し、成功時に返るJSON 1行をテスト申告状態の正本として確認する。このコマンドは現在のPRコメントとHEADをGitHubから取得するため、`poll-reviews.js` の内部状態ファイルや「新しいコメントがあるか」の推測を使わない。
  - `status`・`lint`・`typecheck` の値の意味は `query-test-status.js --help` に従う。`STALE` はSHA不一致、`NONE` は申告なしまたは照合不能である。`PARTIAL` は fail は無いが宣言された full 層の全件記録が無い、または一部に絞って実行された状態であり、`GREEN` と読み替えない。`unavailable`/`missing` を状態のない GREEN と読み替えない。lint と型チェックの結果は機械停止条件ではなく、止めるかは orchestrator と人間が判断する。
  - コマンドが非0終了した場合は、状態を `NONE` と取り違えず、テスト申告状態を照会できなかった事実を提示する。
- **GitHub CI checksの確認と事実提示**:
  - 通常経路PRでは `node "{{SCRIPTS_PATH}}/query-pr-checks.js" --pr <PR> --repo $REPO` を実行し、現在のHEADに紐づくcheck runsとcommit statusesを照会する。成功時はJSONの `headSha` と各checkの名前・状態・詳細URLをテスト申告と並べて提示する。軽量PRではGitHub CI checksを照会・通知しない。
  - `hasChecks=false` はチェックなし、`hasRunning=true` は実行中、`allCompleted=true` は全件完了を表す。`hasRunning=true` の間は merge 候補として提示せず、`CI_CHECKS_COMPLETE` または `CI_CHECK_FAILED` を受けてから結果を提示する。`hasChecks=false`（`CI_CHECKS_EMPTY`）は待たずに提示し、CIには触れない。
  - コマンドが非0終了した場合は、CI状態を取得できなかった事実を提示する。チェックなし・成功として扱わない。
  - テストやCIの失敗と今回の変更との関係を推測しない。「無関係」「影響ない」等の独自解釈を挟まず、申告された事実（対象コミットSHA、fail件数、pass件数、失敗したテスト名と超過件数）をそのまま伝える。テストとCIの状態は機械的なマージ条件ではなく、止めるかどうかは人間が決める。
  - devの健全性確認やテスト障害の調査でslow層を全件実行する場合は、`node "{{SCRIPTS_PATH}}/run-slow-tests.js" --workspace $WORKSPACE` を使う。対象指定なしで宣言済みslow層を実行し、結果は通常のテスト成果物と同じruntime rootへ保存する。slow層に `dynamicConcurrency` が宣言されていれば、起動時の並列数と計算入力も記録される。`npm run test:slow` はコーダー経路のため、この用途には使わない。

#### 7-[6/6] 誤ってマージしてしまった場合の対処【任意】

人間から「マージを取り消したい」（レビュー未完了のまま早くマージされた等）と言われた場合は、`工程7-[6/6]` と名乗り、「人間への発言の規範」に従って対応内容を確認する。

- まず**revertが本当に必要か**を切り分ける。実装自体に問題があるのではなく、レビュー指摘への対応が終わる前に早くマージされただけなら、revertせずに残りの指摘対応を軽量PR経路の追いPRとして提出する方が安全（コンフリクトが原理的に発生しない）。
- 実装自体を一旦取り下げたい等、revertが本当に必要な場合は、タイトルだけのアンカーIssueを作成し、BASE_BRANCHからrevert用ブランチを切る。`git revert -m 1 <mergeCommit> --no-edit` はそのブランチ上で実行し、commit・push・PR作成後に `activate-pr-monitor.js --no-review-manager` だけを指定して監視する。revert用PRは軽量PRではなく、Review Managerを起動しない場合もslow層とGitHub CI checksの照会を行う。軽量PR用の `--no-review-events` は付けず、監視targetの設定は `{{SHARED_SKILLS_PATH}}/gh-maestro-orchestrator/monitor-recovery.md` の手順に従う。BASE_BRANCHへrevertコミットを直接追加してはならない。**このとき、元になった作業ブランチをそのまま延長させて指摘対応や再提出をさせてはならない。** そのブランチはrevertされたコミットの子孫であり続けるため、BASE_BRANCH側の「削除」とブランチ側の「追記」が同じファイルで必ず衝突する。revert後に作業を続けさせる場合は、revert後のBASE_BRANCHから新しくブランチを切って必要な差分を再適用させること。
- どうしても元のブランチをmerge/rebaseで復元させる場合、**revert後に一切触っていない新規追加ファイルは、コンフリクト一覧に出ないまま3-way mergeが無言で「削除」を採用することがある**（共通祖先＝revert前のマージ元コミット、BASE_BRANCH側＝削除、ブランチ側＝無変更、という組み合わせで自動的に削除が選ばれるため）。復元後はコーダーに`git diff <revert前の直前コミット> -- <変更ファイル一覧>`で無差分を確認させてからcommitさせること。
