// SPDX-License-Identifier: AGPL-3.0-only
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

const source=readFileSync(new URL('../panel/app.js',import.meta.url),'utf8');
const section=(from,to)=>source.slice(source.indexOf(from),source.indexOf(to));
const code=section('const esc=','const paths=')+section('const card=id=>','const nameOf=id=>')+
  section('const waitMember=id=>','function renderPresence(')+section('const states=','function routeLabel(')+
  section('const accessNames=','function looks(')+section('const projectSources=','const checked=')+
  '\n({editCard,cardRow,instructions,choices,receipts,listensForMessages,refreshCardDetails,statusAvatar})';

// Execute the same markup and event handlers used by the panel, without touching a desktop session.
function panel(cards=[]){
  const controls={sheet:{open:true},content:{},error:{},sheetTitle:{},closeSheet:{},miniCards:{},cards:{},myself:{}};
  function $(id){
    if(controls[id])return controls[id];
    const tag=controls.content.innerHTML.match(new RegExp('<[^>]+id="'+id+'"[^>]*>'))?.[0];
    if(tag)return controls[id]={value:tag.match(/value="([^"]*)"/)?.[1]??'',checked:tag.includes(' checked'),
      hidden:tag.includes(' hidden'),maxLength:Number(tag.match(/maxlength="(\d+)"/)?.[1]),replaceChildren(){}};
  }
  const calls=[];
  const ui=runInNewContext(code,{$,cards,document:{querySelectorAll:()=>[]},icon:()=>'',avatar:()=>'',nameOf:id=>id,
    current:()=>({listening:cards.filter(c=>c.listening).map(c=>c.id)}),
    location:{origin:'http://localhost'},connector:'agent.mjs',nodeExecutable:'node',
    refreshGroups:async()=>{},api:async(path,body)=>{calls.push([path,JSON.parse(JSON.stringify(body))]);return {};}});
  const select=(id,value)=>{$(id).value=value;$(id).onchange();};
  const save=async()=>{await $('saveCard').onclick();assert.equal($('error').textContent,'');return calls[0][1];};
  return {...ui,$,select,save,html:()=>$('content').innerHTML};
}
const oldCard={id:'agent-codex',name:'Codex',revision:4,access:'mcp',signal:'wait',wake:1,enabled:1,project_source:'host'};

test('built-in adapters stay fixed, names never grant a native or plugin route',()=>{
  for(const [id,kind] of [['codex','原生接入'],['zcode','自治插件']]){
    const ui=panel();
    ui.editCard({id,name:'Renamed',access:id,signal:'native'});
    assert.ok(ui.html().includes(kind));
    assert.doesNotMatch(ui.html(),/id="adapterKind"|id="pluginOptions"/);
  }
  const ui=panel();
  ui.editCard(oldCard);
  assert.equal(ui.$('adapterKind').value,'listener');
  assert.match(ui.cardRow(oldCard),/监听接入 · MCP/);
  assert.equal(ui.listensForMessages(oldCard),true);
  assert.equal(ui.$('listSessions').checked,true);
  assert.equal(ui.$('createSession').checked,true);
});

test('older DSH cards retain the wait/inbox protocol until explicitly upgraded',async()=>{
  const c={...oldCard,id:'agent-dsh',name:'DSH',access:'http',project_source:'none'};
  const ui=panel();
  ui.editCard(c);
  assert.equal(ui.$('adapterKind').value,'listener');
  assert.match(ui.html(),/按 Hub 收信接口选择/);
  assert.match(ui.html(),/监听接入 · wait \/ inbox/);
  assert.match(ui.html(),/自治插件 · ready \/ result/);
  assert.match(ui.$('adapterHint').textContent,/\/wait.*\/inbox.*DSH.*Claude Code.*Antigravity/);
  assert.equal(ui.listensForMessages(c),true);
  const saved=await ui.save();
  assert.deepEqual(saved.capabilities,{});
  assert.equal(saved.access,'http');
  assert.equal(saved.signal,'wait');
  assert.equal(saved.wake,true);
  const updated=panel();
  updated.editCard({...c,capabilities:{send:true}});
  assert.equal(updated.$('adapterKind').value,'plugin');
  assert.match(updated.$('adapterHint').textContent,/DSH.*无法领取/);
});

test('a fresh card stays a listener until plugin delivery is explicitly selected',async()=>{
  const ui=panel();
  ui.editCard();
  assert.equal(ui.$('access').value,'mcp');
  assert.equal(ui.$('pluginOptions').hidden,true);
  assert.equal(ui.$('signalFields').hidden,false);
  assert.equal(ui.$('projectOptions').hidden,true);
  ui.select('adapterKind','plugin');
  assert.equal(ui.$('access').value,'http');
  assert.equal(ui.$('pluginOptions').hidden,false);
  assert.equal(ui.$('signalFields').hidden,true);
  assert.match(ui.$('adapterHint').textContent,/\/ready.+\/result/);
  assert.match(ui.html(),/GET \/v1\/agent\/signal\?scope_session=\.\.\.&amp;timeout=20/);
  assert.match(ui.html(),/handoff_pending &gt; 0.*\/ready.*信号不取消息.*不代表已读/);
  ui.$('nickname').value='Autonomous';
  ui.$('handle').value='plugin';
  ui.$('readState').checked=true;
  ui.select('projectSource','host');
  assert.equal(ui.$('projectOptions').hidden,false);
  ui.$('listSessions').checked=false;
  ui.$('createSession').checked=true;
  const saved=await ui.save();
  assert.deepEqual(saved.capabilities,{send:true,read_state:true,list_sessions:false,create_session:true});
  assert.equal(saved.signal,'pull');
  assert.equal('adapter' in saved,false);
});

test('plugin cards keep partial declarations and do not present a wait as delivery',async()=>{
  const capabilities={send:{tri_state:true},read_state:{busy:true},inspect_delivery:{hook:false},list_sessions:{limit:9}};
  const plugin={...oldCard,listening:true,capabilities,adapter:{kind:'plugin',transport:'hand-off',project_modes:['project','existing']}};
  const ui=panel();
  ui.editCard(plugin);
  assert.equal(ui.$('adapterKind').value,'plugin');
  assert.equal(ui.$('access').value,'mcp');
  assert.equal(ui.$('createSession').checked,false);
  assert.equal(ui.listensForMessages(plugin),false);
  assert.doesNotMatch(ui.cardRow(plugin),/监听中|信号监听|原生/);
  const saved=await ui.save();
  assert.deepEqual(saved.capabilities,{...capabilities,create_session:false});
  assert.equal(saved.signal,'wait');
  assert.equal(saved.wake,true);
  ui.instructions(plugin);
  assert.match(ui.html(),/GET \/v1\/agent\/signal\?scope_session=\.\.\.&amp;timeout=20/);
  assert.match(ui.html(),/handoff_pending &gt; 0.*\/ready/);
  assert.match(ui.html(),/\/v1\/agent\/ready.*\/v1\/agent\/result/);
  assert.match(ui.html(),/examples\/agent-plugin\.mjs/);
  assert.doesNotMatch(ui.html(),/你的处理器|长轮询/);
  const undo=panel();
  undo.editCard(plugin);
  undo.select('adapterKind','listener');
  assert.equal(undo.$('signalFields').hidden,false);
  assert.deepEqual((await undo.save()).capabilities,{list_sessions:{limit:9},create_session:false});
  assert.ok(plugin.capabilities.send);
});

test('live plugin contact updates the open card list without a listener indicator',()=>{
  const plugin={...oldCard,online:false,listening:true,capabilities:{send:true},
    adapter:{kind:'plugin',transport:'hand-off',project_modes:[]}};
  const listener={...oldCard,id:'agent-other',listening:true};
  const ui=panel([plugin,listener]),detail={};
  ui.$('content').querySelectorAll=()=>[{dataset:{edit:plugin.id},querySelector:()=>detail}];
  assert.equal(ui.listensForMessages(plugin),false);
  assert.doesNotMatch(ui.cardRow(plugin),/最近联系|监听中/);
  plugin.online=true;
  ui.refreshCardDetails();
  assert.doesNotMatch(ui.statusAvatar(plugin.id),/watchDot/);
  assert.match(ui.statusAvatar(listener.id),/watchDot active/);
  assert.match(detail.textContent,/插件主动领取.*最近联系/);
  assert.doesNotMatch(detail.textContent,/监听中|未监听/);
  plugin.online=false;
  ui.refreshCardDetails();
  assert.doesNotMatch(detail.textContent,/最近联系/);
});

test('project controls filter invitations and retries without losing an existing binding',()=>{
  const c={...oldCard,adapter:{kind:'listener',project_modes:['project','existing']}};
  const ui=panel([c]);
  const container={id:'members',querySelectorAll:()=>[]};
  ui.choices(container,[c.id],{[c.id]:{state:'failed',name:'Work'}});
  assert.match(container.innerHTML,/value="keep"/);
  assert.match(container.innerHTML,/value="existing"/);
  assert.doesNotMatch(container.innerHTML,/value="new"|class="soft retry"/);
  c.adapter.project_modes=['project','new'];
  ui.choices(container,[],{[c.id]:{state:'failed',name:'Work'}});
  assert.match(container.innerHTML,/class="soft retry"/);
  assert.match(container.innerHTML,/value="new"/);
  assert.doesNotMatch(container.innerHTML,/value="existing"/);
});

test('plugin hand-off, admission and ACK remain distinct in delivery history',()=>{
  const ui=panel();
  const render=(state,ack=false)=>ui.receipts({sender:'owner',acked_by:ack?['plugin']:[],
    deliveries:[{role:'plugin',state,transport:'hand-off'}]}).replace(/ title="[^"]*"/,'');
  for(const [state,label] of Object.entries({waiting:'等待插件领取',inbox:'等待插件领取',handed:'插件已领取',sent:'宿主已受理',unknown:'受理待核实'})){
    assert.ok(render(state).includes(label));
    assert.doesNotMatch(render(state),/已读/);
    assert.match(render(state,true),/plugin 已读</);
  }
});

test('a listener taking a message does not claim a wake or a read',()=>{
  const ui=panel(),message={sender:'owner',deliveries:[{role:'listener',state:'notified',transport:'long-poll'}]};
  const html=ui.receipts(message);
  assert.match(html,/监听器或收件箱接口已取走消息，会话唤醒和已读均待确认/);
  assert.match(html,/listener 已取走 · 待确认</);
  assert.match(ui.receipts({...message,acked_by:['listener']}),/listener 已读</);
});
