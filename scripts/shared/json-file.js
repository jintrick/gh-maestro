'use strict';

// json-file.js — 外部プロセスが書き出したJSONファイルを読む共有ヘルパー。
//
// Windows上のエージェントCLIなどは、UTF-8ファイルの先頭にBOMを付けることがある。
// JSON.parseは先頭のBOMを受け付けないため、ファイル読み込みと文字列解析の両方を
// このモジュールに集約し、成果物の読み出し経路で同じ扱いにする。
//
// requireされるだけのモジュール（CLIエントリポイントなし）のため --help 対象外。

const fs = require('fs');

class JsonFileError extends Error {
  /**
   * @param {'read'|'parse'} kind
   * @param {Error} cause
   * @param {string|null} filePath
   */
  constructor(kind, cause, filePath = null) {
    super(cause && cause.message ? cause.message : String(cause), { cause });
    this.name = 'JsonFileError';
    this.kind = kind;
    this.filePath = filePath;
    if (cause && cause.code) this.code = cause.code;
  }
}

/**
 * JSON.parseに渡すUTF-8文字列から先頭のBOMを1つだけ除去する。
 * 非文字列の扱いはJSON.parseに委ね、既存の型変換・エラー挙動を保つ。
 *
 * @param {unknown} text
 * @returns {unknown}
 */
function stripUtf8Bom(text) {
  return typeof text === 'string' ? text.replace(/^\uFEFF/, '') : text;
}

/**
 * BOMを許容してJSON文字列を解析する。
 *
 * @param {unknown} text
 * @returns {unknown}
 */
function parseJsonText(text) {
  try {
    return JSON.parse(stripUtf8Bom(text));
  } catch (error) {
    throw new JsonFileError('parse', error);
  }
}

/**
 * UTF-8 JSONファイルを読み、BOMを許容して解析する。
 * ファイル読み取りエラーとJSON解析エラーをkindで明示し、元のエラーはcauseに保持する。
 * 呼び出し元はそれぞれの既存のエラー文言・フェイルクローズ契約を維持できる。
 *
 * @param {string} filePath
 * @returns {unknown}
 */
function readJsonFile(filePath) {
  let text;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    throw new JsonFileError('read', error, filePath);
  }
  try {
    return JSON.parse(stripUtf8Bom(text));
  } catch (error) {
    throw new JsonFileError('parse', error, filePath);
  }
}

/**
 * JSON の記録を読む。不在はファイルが無い（ENOENT）ときだけで、{ found: false } を返す。
 * ファイルがあれば中身が JSON の null でも { found: true, value } を返し、検証は呼び出し側で行う
 * （null を不在と取り違えないため）。構文エラー・ENOENT 以外の読み取り失敗は、
 * パスを含めて例外にする（不在へ縮退させない）。
 *
 * @param {string} filePath
 * @param {string} label 例外文に出す記録の名前
 * @returns {{ found: false } | { found: true, value: unknown }}
 */
function readRecordIfExists(filePath, label) {
  try {
    return { found: true, value: readJsonFile(filePath) };
  } catch (error) {
    if (error instanceof JsonFileError && error.kind === 'read' && error.code === 'ENOENT') {
      return { found: false };
    }
    throw new Error(`${label} の記録を読み取れません: ${filePath}: ${error.message}`, { cause: error });
  }
}

module.exports = { JsonFileError, stripUtf8Bom, parseJsonText, readJsonFile, readRecordIfExists };
