// SPDX-License-Identifier: AGPL-3.0-only
import { openSync, closeSync, readSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';

export function imageType(head) {
  if (head.length<16) return null;
  if (head.toString('hex',0,16)==='89504e470d0a1a0a0000000d49484452') return 'image/png';
  if (head[0]===0xff && head[1]===0xd8 && head[2]===0xff && head[3]>=0xc0 && head[3]<=0xfe)
    return 'image/jpeg';
  if (['GIF87a','GIF89a'].includes(head.toString('latin1',0,6)) && head.readUInt16LE(6) && head.readUInt16LE(8))
    return 'image/gif';
  if (head.toString('latin1',0,4)==='RIFF' && head.toString('latin1',8,12)==='WEBP' &&
      ['VP8 ','VP8L','VP8X'].includes(head.toString('latin1',12,16))) return 'image/webp';
  return null;
}

export function createAttachments(db,state,fail) {
  const lookup=db.prepare('SELECT id,name,size FROM files WHERE id=?');
  const filename=id=>join(state,'files',id);
  // File IDs are immutable. Cache just the display metadata, including for
  // pre-upgrade files. Always recheck the actual open file before serving it.
  const cache=new Map();
  function metadata(id) {
    if (cache.has(id)) return cache.get(id);
    const file=lookup.get(id);
    if (!file) return null;
    const head=Buffer.alloc(16);
    let fd;
    try {
      fd=openSync(filename(id),'r');
      const n=readSync(fd,head,0,head.length,0);
      file.is_image=!!imageType(head.subarray(0,n));
    } catch {
      // One missing attachment must not prevent the history from loading.
      return {...file,is_image:false};
    } finally { if (fd!==undefined) closeSync(fd); }
    if (cache.size>=2048) cache.delete(cache.keys().next().value);
    cache.set(id,file);
    return file;
  }
  async function preview(id,res) {
    if (!lookup.get(id)) fail(404,'附件不存在');
    const file=await open(filename(id),'r').catch(()=>fail(404,'附件不可用'));
    let stream;
    try {
      const head=Buffer.alloc(16);
      const {bytesRead}=await file.read(head,0,16,0);
      const type=imageType(head.subarray(0,bytesRead));
      if (!type) fail(415,'仅支持预览 PNG、JPEG、WebP 和 GIF 图片');
      const info=await file.stat();
      if (!info.isFile()) fail(404,'附件不可用');
      if (res.destroyed) return;
      res.writeHead(200,{'content-type':type,'content-disposition':'inline','content-length':info.size,
        'cache-control':'private, no-store','x-content-type-options':'nosniff',
        'cross-origin-resource-policy':'same-origin','content-security-policy':"default-src 'none'; sandbox"});
      stream=file.createReadStream({start:0});
      stream.on('error',()=>res.destroy());
      res.once('close',()=>stream.destroy());
      stream.pipe(res);
    } finally { if (!stream) await file.close(); }
  }
  return {metadata,preview};
}
