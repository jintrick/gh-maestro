#!/usr/bin/env node
'use strict';
// headless-relay.js — headless-shim.js を起動してすぐ終了する中継プロセス
//
// 配送側（受信監視の plugin monitor）が shim を直接起動すると、Claude Code の /exit で
// 受信監視がプロセスツリーごと止められたときにワーカーも止まる。この中継が先に終了する
// ことで、shim は受信監視のプロセスツリーから外れる。
// 理由と経緯: docs/adr/0075-resumed-workers-detached-from-monitor-tree.md

const { spawn } = require('./child-process');

const USAGE = `headless-relay.js — headless-shim.js を起動してすぐ終了する中継プロセス（gh-maestro内部用）

Usage: node headless-relay.js < request.json

標準入力の JSON {"shimArgs": [<shim.jsのパス>, ...], "cwd": "<dir>"} を受け取り、
detached で起動して {"pid": N} を標準出力へ1行出し、終了コード0で終わる。
入力の不正と起動失敗は標準エラーへ理由を出して終了コード1。
環境変数は自身のものをそのまま引き継ぐ。shared/headless-launch.js が内部的に起動する。`;

function fail(message) {
  process.stderr.write(`headless-relay: ${message}\n`);
  process.exit(1);
}

function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    process.stdout.write(USAGE + '\n');
    return;
  }
  if (args.length !== 0) fail('引数は取りません');
  if (process.stdin.isTTY) fail('標準入力がTTYです');
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { input += chunk; });
  process.stdin.on('end', () => {
    let request;
    try { request = JSON.parse(input); } catch (error) { return fail(`入力を解析できません: ${error.message}`); }
    if (!request || !Array.isArray(request.shimArgs) || request.shimArgs.length === 0
        || !request.shimArgs.every((arg) => typeof arg === 'string')
        || typeof request.cwd !== 'string' || !request.cwd) {
      return fail('入力の形式が不正です');
    }
    let child;
    try {
      child = spawn(process.execPath, request.shimArgs, {
        cwd: request.cwd, detached: true, windowsHide: true, stdio: 'ignore',
      });
    } catch (error) {
      return fail(`起動に失敗しました: ${error.message}`);
    }
    child.once('error', (error) => fail(`起動に失敗しました: ${error.message}`));
    child.once('spawn', () => {
      process.stdout.write(`${JSON.stringify({ pid: child.pid })}\n`);
      child.unref();
    });
  });
}

main();
