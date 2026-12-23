// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runPanel } from './panel-vm.mjs';
import { fixture } from './fixture.mjs';

const read=name=>readFileSync(new URL('../panel/'+name,import.meta.url),'utf8');
const app=read('app.js');
const extra=['fr','ja','it','ru'];
const pack=code=>JSON.parse(read(code+'.json'));
const serve=async url=>({ok:true,json:()=>pack(url.slice(7,-5))});
function panel(languages,saved,fetch=serve){
  const events={},els={},options=['system','zh-CN','en',...extra].map(locale=>({
    dataset:{locale},setAttribute(_,value){this.active=value==='true';}
  }));
  const $=id=>els[id]??={style:{}};
  $('languageDialog').querySelectorAll=()=>options;
  const document={
    documentElement:{},body:{style:{}},createTreeWalker:()=>({nextNode:()=>false}),
    querySelectorAll:()=>[],querySelector:()=>null,addEventListener:(k,v)=>events[k]=v
  };
  const localStorage={
    getItem:()=>saved,
    setItem:(_,value)=>{saved=value;}
  };
  let redraws=0;
  const ui=runPanel('({uiLanguage,tr,panelStatus,english})',{
    $,fetch,AbortSignal,localStorage,document,NodeFilter:{},window:{addEventListener:(k,v)=>events[k]=v}
  },languages);
  const ready=ui.uiLanguage.mount(()=>redraws++);
  return {...ui,ready,events,document,$,options,localStorage,get saved(){return saved;},get redraws(){return redraws;}};
}

test('language follows the first supported preference, falls back to English and respects an explicit choice',()=>{
  for(const [languages,saved,expected] of [
    [['de','zh-HK','en-US'],null,'zh-CN'],[['zh-TW'],'system','zh-CN'],[['en-GB','zh-CN'],null,'en'],
    [['de'],null,'en'],[[],null,'en'],[['zh-Hans'],'bogus','zh-CN'],[['en'],'zh-CN','zh-CN'],[['zh'],'en','en']
  ]){
    const ui=panel(languages,saved);
    assert.equal(ui.document.documentElement.lang,expected);
    assert.equal(ui.document.title,expected==='en'?'FoxHub · Chats':'FoxHub · 群聊');
    assert.equal(ui.options.filter(o=>o.active).length,1);
  }
});

test('switch immediately, persist locally, resume system changes, defer other tabs while editing',()=>{
  const preferences=['zh-CN'];
  const ui=panel(preferences);
  assert.equal(ui.options[0].active,true);
  ui.options[2].onclick();
  assert.equal(ui.tr('发送'),'Send');
  assert.equal(ui.saved,'en');
  assert.equal(panel(preferences,ui.saved).uiLanguage.locale,'en');
  ui.events.languagechange();
  assert.equal(ui.tr('发送'),'Send');
  ui.options[0].onclick();
  assert.equal(ui.saved,'system');
  assert.equal(ui.tr('发送'),'发送');
  preferences[0]='en-US';ui.events.languagechange();
  assert.equal(ui.tr('发送'),'Send');
  ui.document.querySelector=()=>({});
  ui.events.storage({key:'foxhub-ui-language',newValue:'zh-CN'});
  assert.equal(ui.tr('发送'),'Send');
  ui.document.querySelector=()=>null;ui.events.close();
  assert.equal(ui.tr('发送'),'发送');
  assert.equal(ui.redraws,4);
  ui.localStorage.setItem=()=>{throw Error('unavailable');};
  ui.options[2].onclick();
  assert.equal(ui.$('languageStatus').hidden,false);
  assert.equal(ui.tr('发送'),'Send');
});

test('static UI, dynamic labels and format slots have English translations',()=>{
  const {english,tr}=panel(['en']);
  const keys=new Set();
  for(const m of read('index.html').matchAll(/(?:title|placeholder|aria-label)="([^"]+)"|>([^<>]+)</g)){
    const label=(m[1]||m[2]).trim();
    if(/\p{Script=Han}/u.test(label)&&!['简体中文','日本語'].includes(label))keys.add(label);
  }
  for(const src of [app,read('git.js')]){
    for(const [,key] of src.matchAll(/\b(?:tr|hint)\('((?:[^'\\]|\\.)*)'/g)){
      if(key)keys.add(key.replaceAll('\\n','\n'));
    }
  }
  for(const key of keys)assert.ok(Object.hasOwn(english,key),key);
  const slots=s=>[...s.matchAll(/\{(\d+)\}/g)].map(m=>m[1]).sort();
  for(const [key,value] of Object.entries(english)){
    assert.deepEqual(slots(key),slots(value),key);
    assert.doesNotMatch(value,/\p{Script=Han}/u,key);
  }
  assert.equal(tr('{0} 位成员',1),'1 member');
  assert.equal(tr('{0} 位成员',2),'2 members');
  assert.equal(tr('归档「{0}」','发送 {0} $&'),'Archive “发送 {0} $&”');
  assert.equal(tr('unknown key'),'unknown key');
});

test('every menu language has a complete local catalog with matching placeholders',async()=>{
  const {english}=panel(['en']);
  const codes=[...read('index.html').matchAll(/data-locale="([^"]+)"/g)].map(m=>m[1]);
  assert.deepEqual(codes,['system','zh-CN','en',...extra]);
  const slots=s=>[...s.matchAll(/\{(\d+)\}/g)].map(m=>m[1]).sort();
  for(const code of extra){
    const dict=pack(code);
    assert.deepEqual(Object.keys(dict).sort(),Object.keys(english).sort(),code);
    const ui=panel(['en'],code);
    await ui.ready;
    for(const [key,value] of Object.entries(dict)){
      assert.equal(typeof value,'string',key);
      if(key!=='个')assert.ok(value.trim(),key);
      if(code!=='ja')assert.doesNotMatch(value,/\p{Script=Han}/u,key);
      // These locales, like English, separate words and sentences with spaces.
      // UI fragments can touch a label, an operation ID or a service diagnostic.
      if(['fr','it','ru'].includes(code)){
        if(english[key].endsWith(' '))assert.match(value,/ $/,`${code} missing trailing space in ${key}`);
        if(english[key].startsWith(' '))assert.match(value,/^[\s\p{P}]/u,`${code} missing separator in ${key}`);
      }
      assert.deepEqual(slots(value),slots(key),key);
      assert.equal(value.split('\n').length,key.split('\n').length,key);
      for(const [,n,forms] of value.matchAll(/\{(\d+):([^{}]+)\}/g)){
        assert.ok(slots(key).includes(n),key);
        assert.ok(forms==='s'||forms.split('|').length===(code==='ru'?3:2),key);
      }
      assert.doesNotMatch(ui.tr(key,2,3,4,5),/\{\d+[:}]/,key);
    }
    const user='发送 $& {0}';
    assert.ok(ui.tr('归档「{0}」',user).includes(user));
    assert.equal(ui.panelStatus('本地落后 2 个提交，请先同步。'),ui.tr('本地落后 {0} 个提交，请先同步。',2));
    assert.equal(ui.panelStatus('host: 发送'),'host: 发送');
  }
});

test('plugin notices, Git filters and compound errors keep their separators',async()=>{
  const handoff=app.slice(app.indexOf('const handoffWarning='),app.indexOf('let handoffView='));
  const describe=runPanel('(tr,card)=>{'+handoff+'\nreturn handoffText(card,{plugin:true});}');
  const git=read('git.js');
  const filters=git.slice(git.indexOf('const kinds='),git.indexOf('const button='));
  const render=runPanel('tr=>{'+filters+'\nrenderFilters([]);return filters.innerHTML;}',{
    document:{createElement:()=>({setAttribute(){}})},list:{before(){}}
  });
  for(const code of ['en','fr','it','ru']){
    const {tr,ready,panelStatus}=panel([code]);
    await ready;
    const card={capabilities:{send:true},handoff_recent:false};
    const text=describe(tr,card);
    assert.ok(text.startsWith(tr('已授权。').trimEnd()+' '),code);
    assert.doesNotMatch(text,/\.\p{L}/u,code);
    assert.ok(text.includes('FoxHub-DSH'),code);
    const timeout='Git 网络传输超时，请检查服务器、网络和代理。';
    const warning='推送结果待核实，请先检查远端。';
    assert.equal(panelStatus(timeout+warning),tr(timeout).trimEnd()+' '+tr(warning),code);
    const html=render(tr);
    for(const kind of ['变更','新增','删除']){
      assert.ok(html.includes('title="'+tr('只看').trimEnd()+' '+tr(kind)+'"'),code+' '+kind);
    }
    for(const key of ['，稍后重试将复用同一操作不重复创建）','，稍后可用换绑绑定）']){
      assert.match(tr(key),/^\)\. /,code);
    }
  }
});

test('Italian uses distinct labels for pushing commits and sending chat messages',async()=>{
  const ui=panel(['it']);
  await ui.ready;
  assert.equal(ui.tr('发送'),'Invia');
  assert.equal(ui.tr('推送'),'Push');
  assert.equal(ui.tr('提交并推送'),'Commit e push');
});

test('regional preferences, lazy loading, caching, and returning to system language',async()=>{
  const prefs=['de','FR_ca','en-US'];
  const urls=[];
  const ui=panel(prefs,null,url=>{urls.push(url);return serve(url);});
  await ui.ready;
  assert.equal(ui.tr('发送'),'Envoyer');
  assert.deepEqual(urls,['/panel-fr.json']);
  for(const tag of ['ja-JP','it-CH','ru-RU','fr-FR']){
    prefs[1]=tag;
    await ui.events.languagechange();
    assert.equal(ui.document.documentElement.lang,tag.slice(0,2));
    assert.equal(ui.document.title,pack(tag.slice(0,2))['FoxHub · 群聊']);
  }
  assert.equal(urls.length,4);
  await ui.options[4].onclick();
  prefs[1]='ru';
  await ui.events.languagechange();
  assert.equal(ui.saved,'ja');
  assert.equal(ui.tr('发送'),'送信');
  await ui.options[0].onclick();
  assert.equal(ui.tr('发送'),'Отправить');
  const local=panel(['zh-CN'],null,url=>{urls.push(url);return serve(url);});
  await local.options[2].onclick();
  assert.equal(urls.length,4);
});

test('member counts use locale-specific noun forms',async()=>{
  for(const [code,counts] of Object.entries({
    ru:{1:'1 участник',2:'2 участника',5:'5 участников',11:'11 участников',21:'21 участник',22:'22 участника',115:'115 участников'},
    fr:{1:'1 membre',2:'2 membres'},ja:{1:'1 人',5:'5 人'},it:{1:'1 membro',2:'2 membri'}
  })){
    const ui=panel([code]);
    await ui.ready;
    for(const [n,value] of Object.entries(counts))assert.equal(ui.tr('{0} 位成员',Number(n)),value);
  }
});

test('skipped archive groups use singular and plural forms',async()=>{
  const skipped='有 {0} 个群存在未发送的草稿或正在发送，没有自动勾选；可以单独勾选。';
  for(const [code,forms] of Object.entries({
    fr:{1:'groupe',2:'groupes'},it:{1:'gruppo',2:'gruppi'},
    ru:{1:'группу',2:'группы',5:'групп',11:'групп',21:'группу'}
  })){
    const ui=panel([code]);
    await ui.ready;
    for(const [n,noun] of Object.entries(forms)){
      assert.ok(ui.tr(skipped,Number(n)).includes(n+' '+noun+' '),code+' '+n);
    }
  }
});

test('late responses cannot replace a newer choice or interrupt an open editor',async()=>{
  const gate=Promise.withResolvers();
  let requests=0;
  const ui=panel(['en'],null,async url=>{requests++;await gate.promise;return serve(url);});
  const pending=ui.options[3].onclick();
  const again=ui.options[3].onclick();
  await ui.options[1].onclick();
  gate.resolve();
  await Promise.all([pending,again]);
  assert.equal(requests,1);
  assert.equal(ui.tr('发送'),'发送');
  assert.equal(ui.saved,'zh-CN');
  const late=ui.options[4].onclick();
  ui.document.querySelector=()=>({});
  await late;
  assert.equal(ui.tr('发送'),'发送');
  ui.document.querySelector=()=>null;
  await ui.events.close();
  assert.equal(ui.tr('发送'),'送信');
});

test('a missing language pack falls back visibly and can be retried without a reload',async()=>{
  let attempts=0;
  const ui=panel(['fr'],'fr',url=>++attempts===1?{ok:false,status:404}:serve(url));
  await ui.ready;
  assert.equal(ui.document.body.style.visibility,'');
  assert.equal(ui.tr('发送'),'Send');
  assert.equal(ui.saved,'fr');
  assert.equal(ui.$('languageError').hidden,false);
  await ui.options[3].onclick();
  assert.equal(ui.tr('发送'),'Envoyer');
  assert.equal(ui.$('languageError').hidden,true);
});

test('file groups and commit previews use the current language without changing paths',()=>{
  const git=read('git.js');
  const section=(a,b)=>git.slice(git.indexOf(a),git.indexOf(b));
  const src=section('const filesSelected=','const button=')+
    section('function renderFile(','function renderLocal(')+section('function fileList(','async function ignoreFile(')+
    'files=>[renderFiles("working",files), fileList(files)]';
  const draw=runPanel(src,{
    document:{createElement:()=>({setAttribute(){}})},list:{before(){}},state:{},
    esc:String,shownPath:String
  },['en']);
  const files=[{path:'发送',code:'M'},{path:'保存',code:'A'},{path:'取消',code:'D'}];
  for(const html of draw(files)){
    for(const label of ['Modified','Added','Deleted'])assert.ok(html.includes(label+' · 1'));
    for(const file of files)assert.ok(html.includes(file.path));
  }
});

test('the default owner label is localized without renaming edited cards',()=>{
  const display=runPanel(app.slice(app.indexOf('const displayName='),app.indexOf('const adapterNames='))+
    'displayName',{},['en']);
  assert.equal(display({id:'owner',name:'我',revision:1}),'Me');
  assert.equal(display({id:'owner',name:'我',revision:2}),'我');
  assert.equal(display({id:'agent-a',name:'发送',revision:1}),'发送');
});

test('English receipts distinguish claiming, acceptance, delivery and a verified read',()=>{
  const code=app.slice(app.indexOf('const states='),app.indexOf('function routeLabel('));
  const render=runPanel(code+'\nreceipts',{esc:String,nameOf:()=> '发送',icon:()=>'',extension:true},['en']);
  const receipt=(state,transport,ack=false)=>render({deliveries:[{role:'agent-test',state,transport}],acked_by:ack?['agent-test']:[]});
  assert.match(receipt('signal'),/Session busy · waiting to be read/);
  assert.match(receipt('sent'),/发送 Delivered/);
  assert.match(receipt('handed','hand-off'),/Claimed by plugin/);
  assert.match(receipt('sent','hand-off'),/Accepted by host/);
  assert.match(receipt('sent','hand-off',true),/发送 Read/);
  assert.match(receipt('notified'),/Picked up · unconfirmed/);
  let prompt;
  const confirm=runPanel(app.slice(app.indexOf('const handoffWarning='),app.indexOf('function handoffText('))+
    app.slice(app.indexOf('const confirmHandoff='),app.indexOf("$('closeSheet').onclick"))+'confirmHandoff',
    {confirm:text=>{prompt=text;return false;}},['en']);
  assert.equal(confirm({name:'关闭',handoff_recent:false}),false);
  assert.match(prompt,/“关闭”.*Listener.*Plugin/);
  assert.match(prompt,/stop receiving messages/);
  assert.match(prompt,/last 45 seconds/);
});

test('service diagnostics keep unknown data and translate known compound messages',()=>{
  const {panelStatus}=panel(['en']);
  assert.equal(panelStatus('本地落后 1 个提交，请先同步。'),'Behind by 1 commit. Sync first.');
  assert.equal(panelStatus('正在克隆 · 阿里云 Codeup · 使用本机 SSH 密钥'),'Cloning · Alibaba Cloud Codeup · Using local SSH keys');
  assert.match(panelStatus('GitHub 未接受当前凭据。请重新登录，或检查用户名、令牌有效期和仓库权限。'),/^GitHub rejected the credentials.*repository permissions/);
  assert.equal(panelStatus('host: 原始诊断'),'host: 原始诊断');
});

test('a stale recipient list returns a stable code independent of the translated message',async t=>{
  const f=await fixture();t.after(()=>f.close());
  const {card}=await f.make('listener');
  const id=await f.create('Test',{agents:[card.id],omit:['codex','zcode']});
  const error=await f.api('/v1/groups/'+id+'/send',{body:'Test',mentions:[card.id],revision:-1},null,409);
  assert.equal(error.code,'group_members_changed');
  assert.match(panel(['en']).panelStatus(error.error),/Confirm recipients/);
});
