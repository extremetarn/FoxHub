// SPDX-License-Identifier: AGPL-3.0-only
// The CLI's "name" can be the entire first user turn. Only use a title
// explicitly recorded as metadata, or the group in FoxHub's own wizard text.
import { closeSync, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const wizard = /^\[FoxHub\]\s*这个会话由群「([^「」\r\n]{1,128})」的创建向导建立/;
const machine = /^(?:foxhub-[a-f0-9]{32}|\[FoxHub\]|[a-f0-9-]{32,36}$)/i;
const clean = raw => {
  if (typeof raw !== 'string') return '';
  const title = raw.replace(/[\p{Cc}\p{Cf}]/gu,' ').replace(/\s+/g,' ').trim();
  if (!title || machine.test(title) || /[\\/]|:\/\/|(?:bearer|password|token|secret|api[_ -]?key)\s*[:= ]|[a-f0-9]{32,}/i.test(title)) return '';
  const letters = Array.from(title);
  return letters.length>32 ? letters.slice(0,31).join('')+'…' : title;
};

function metadata(session,config) {
  const {sessionId,cwd} = session;
  if (!uuid.test(sessionId)) return {};
  // Only probe the exact session in its own workspace. Never search other
  // projects. A different Claude layout just falls back to the CLI metadata.
  const folder = resolve(cwd).replace(/[^a-zA-Z0-9]/g,'-');
  const dir = join(config,'projects',folder);
  const file = join(dir,sessionId+'.jsonl');
  let fd;
  try {
    if (!lstatSync(dir).isDirectory() || !lstatSync(file).isFile()) return {};
    fd = openSync(file,'r');
    const {size,mtimeMs} = fstatSync(fd);
    const titles = {};
    // Bound I/O even on multi-GB conversations. Do not parse message records.
    for (const [offset,length] of size<=20480 ? [[0,size]] : [[0,4096],[size-16384,16384]]) {
      const buf = Buffer.alloc(length);
      const n = readSync(fd,buf,0,length,offset);
      const lines = buf.toString('utf8',0,n).split('\n');
      if (offset) lines.shift();
      for (const line of lines) {
        if (!/^\{"type":"(?:custom-title|ai-title)"/.test(line) || line.length>2048) continue;
        let row;
        try { row=JSON.parse(line); } catch { continue; }
        if (row.sessionId!==sessionId) continue;
        if (row.type==='custom-title') titles.custom=clean(row.customTitle);
        if (row.type==='ai-title') titles.auto=clean(row.aiTitle);
      }
    }
    return {title:titles.custom || titles.auto,mtimeMs};
  } catch { return {}; }
  finally { if (fd!==undefined) closeSync(fd); }
}

function stamp(value) {
  if (!Number.isFinite(value) || value<=0) return '';
  const d = new Date(value);
  if (!Number.isFinite(d.getTime())) return '';
  const pad = x=>String(x).padStart(2,'0');
  const year = d.getFullYear()===new Date().getFullYear() ? '' : d.getFullYear()+'/';
  return year+pad(d.getMonth()+1)+'/'+pad(d.getDate())+' '+pad(d.getHours())+':'+pad(d.getMinutes());
}

export function sessionLabel(s,group,config=process.env.CLAUDE_CONFIG_DIR || join(homedir(),'.claude')) {
  const meta = metadata(s,config);
  const groupName = clean(group);
  // A later rebind must not rename an identifiable conversation.
  const title = meta.title || clean(s.customTitle) || clean(wizard.exec(s.name)?.[1]) || groupName;
  const kind = s.kind==='interactive' ? '交互' : s.kind==='background' ? '后台' : s.kind==='desktop' ? '桌面' : '会话';
  const time = stamp(meta.mtimeMs) || (stamp(s.startedAt) && '启动 '+stamp(s.startedAt));
  return [title,kind,time,s.sessionId.slice(0,8)].filter(Boolean).join(' · ');
}
