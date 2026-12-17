// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fixture } from './fixture.mjs';

const BUILD='foxhub-zcode-v1';
const png=readFileSync(new URL('../panel/mark.png',import.meta.url));
const jpeg=Buffer.concat([Buffer.from([255,216,255,224,0,16]),Buffer.from('JFIF\0'),Buffer.alloc(12)]);
const svg=Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><rect width="2" height="2"/></svg>');

// A group whose ZCode side is a native session. Uploads go the way the owner panel sends them.
async function bridge(f){
  const group=await f.create('附件提示',{zcode_session:'sess_'+randomUUID(),omit:['codex']});
  const upload=async(name,body)=>{
    const r=await fetch(f.url+'/panel-upload?name='+encodeURIComponent(name),{method:'POST',body});
    const o=await r.json();
    assert.equal(r.status,200,o.error);
    return o.file;
  };
  return {
    upload,
    send:(body,file_ids=[])=>f.api('/v1/groups/'+group+'/send',{mentions:['zcode'],body,file_ids,idempotency_key:randomUUID()}),
    prompt:async()=>(await f.api('/v1/extension/next?wait=0&build='+BUILD,null,f.tokens.zcode)).task.prompt,
  };
}
// Only the part of a prompt that describes attachments.
const noteOf=prompt=>{
  const at=prompt.indexOf('附件（');
  assert.ok(at>0,'prompt carries no attachment note');
  return prompt.slice(at,prompt.indexOf('\n（经原生扩展通道'));
};

test('the native prompt marks picture attachments and says they are read before ack, through hub_read first',async()=>{
  const f=await fixture();
  try {
    const b=await bridge(f);
    const image=await b.upload('粘贴图片.png',png),photo=await b.upload('照片.jpeg',jpeg);
    const notes=await b.upload('说明.txt',Buffer.from('hello')),vector=await b.upload('其实是矢量图.png',svg);
    await b.send('请看这张图',[image.id,notes.id,vector.id,photo.id]);
    const prompt=await b.prompt();
    const [header,...lines]=noteOf(prompt).split('\n');
    for(const part of ['4 个','先用 hub_read 直接查看画面','没带回画面再用 hub_file_save 保存后打开','看过画面内容才算读完，之后才 hub_ack','GET /v1/files/<id>/download'])
      assert.ok(header.includes(part),header);
    assert.ok(header.indexOf('hub_read')<header.indexOf('hub_file_save'),'the way that needs no file comes first');
    assert.doesNotMatch(header,/必须保存|落盘/,'saving the picture is a fallback, not a requirement');
    // The mark follows the bytes, not the name.
    assert.deepEqual(lines,[
      `- ${image.id} 粘贴图片.png (${png.length}B) [图片]`,
      `- ${notes.id} 说明.txt (5B)`,
      `- ${vector.id} 其实是矢量图.png (${svg.length}B)`,
      `- ${photo.id} 照片.jpeg (${jpeg.length}B) [图片]`,
    ]);
    assert.ok(prompt.includes('seq=1：请看这张图\n附件（'),'the note follows the body of its own message');
  } finally {f.close();}
});

test('a message without attachments carries no attachment note',async()=>{
  const f=await fixture();
  try {
    const b=await bridge(f);
    await b.send('只有文字');
    const prompt=await b.prompt();
    assert.ok(prompt.includes('seq=1：只有文字\n'));
    assert.doesNotMatch(prompt,/附件（|hub_read 直接|\[图片\]/);
  } finally {f.close();}
});

test('an attachment whose bytes are gone is still listed, without the picture mark',async()=>{
  const f=await fixture();
  try {
    const b=await bridge(f);
    const image=await b.upload('丢了字节.png',png);
    rmSync(join(f.dir,'files',image.id));
    await b.send('看图',[image.id]);
    assert.deepEqual(noteOf(await b.prompt()).split('\n').slice(1),[`- ${image.id} 丢了字节.png (${png.length}B)`]);
  } finally {f.close();}
});
