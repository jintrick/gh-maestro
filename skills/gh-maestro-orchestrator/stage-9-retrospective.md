---
signals:
  - notify:PR_MERGED
---
# 工程 9. 反省会と後始末【必須】

このファイルは、同じIssueを担当するorchestratorが工程9で実行する手順の正本である。人間への発言と工程横断の不変条件はSKILL.mdに従う。

入口: stage-8の確認後。待つもの: 素案を提示した場合は素案への人間の返答。次: finalize完了で終了。

## 9-[1/3] 分析対象【必須】

レビューでcoderへ転送したBLOCKER・命名修正、保留Issueに積んだSUGGESTION、発動したスパイラル検知を集める。実装者本人を反省会に参加させる。反省会が完了するまでワーカーを削除しない。

## 9-[2/3] 実施判断【必須】

分析対象が1件以上なら実施し、`retrospective.md` に従う。素案を提示する前に、同スキル断片の影響範囲と弊害の事前調査を完了する。提案が1件以上なら素案を提示し、人間の返答があるまで次へ進まない。提案が0件なら素案を投稿せず、人間にも尋ねずに9-[3/3]へ進む。

分析対象が0件の場合は、人間に尋ねず反省会をスキップし、`工程9-[2/3]` とだけ名乗る。

## 9-[3/3] 決定記録と後始末【必須】

反省会を実施した場合は、人間の判断と承認済み対応を反映した決定事項本文（提案が0件なら、見送った指摘と今回限りの個別判断だけを載せた本文）を `/tmp/retro-decision-<N>.md` に書き、`finalize-issue.js` に渡す。`finalize-issue.js` がこの本文をIssueへ投稿してから後始末する。投稿に失敗した場合は後始末されない。人間の判断や承認済み作業が未完了ならfinalizeを行わない。

```sh
node "{{SCRIPTS_PATH}}/write-draft.js" /tmp/retro-decision-<N>.md --stdin <<'EOF'
<決定事項>
EOF
node "{{SCRIPTS_PATH}}/finalize-issue.js" --issue <N> --repo $REPO --workspace $WORKSPACE --decision-file /tmp/retro-decision-<N>.md
```

反省会をスキップした場合は、記録を残さず後始末だけを行う。

```sh
node "{{SCRIPTS_PATH}}/finalize-issue.js" --issue <N> --repo $REPO --workspace $WORKSPACE
```
