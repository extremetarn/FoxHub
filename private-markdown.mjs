// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import { accessSync, closeSync, constants, fsyncSync, lstatSync, openSync, readFileSync,
  renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, extname, isAbsolute, resolve } from 'node:path';

// File system exceptions include the private path. Only pass the error code to
// the connector, which may report failures to the hub.
function localIO(action) {
  try { return action(); }
  catch (error) {
    if (!error.code) throw error;
    const message = error.code === 'EEXIST' ? '个人文件正在写入或有遗留的 .foxhub.tmp' : '无法读写个人文件';
    throw Object.assign(Error(message), {code:error.code});
  }
}

// Only the host chooses this file. Never accept a path from a card or message.
export function privateFile(file) {
  if (typeof file !== 'string' || !isAbsolute(file) || extname(file).toLowerCase() !== '.md' ||
      /[\x00-\x1f`<>]/.test(file) || file.split(/[\\/]/).includes('..') ||
      (process.platform === 'win32' && !/^[a-z]:[\\/][^:]+$/i.test(file)))
    throw Error('请指定本机个人 Markdown 文件的绝对路径');
  const path = resolve(file);
  localIO(() => {
    for (let dir = dirname(path); dir !== dirname(dir); dir = dirname(dir)) {
      if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory())
        throw Error('个人文件目录不存在或使用了链接');
    }
  });
  return path;
}

export function readPrivate(path) {
  return localIO(() => {
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info) return null;
    if (!info.isFile() || info.nlink !== 1) throw Error('只支持无链接的个人普通文件');
    const bytes = readFileSync(path);
    if (!isUtf8(bytes) || bytes.includes(0)) throw Error('个人文件需要 UTF-8 编码');
    return bytes.toString('utf8');
  });
}

// Exclusive staging serializes competing connectors. Re-check the text under
// that lock so that an update prepared from an old snapshot cannot overwrite edits.
export function replacePrivate(path, before, after) {
  localIO(() => {
    const temp = path + '.foxhub.tmp';
    const fd = openSync(temp, 'wx', 0o600);
    let published = false;
    try {
      try {
        if (after !== null) {
          writeFileSync(fd, after);
          fsyncSync(fd);
        }
      } finally { closeSync(fd); }
      if (readPrivate(path) !== before) throw Error('个人文件刚刚发生变更，请重新同步');
      if (before !== null) {
        if (!(lstatSync(path).mode & 0o222)) throw Error('个人文件为只读');
        accessSync(path, constants.W_OK);
      }
      if (after === null) unlinkSync(path);
      else {
        renameSync(temp, path);
        published = true;
      }
    } finally {
      if (!published) unlinkSync(temp);
    }
  });
}

function readRuleBlock(version, text, eol) {
  const body = text.replace(/\r\n?/g, '\n');
  const hash = createHash('sha256').update(version + '\n' + body).digest('hex');
  return ['<!-- foxhub-read-rule:v' + version + ' sha256=' + hash + ' -->',
    body.replaceAll('\n', eol), '<!-- /foxhub-read-rule -->'].join(eol);
}

// A version identifies one fixed rule shipped with the host. The checksum
// prevents upgrading over notes inserted inside an older managed block.
export function planReadRule({file, rule}) {
  const {version, text} = rule ?? {};
  if (!Number.isSafeInteger(version) || version < 1 || typeof text !== 'string' ||
      !text.trim() || !text.isWellFormed() || text.includes('\0') || /<!--\s*\/?\s*foxhub-/i.test(text))
    throw Error('亮灯即读规则格式无效');
  const path = privateFile(file);
  const before = readPrivate(path);
  const md = before ?? '';
  const markers = md.match(/<!--\s*\/?\s*foxhub-read-rule/gi);
  let next;
  if (!markers) {
    const eol = md.includes('\r\n') ? '\r\n' : '\n';
    next = md + (md ? eol : '') + readRuleBlock(version, text, eol) + eol;
  } else {
    const block = /^<!-- foxhub-read-rule:v([1-9]\d*) sha256=[a-f0-9]{64} -->(\r?\n)([\s\S]*?)\2<!-- \/foxhub-read-rule -->$/m.exec(md);
    if (markers.length !== 2 || !block || block[0] !== readRuleBlock(block[1], block[3], block[2]))
      throw Error('亮灯即读规则区块已被修改，请检查后再接入');
    const previous = Number(block[1]);
    const replacement = readRuleBlock(version, text, block[2]);
    if (previous > version || (previous === version && replacement !== block[0]))
      throw Error('亮灯即读规则版本冲突，请检查连接器版本');
    if (previous === version) return {path, before, after:before, status:'unchanged', version};
    next = md.slice(0, block.index) + replacement + md.slice(block.index + block[0].length);
  }
  return {path, before, after:next, status:markers ? 'updated' : 'claimed', version};
}

export function ensureReadRule(options) {
  const {path,before,after,status,version} = planReadRule(options);
  if (before !== after) {
    replacePrivate(path, before, after);
    if (readPrivate(path) !== after) throw Error('亮灯即读规则写入后校验失败');
  }
  return {status,version};
}
