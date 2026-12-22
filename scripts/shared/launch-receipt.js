'use strict';
// launch-receipt.js — 配送で再開するワーカーの「起動したか」を記録するファイル。
//
// 配送側は起動の前に cursor.json へ予定（inFlightDelivery）を書き、headless-shim.js は
// エージェントを起動する前にここへ `launched` を書く。予定が残ったまま配送側が止められた
// 場合、次の配送側は同じパスへ `cancelled` を書こうとする。どちらも「まだ無いときだけ作る」
// ので、起動した／起動していないのどちらか一方だけが確定する。
//
// require されるだけのモジュール（CLIエントリポイントなし）のため --help 対象外
// （skill-asset-help ルール準拠）。

const fs = require('fs');
const path = require('path');

/**
 * 記録を「まだ無いときだけ」作る。書きかけの内容が読まれないよう、一時ファイルを
 * 書き終えてから hard link で公開する。
 * @returns {boolean} 作れたら true、既にあれば false
 * @throws {Error} それ以外の書き込み失敗
 */
function createReceipt(receiptPath, record) {
  fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
  const tmp = `${receiptPath}.${process.pid}-${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(record), { encoding: 'utf8', flag: 'wx' });
  try {
    fs.linkSync(tmp, receiptPath);
    return true;
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    throw error;
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }
}

/**
 * @returns {{state:'launched', pid:number, resourceKey:string, instanceId:string}|{state:'cancelled'}}
 * @throws {Error} 読めない・形式が不正
 */
function readReceipt(receiptPath) {
  let value;
  try {
    value = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
  } catch (error) {
    throw new Error(`起動記録を読み取れません: ${receiptPath}: ${error.message}`);
  }
  if (value && value.state === 'cancelled') return value;
  if (value && value.state === 'launched' && Number.isInteger(value.pid) && value.pid > 0
      && typeof value.resourceKey === 'string' && typeof value.instanceId === 'string') {
    return value;
  }
  throw new Error(`起動記録の形式が不正です: ${receiptPath}`);
}

/**
 * 起動していなければ取り消しを確定し、起動していればその記録を返す。
 * @throws {Error} 判定できない
 */
function cancelOrRead(receiptPath) {
  if (createReceipt(receiptPath, { state: 'cancelled' })) return { state: 'cancelled' };
  return readReceipt(receiptPath);
}

module.exports = { createReceipt, readReceipt, cancelOrRead };
