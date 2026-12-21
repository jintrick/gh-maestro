---
normative-file: AGENTS.md
---

# 監視ペインの分割元ペインが消滅しているときは、同じ接続先の呼び出し元ペインへ自動で決め直す

## 決めたこと

監視ペインの記録（`status-pane.json`）が指す WezTerm 接続先（`unixSocket`）が生存しており、記録の監視ペイン（`paneId`）と分割元ペイン（`targetPaneId`）がどちらもその接続先に存在しないとき、呼び出し元の `getCurrentPaneTarget()` が返す `{ unixSocket, targetPaneId }` が次の条件をすべて満たす場合に限り、分割元ペインを呼び出し元のペインへ自動で決め直して監視ペインを作り直す。

1. `currentTarget.unixSocket` が記録の `unixSocket` と一致する（同一の WezTerm 接続先である）。
2. `currentTarget.targetPaneId` がその接続先に生存している（`isPaneAlive` で確認できる）。

記録の `targetPaneId` が生存している場合は、従来どおり呼び出し元の環境変数に依存せず記録の `targetPaneId` を分割元として使う（#549）。また、呼び出し元の接続先が異なる場合、呼び出し元ペインの生存を確認できない・存在しない場合、または接続先への照会自体が失敗した場合は、作成せず fail-closed で停止する。

## なぜ

orchestrator を同じ WezTerm ウィンドウ内で別のペインに起動し直すと、WezTerm 接続先は生存したまま、記録された監視ペインと旧 orchestrator ペイン（`targetPaneId`）の両方が消滅した状態になる。この状態では接続先が生きているため ADR 0040 の再作成条件に当たらず、消滅した `targetPaneId` に対して `wezterm cli split-pane` を繰り返して失敗し続けていた（esona で 2026-12-08 と 2026-12-21 に発生）。

ヘッドレスワーカーが `msg-send.js` を呼ぶ場合、ワーカーは独立した WezTerm ペインを持たず起動元 orchestrator の `WEZTERM_PANE` と `WEZTERM_UNIX_SOCKET` を継承する。旧 orchestrator ペインから起動されたワーカーの `WEZTERM_PANE` は既に消滅しているため条件 2 の生存確認で除外され、現 orchestrator ペインから起動されたワーカーの `WEZTERM_PANE` は現 orchestrator ペインを指すため正しい分割元になる。

## 却下した案

記録の `targetPaneId` が消滅している場合に自動再バインドせず、エラーを出して人間の手動復旧操作を待つ案。ADR 0040 と同様、監視ペインが必要になるのはワーカー起動時や報告送信時であり、orchestrator ペインを開き直すたびに監視ペインが出なくなるのは運用に支障がある。同一接続先かつ呼び出し元ペイン生存を条件とすることで、#549 が防ごうとした別ウィンドウ・別接続先への誤作成を防ぎながら自動で復旧できる。
