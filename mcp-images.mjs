// SPDX-License-Identifier: AGPL-3.0-only
import { imageType, previewLimit } from './attachments.mjs';

// Limit work per inbox page, including failed attempts. The Hub accepts much
// larger attachments than a single model/tool response can reasonably carry.
const byteLimit=8*1024*1024, imageLimit=8;

async function download(base,token,file,signal,compact) {
  const response=await fetch(`${base}/v1/files/${file.id}/download${compact?'?preview=1':''}`,{
    headers:{authorization:'Bearer '+token},redirect:'error',signal
  });
  if(!response.ok){
    await response.body?.cancel();
    return null;
  }
  // The file may have changed since its metadata was cached. Never buffer
  // more than the announced size, or infer a MIME type from the file name.
  const bytes=Buffer.alloc(compact?file.preview_size:file.size);
  let offset=0;
  for await(const chunk of response.body){
    if(offset+chunk.length>bytes.length)return null;
    bytes.set(chunk,offset);
    offset+=chunk.length;
  }
  const mimeType=offset===bytes.length&&imageType(bytes);
  return mimeType?{type:'image',mimeType,data:bytes.toString('base64')}:null;
}

// The first content block remains parseable JSON. Only download attachments
// named by this scoped inbox response, using the same recipient's credentials.
export async function inboxContent(page,base,token,{compact=false}={}) {
  const images=[],index=[],seen=new Map();
  let remaining=byteLimit,attempts=0,signal;
  for(const message of page.messages??[]){
    const ids=new Set(message.file_ids);
    for(const file of message.files??[]){
      if(!file.is_image||!ids.has(file.id)||!/^[a-f0-9-]{36}$/.test(file.id))continue;
      if(!seen.has(file.id)){
        let block=null;
        const limit=compact?Math.min(remaining,previewLimit):remaining;
        const preview=file.size>limit&&file.preview_size>0&&file.preview_size<=previewLimit;
        const size=preview?file.preview_size:file.size;
        if(attempts<imageLimit&&Number.isSafeInteger(size)&&size>=16&&size<=limit){
          attempts++;
          remaining-=size;
          signal??=AbortSignal.timeout(8000);
          try { block=await download(base,token,file,signal,preview); }
          catch { /* Preserve the page and report the unavailable image below. */ }
        }
        seen.set(file.id,{content_index:block?images.push(block):null,...(preview&&block?{preview:true}:{})});
      }
      index.push({group_id:message.group_id,seq:message.seq,id:file.id,...seen.get(file.id)});
    }
  }
  const value=index.length?{...page,inline_images:index}:page;
  if(index.some(item=>item.content_index===null))
    value.image_notice='部分图片过大、超出本页限额或暂不可用。请按附件 ID 读取原图，确实看过后再确认已读。';
  return [{type:'text',text:JSON.stringify(value)},...images];
}
