import assert from 'node:assert/strict';
import {test} from 'node:test';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,rmSync,statSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {PassThrough} from 'node:stream';
import {Api} from 'telegram';
import bigInt from 'big-integer';
import {parse,format,json} from '../build/args.js';
import {Guard,defaults} from '../build/policy.js';
import {policyFor,secretStore} from '../build/storage.js';
import {effective,prompt,PromptCancelledError,provisionApiCredentials,runAuth,signInWithQr,useClient} from '../build/auth.js';
import {execute,rawPlan} from '../build/telegram.js';
import {main} from '../build/main.js';

const temp = t=>{
  const dir=mkdtempSync(join(tmpdir(),'tg-yolo-test-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
};
const user=new Api.User({id:bigInt(1),username:'alice',firstName:'Alice'});
const other=new Api.User({id:bigInt(2),username:'bob',firstName:'Bob'});
const forum=new Api.Channel({id:bigInt(3),forum:true,megagroup:true,title:'Forum',date:1,username:'forum'});
const message=new Api.Message({id:11,out:true,message:'secret body',peerId:new Api.PeerUser({userId:user.id}),date:123});
const inaccessible=new Api.Message({id:11,out:false,message:'hidden body',peerId:new Api.PeerUser({userId:other.id}),date:123});
const grant=level=>({level,added_at:'2026-01-01'});
function clientMock() {
  const calls=[];
  const record=(name,value)=>async (...args)=>{calls.push([name,...args]);return value;};
  return {calls,client:{
    getEntity:async k=>String(k)==='@bob' || String(k)==='2' || k?.userId?.equals(2) ? other : String(k)==='@forum' ? forum : user,
    async *iterDialogs(){yield {entity:user,message};yield {entity:other,message:inaccessible};},
    async *iterMessages(){yield inaccessible;yield message;},
    getMessages:record('getMessages',[message]),
    getParticipants:record('getParticipants',[user]),
    invoke:async request=>{calls.push([request.className,request]);return request instanceof Api.channels.GetForumTopics ? {topics:[],count:0} : {offset:0};},
    setParseMode:mode=>calls.push(['setParseMode',mode]),
    sendMessage:record('sendMessage',message),
    editMessage:record('editMessage',message),
    deleteMessages:record('deleteMessages',[]),
    pinMessage:record('pinMessage',{}),
    unpinMessage:record('unpinMessage',{}),
    sendFile:record('sendFile',message),
    markAsRead:record('markAsRead',true),
  }};
}

for (const [alias,command,args] of [
  ['read-chat','history',['-1001']],['read-thread','thread',['-1001','1']],
  ['threads','topics',['@forum']],['discussions','topics',['@forum']],['sender','user',['@alice']]
]) test('alias '+alias,()=>assert.equal(parse([alias,...args,'--json']).command,command));
test('parser checks required arguments and per-command options',()=>{
  assert.equal(parse(['--profile','example','send','-10042','hello','--dry-run']).args[0],'-10042');
  assert.throws(()=>parse(['send']),/Usage/);
  assert.throws(()=>parse(['chats','--revoke']),/Unsupported/);
  assert.throws(()=>parse(['chats','--typo']),/Unknown option/);
});
test('JSON and human format strings retain integer precision',()=>{
  assert.deepEqual(JSON.parse(json({id:123456789012345678n})),{id:'123456789012345678'});
  assert.match(format({title:'Alice'},false),/title: "Alice"/);
});
test('policy ranks levels and applies safe default and read baseline',()=>{
  const policy=defaults();
  const guard=new Guard(policy,false,'');
  assert.throws(()=>guard.require(['1'],'read','history'));
  policy.default_chat_policy='read';
  guard.require(['1'],'read','history');
  assert.throws(()=>guard.require(['1'],'write','send'));
  policy.allowed_chats['1']=grant('write');
  guard.require(['1'],'write','send');
  assert.throws(()=>guard.require(['1'],'admin','delete'));
  policy.allowed_chats['1']=grant('admin');
  guard.require(['1'],'admin','delete');
});
test('denies and disabled actions override grants and baseline',()=>{
  const policy=defaults();
  policy.default_chat_policy='read';
  policy.allowed_chats['1']=grant('admin');
  policy.denied_chats['@alice']={};
  const guard=new Guard(policy,false,'');
  assert.throws(()=>guard.require(['1','@alice'],'read','history'));
  policy.disabled_actions.push('members');
  assert.throws(()=>guard.require(['1'],'read','members'),/disables/);
});
test('resolved grants follow canonical peers',()=>{
  const policy=defaults();
  policy.allowed_chats['@alice']={...grant('write'),peer_id:'1'};
  const guard=new Guard(policy,false,'');
  assert.equal(guard.level(['1','@newname']),'write');
  assert.equal(guard.level(['2','@alice']),'none');
});
test('upload and download limits include the boundary',()=>{
  const guard=new Guard(defaults(),false,'');
  for(const action of ['upload','download']){
    guard.size(action,50n*1048576n);
    assert.throws(()=>guard.size(action,50n*1048576n+1n));
    assert.throws(()=>guard.size(action));
  }
});
for(const [source,config,flag,env] of [['config',true,false,''],['flag',true,true,'1'],['env',true,false,'1'],['env',false,false,'true']]) {
  test('YOLO bypass via '+source+' '+env,async()=>{
    const policy=defaults();
    policy.yolo=config;
    policy.denied_chats['1']={};
    policy.disabled_actions.push('delete','upload');
    const guard=new Guard(policy,flag,env);
    assert.equal(guard.source,source);
    guard.require(['1'],'admin','delete');
    guard.size('upload',9000000000n);
    assert.equal((await rawPlan(parse(['raw','help.GetConfig']),guard)).method,'help.GetConfig');
  });
}
test('raw rejects requests when YOLO is off and accepts nested TL values',async()=>{
  await assert.rejects(rawPlan(parse(['raw','Missing']),new Guard(defaults(),false,'')),/requires YOLO/);
  const plan=await rawPlan(parse(['raw','messages.SendMessage','--params','{"peer":{"$type":"InputPeerSelf"},"message":"ok","randomId":{"$long":"123456789012345678"}}']),new Guard(defaults(),true,''));
  assert.ok(plan.request.peer instanceof Api.InputPeerSelf);
  assert.equal(plan.request.randomId.toString(),'123456789012345678');
});
test('discover redacts previews and regular chat list filters unlisted chats',async()=>{
  const {client}=clientMock();
  const guard=new Guard(defaults(),false,'');
  assert.deepEqual(await execute(parse(['chats']),guard,client),[]);
  const discovered=await execute(parse(['chats','--discover']),guard,client);
  assert.equal(discovered.length,2);
  assert.equal(discovered[0].access_level,'none');
  assert.doesNotMatch(json(discovered),/secret body|hidden body/);
});
test('global search drops unauthorized results',async()=>{
  const {client}=clientMock();
  const policy=defaults();
  policy.allowed_chats['1']=grant('read');
  const results=await execute(parse(['search','body']),new Guard(policy,false,''),client);
  assert.deepEqual(results.map(item=>item.text),['secret body']);
});
test('strict policy rejects read before fetching message content',async()=>{
  const {client,calls}=clientMock();
  await assert.rejects(execute(parse(['history','@alice']),new Guard(defaults(),false,''),client),/requires read/);
  assert.deepEqual(calls,[]);
});
test('forward must pass independent source and target checks',async()=>{
  const {client,calls}=clientMock();
  const policy=defaults();
  const input=parse(['forward','@alice','@bob','11']);
  const guard=new Guard(policy,false,'');
  policy.allowed_chats['2']=grant('write');
  await assert.rejects(execute(input,guard,client),/requires read/);
  policy.allowed_chats['1']=grant('read');
  policy.allowed_chats['2']=grant('read');
  await assert.rejects(execute(input,guard,client),/requires write/);
  assert.deepEqual(calls,[]);
  policy.allowed_chats['2']=grant('write');
  await execute(input,guard,client);
  assert.equal(calls.at(-1)[0],'messages.ForwardMessages');
});
for (const [argv,called] of [
  [['chat-info','@alice'],undefined],[['user','@alice'],undefined],[['members','@alice'],'getParticipants'],
  [['history','@alice'],'getMessages'],[['topics','@forum'],'channels.GetForumTopics'],
  [['thread','@alice','11'],'getMessages'],[['message','@alice','11'],'getMessages'],
  [['pinned','@alice'],'getMessages'],[['search','text','--chat','@alice'],'getMessages']
]) test('read '+argv[0],async()=>{
  const {client,calls}=clientMock();
  const policy=defaults();
  policy.default_chat_policy='read';
  await execute(parse(argv),new Guard(policy,false,''),client);
  assert.equal(calls.at(-1)?.[0],called);
});
for (const [argv,operation] of [
  [['send','@alice','hello'],'sendMessage'],[['edit','@alice','11','hi'],'editMessage'],
  [['delete','@alice','11'],'deleteMessages'],[['forward','@alice','@bob','11'],'messages.ForwardMessages'],
  [['react','@alice','11','👍'],'messages.SendReaction'],[['pin','@alice','11'],'pinMessage'],
  [['unpin','@alice','11'],'unpinMessage'],[['unpin','@alice','--all'],'messages.UnpinAllMessages'],
  [['mark-read','@alice'],'markAsRead'],[['raw','help.GetConfig'],'help.GetConfig']
]) test('write and dry run '+argv.join(' '),async()=>{
  const {client,calls}=clientMock();
  const guard=new Guard(defaults(),true,'');
  assert.equal((await execute(parse([...argv,'--dry-run']),guard,client)).dry_run,true);
  assert.ok(calls.every(call=>call[0]!==operation));
  await execute(parse(argv),guard,client);
  assert.equal(calls.at(-1)[0],operation);
});
test('delete refuses a message ID belonging to another peer',async()=>{
  const {client,calls}=clientMock();
  client.getMessages=async()=>[inaccessible];
  await assert.rejects(execute(parse(['delete','@alice','11']),new Guard(defaults(),true,''),client),/does not exist/);
  assert.deepEqual(calls,[]);
});
test('upload enforces size before sending and dry run leaves content untouched',async t=>{
  const {client,calls}=clientMock();
  const file=join(temp(t),'file.txt');
  writeFileSync(file,'text');
  const policy=defaults();
  policy.allowed_chats['1']=grant('write');
  policy.max_upload_mb=0;
  await assert.rejects(execute(parse(['upload','@alice',file]),new Guard(policy,false,''),client),/file size/);
  const guard=new Guard(policy,true,'');
  assert.equal((await execute(parse(['upload','@alice',file,'--dry-run']),guard,client)).bytes,4n);
  assert.deepEqual(calls,[]);
  await execute(parse(['upload','@alice',file]),guard,client);
  assert.equal(calls.at(-1)[0],'sendFile');
});
test('download enforces size and stages data without clobbering files',async t=>{
  const {client}=clientMock();
  const output=join(temp(t),'download.txt');
  const media={...message,media:{},file:{size:4,name:'test.txt'}};
  client.getMessages=async()=>[media];
  client.downloadMedia=async (_message,{outputFile,progressCallback})=>{
    writeFileSync(outputFile,'text');
    await progressCallback(4n);
    return outputFile;
  };
  const policy=defaults();
  policy.allowed_chats['1']=grant('read');
  policy.max_download_mb=0;
  await assert.rejects(execute(parse(['download','@alice','11','--out',output]),new Guard(policy,false,''),client),/file size/);
  const guard=new Guard(policy,true,'');
  assert.equal((await execute(parse(['download','@alice','11','--out',output]),guard,client)).bytes,4n);
  await assert.rejects(execute(parse(['download','@alice','11','--out',output]),guard,client),{code:'EEXIST'});
});
test('fallback credentials round trip and use private POSIX permissions',t=>{
  const file=join(temp(t),'credentials.json');
  const store=secretStore('test',file,'fallback');
  store.write({session:'synthetic'});
  assert.equal(store.read().session,'synthetic');
  if (process.platform!=='win32') assert.equal(statSync(file).mode&0o777,0o600);
  store.remove();
  assert.deepEqual(store.read(),{});
});
test('Windows Credential Manager round trip', {skip:process.platform!=='win32'},t=>{
  const store=secretStore('test-'+randomUUID());
  t.after(()=>store.remove());
  assert.deepEqual(store.read(),{});
  store.write({session:'synthetic'});
  assert.equal(store.read().session,'synthetic');
  store.remove();
  assert.deepEqual(store.read(),{});
});
test('auth-code and auth-confirm persist and clear pending session',async t=>{
  const store=secretStore('test',join(temp(t),'credentials.json'),'fallback');
  const requests=[];
  const {client}=clientMock();
  client.connect=async()=>true;
  client.disconnect=async()=>{};
  client.invoke=async request=>{
    requests.push(request);
    if(request instanceof Api.auth.SendCode) return new Api.auth.SentCode({type:new Api.auth.SentCodeTypeApp({length:5}),phoneCodeHash:'fake-hash',timeout:60});
    if(request instanceof Api.auth.SignIn) return new Api.auth.Authorization({user});
    throw Error('Unexpected request');
  };
  const create=credentials=>({client,session:{save:()=>credentials.session ? 'authorized' : 'temporary'}});
  const sent=await runAuth(parse(['auth-code','+15550100123','--api-id','123','--api-hash','a'.repeat(32)]),store,'test',{},create);
  assert.equal(sent.sent,true);
  assert.equal(store.read().pending.session,'temporary');
  await assert.rejects(runAuth(parse(['auth-confirm','+2','12345']),store,'test',{},create),/matching/);
  const result=await runAuth(parse(['auth-confirm','+15550100123','12345']),store,'test',{},create);
  assert.equal(result.account_id,'1');
  assert.equal(requests[1].phoneCodeHash,'fake-hash');
  assert.equal(store.read().session,'authorized');
  assert.equal(store.read().pending,undefined);
});
test('message output distinguishes DMs with omitted sender IDs',async()=>{
  const {client}=clientMock();
  const incoming=new Api.Message({id:12,peerId:message.peerId,date:125,message:'received'});
  const explicit=new Api.Message({id:13,peerId:message.peerId,fromId:new Api.PeerUser({userId:other.id}),date:126,message:'explicit'});
  client.getMessages=async()=>[message,incoming,explicit];
  const result=JSON.parse(json(await execute(parse(['history','@alice']),new Guard(defaults(),true,''),client)));
  assert.equal(result[0].outgoing,true);
  assert.equal(result[0].sender_id,undefined);
  assert.equal(result[1].outgoing,false);
  assert.equal(result[1].sender_id,'1');
  assert.equal(result[2].sender_id,'2');
  for (const field of ['file','reactions','topic_id','edited','pinned','views']) assert.equal(Object.hasOwn(result[1],field),false);
});
test('message output includes sender, forum, edit, reaction and file metadata',async()=>{
  const {client}=clientMock();
  const document=new Api.Document({id:bigInt(10),accessHash:bigInt(0),fileReference:Buffer.alloc(0),date:100,
    mimeType:'application/pdf',size:bigInt('9007199254740993'),dcId:1,attributes:[new Api.DocumentAttributeFilename({fileName:'notes.pdf'})]});
  const rich=new Api.Message({id:20,peerId:new Api.PeerChannel({channelId:forum.id}),fromId:new Api.PeerUser({userId:user.id}),
    date:150,editDate:151,pinned:true,views:0,message:'notes',media:new Api.MessageMediaDocument({document}),
    replyTo:new Api.MessageReplyHeader({forumTopic:true,replyToMsgId:12,replyToTopId:7}),
    reactions:new Api.MessageReactions({results:[
      new Api.ReactionCount({reaction:new Api.ReactionEmoji({emoticon:'👍'}),count:2,chosenOrder:0}),
      new Api.ReactionCount({reaction:new Api.ReactionCustomEmoji({documentId:bigInt('9007199254740999')}),count:1}),
    ]})});
  const rootReply=new Api.Message({id:21,peerId:rich.peerId,date:152,message:'root',
    replyTo:new Api.MessageReplyHeader({forumTopic:true,replyToMsgId:7})});
  Object.defineProperty(rich,'sender',{value:new Api.User({id:user.id,firstName:'Alice',lastName:'Example'})});
  Object.defineProperty(rootReply,'sender',{value:forum});
  client.getMessages=async()=>[rich,rootReply];
  const [result,root]=JSON.parse(json(await execute(parse(['thread','@forum','7']),new Guard(defaults(),true,''),client)));
  assert.equal(result.sender_name,'Alice Example');
  assert.equal(result.topic_id,7);
  assert.equal(result.reply_to,12);
  assert.equal(result.edited,151);
  assert.equal(result.pinned,true);
  assert.equal(result.views,0);
  assert.deepEqual(result.reactions,[{reaction:'👍',count:2,chosen:true},{reaction:'9007199254740999',count:1}]);
  assert.deepEqual(result.file,{name:'notes.pdf',mime_type:'application/pdf',size:'9007199254740993'});
  assert.equal(root.sender_name,'Forum');
  assert.equal(root.topic_id,7);
});
test('topics return compact objects for active and deleted topics',async()=>{
  const {client}=clientMock();
  const topic=new Api.ForumTopic({id:7,title:'Release',iconEmojiId:bigInt('9007199254740999'),topMessage:20,
    unreadCount:2,pinned:true,date:130});
  client.invoke=async()=>({topics:[topic,new Api.ForumTopicDeleted({id:8})],count:2});
  const results=await execute(parse(['topics','@forum']),new Guard(defaults(),true,''),client);
  assert.deepEqual(results,[{topic_id:7,title:'Release',icon_emoji_id:'9007199254740999',
    top_message:20,unread_count:2,closed:false,pinned:true,date:130},{topic_id:8,deleted:true}]);
});
test('access deny --resolve persists a canonical peer ID that survives a rename',async t=>{
  const {client}=clientMock();
  const config=join(temp(t),'config.json');
  const profile='test-'+randomUUID();
  const withClient=async (_saved,_verbose,executeWithClient)=>executeWithClient(client);
  const run=(...args)=>main(parse([...args,'--config',config,'--profile',profile]),withClient);
  await run('access','default','read');
  await run('access','allow','1','--level','write');
  await run('access','deny','@alice','--resolve','--label','Private');
  const {policy}=policyFor(config,profile);
  assert.deepEqual(policy.denied_chats['@alice'],{peer_id:'1',label:'Private'});
  assert.equal(policy.allowed_chats['1'],undefined);
  assert.equal(new Guard(policy,false,'').level(['1','@renamed']),'none');
});
const qrCredentials = {apiId:123,apiHash:'a'.repeat(32)};
const appPage = `
  <div class="form-group">
    <label class="control-label">App api_id:</label>
    <div><span class="form-control"><strong>123</strong></span></div>
  </div>
  <div class="form-group">
    <label class="control-label">App api_hash:</label>
    <div><span class="form-control"><strong>${qrCredentials.apiHash}</strong></span></div>
  </div>`;
const appForm = '<form id="other"><input type="hidden" name="hash" value="wrong"></form>'
  + '<form id="app_create_form"><input value="csrf" type="hidden" name="hash"></form>';
const setupPhone = '+15550100123';

function telegramPortal(responses) {
  const calls = [];
  const request = async (url,options)=>{
    assert.ok(responses.length,'Unexpected portal request');
    assert.equal(new URL(url).origin,'https://my.telegram.org');
    assert.equal(options.redirect,'manual');
    calls.push({path:new URL(url).pathname,...options});
    return responses.shift();
  };
  return {request,calls};
}

for (const createApp of [false,true]) test('portal provisioning '+(createApp ? 'creates a personal application' : 'reuses the existing application'),async()=>{
  const {request,calls}=telegramPortal([
    Response.json({random_hash:'challenge'}),
    new Response(null,{status:302,headers:[['Location','/apps'],['Set-Cookie','unrelated=example; Path=/'],['Set-Cookie','stel_token=session; HttpOnly']]}),
    ...(createApp ? [new Response(appForm),new Response(''),new Response(appPage)] : [new Response(appPage)]),
  ]);
  assert.deepEqual(await provisionApiCredentials(setupPhone,async()=> 'confirmation',request),qrCredentials);
  assert.deepEqual(calls.map(call=>call.path),createApp
    ? ['/auth/send_password','/auth/login','/apps','/apps/create','/apps']
    : ['/auth/send_password','/auth/login','/apps']);
  assert.equal(calls[0].method,'POST');
  assert.equal(calls[0].headers['X-Requested-With'],'fetch');
  assert.equal(calls[0].headers['Content-Type'],'application/x-www-form-urlencoded');
  assert.deepEqual(Object.fromEntries(calls[0].body),{phone:setupPhone});
  assert.deepEqual(Object.fromEntries(calls[1].body),{phone:setupPhone,random_hash:'challenge',password:'confirmation'});
  assert.ok(calls.slice(2).every(call=>call.headers.Cookie==='stel_token=session'));
  if (createApp) {
    const form=Object.fromEntries(calls[3].body);
    assert.match(form.app_shortname,/^tgyolo\d{6}$/);
    const {app_shortname,...fields}=form;
    assert.deepEqual(fields,{hash:'csrf',app_title:'tgYoloCli',app_url:'',app_platform:'desktop',app_desc:''});
  }
});

const modernCredentials = {apiId:123456,apiHash:qrCredentials.apiHash};
const modernAppPage = `
  <form id="app_edit_form">
    <details><summary>
      <button data-copy="149.154.167.50:443">Copy server</button>
      <button data-copy="654321">Copy DC metadata</button>
    </summary></details>
    <div class="field cred">
      <div class="k">api_id</div>
      <div class="values"><button data-copy="${modernCredentials.apiId}">Copy ID</button></div>
    </div>
    <div class="cred">
      <div class="k">App api_hash</div>
      <div class="values">
        <div class="spoiler" data-value="${modernCredentials.apiHash}"><span class="vv">••••••••••••••••••••••••••••••••</span></div>
        <button data-copy="${modernCredentials.apiHash}">Copy hash</button>
      </div>
    </div>
  </form>`;

const portalSession = ()=>[
  Response.json({random_hash:'challenge'}),
  new Response('true',{headers:{'Set-Cookie':'stel_token=session; HttpOnly'}}),
];

test('redesigned app page uses the spoiler attribute or copy button for a masked hash',async()=>{
  const hash = modernCredentials.apiHash;
  for (const page of [modernAppPage,modernAppPage.replace(`data-value="${hash}"`,''),modernAppPage.replace(`data-copy="${hash}"`,'')]) {
    const {request,calls}=telegramPortal([...portalSession(),new Response(page)]);
    assert.deepEqual(await provisionApiCredentials(setupPhone,async()=> 'confirmation',request),modernCredentials);
    assert.deepEqual(calls.map(call=>call.path),['/auth/send_password','/auth/login','/apps']);
  }
});

test('redesigned app page ignores unrelated copy data and everything in summary',async()=>{
  const page=modernAppPage.replace('api_id</div>','Identifier</div>')
    .replace('App api_hash</div>','Hash</div>');
  const {request}=telegramPortal([...portalSession(),new Response(page)]);
  assert.deepEqual(await provisionApiCredentials(setupPhone,async()=> 'confirmation',request),modernCredentials);
});

for (const [label,opening] of [
  ...[301,302,303].map(status=>['HTTP '+status,new Response(null,{status,headers:{Location:'/apps/new'}})]),
  ['a landing link',new Response('<a href="/apps/new">Create app</a>')],
]) test('portal provisioning follows '+label+' to the new app form',async()=>{
  const {request,calls}=telegramPortal([...portalSession(),opening,new Response(appForm),new Response(''),new Response(modernAppPage)]);
  assert.deepEqual(await provisionApiCredentials(setupPhone,async()=> 'confirmation',request),modernCredentials);
  assert.deepEqual(calls.map(call=>call.path),['/auth/send_password','/auth/login','/apps','/apps/new','/apps/create','/apps']);
  assert.equal(calls[3].headers.Cookie,'stel_token=session');
  assert.equal(calls[4].body.get('app_title'),'tgYoloCli');
});

test('portal provisioning does not send the session cookie to an external redirect',async()=>{
  const {request,calls}=telegramPortal([...portalSession(),new Response(null,{status:302,headers:{Location:'https://example.com/apps/new'}})]);
  await assert.rejects(provisionApiCredentials(setupPhone,async()=> 'confirmation',request),/Could not open my.telegram.org\/apps/);
  assert.equal(calls.length,3);
});

test('portal provisioning surfaces rate limits and invalid codes',async()=>{
  const limited=telegramPortal([new Response('Sorry, too many tries. Please try again later.')]);
  await assert.rejects(provisionApiCredentials(setupPhone,async()=>assert.fail('Must not prompt after rejection'),limited.request),/Sorry, too many tries/);
  const badCode=telegramPortal([Response.json({random_hash:'challenge'}),new Response('Invalid confirmation code!')]);
  await assert.rejects(provisionApiCredentials(setupPhone,async()=> 'wrong',badCode.request),/Invalid confirmation code from my.telegram.org/);
});

test('portal exposes other plain JSON error messages and suppresses markup',async()=>{
  const unexpected=telegramPortal([Response.json({text:'Please review your account settings, then retry.'})]);
  await assert.rejects(provisionApiCredentials(setupPhone,async()=>assert.fail('Must not prompt after rejection'),unexpected.request),
    /Please review your account settings, then retry\./);
  const html=telegramPortal([Response.json({text:'<b>Unexpected</b>'})]);
  await assert.rejects(provisionApiCredentials(setupPhone,async()=>assert.fail('Must not prompt after rejection'),html.request),
    {message:'my.telegram.org could not send a confirmation code.'});
});

test('auth setup --auto shows the portal JSON cooldown without prompting for a code',async t=>{
  const store=secretStore('test',join(temp(t),'credentials.json'),'fallback');
  const {request,calls}=telegramPortal([Response.json({text:'Sorry, too many tries. Please try again later.'})]);
  const provision=(phone,askCode)=>provisionApiCredentials(phone,askCode,request);
  const ask=async label=>{
    assert.equal(label,'Phone number for one-time API key setup (+...)');
    return setupPhone;
  };
  await assert.rejects(runAuth(parse(['auth','setup','--auto']),store,'test',{},
    ()=>assert.fail('Must not connect'),provision,ask),/Sorry, too many tries\. Please try again later\./);
  assert.equal(calls.length,1);
  assert.deepEqual(store.read(),{});
});

test('manual auth setup prompts for API credentials and stores them locally',async t=>{
  const store=secretStore('test',join(temp(t),'credentials.json'),'fallback');
  const prompts=[];
  const ask=async (label,hidden)=>{
    prompts.push([label,hidden]);
    return label==='API ID' ? String(qrCredentials.apiId) : qrCredentials.apiHash;
  };
  await runAuth(parse(['auth','setup']),store,'test',{},
    ()=>assert.fail('Must not connect'),async()=>assert.fail('Must not open the portal'),ask);
  assert.deepEqual(prompts,[['API ID',undefined],['API hash',true]]);
  assert.deepEqual(store.read(),qrCredentials);
});

test('auth-code on a fresh profile without app credentials does not open the portal',async t=>{
  const store=secretStore('test',join(temp(t),'credentials.json'),'fallback');
  await assert.rejects(runAuth(parse(['auth-code',setupPhone]),store,'test',{},()=>assert.fail('Must not connect'),
    async()=>assert.fail('Must not open the portal'),async()=>assert.fail('Must not prompt')),/Run tg auth setup --auto/);
});

const loginToken = token=>new Api.auth.LoginToken({expires:Math.floor(Date.now()/1000)+30,token:Buffer.from(token)});
const telegramError = errorMessage=>Object.assign(new Error(errorMessage),{errorMessage});

function qrClient(responses,passwordFailures=0) {
  const calls = [];
  let handler;
  const client = {
    addEventHandler(callback,event) {handler={callback,event};},
    removeEventHandler(callback,event) {
      assert.deepEqual({callback,event},handler);
      handler=undefined;
    },
    async invoke(request) {
      calls.push(request);
      assert.ok(responses.length,'Unexpected Telegram request');
      const response=responses.shift();
      if (response instanceof Error) throw response;
      return response;
    },
    async _switchDC(dc) {calls.push(dc);},
    async signInWithPassword(credentials,{password,onError}) {
      assert.deepEqual(credentials,qrCredentials);
      while (true) {
        await password('test hint');
        if (passwordFailures-- <= 0) return user;
        assert.equal(await onError(telegramError('PASSWORD_HASH_INVALID')),false);
      }
    },
  };
  return {client,calls,scan:()=>handler.callback(new Api.UpdateLoginToken()),hasHandler:()=>!!handler};
}

test('first login without app credentials provisions the user pair and continues to QR',async t=>{
  const store=secretStore('test',join(temp(t),'credentials.json'),'fallback');
  const {client,calls}=qrClient([new Api.auth.LoginTokenSuccess({authorization:new Api.auth.Authorization({user})})]);
  client.connect=async()=>{};
  client.disconnect=async()=>{};
  const create=credentials=>{
    assert.deepEqual(store.read(),qrCredentials);
    assert.equal(credentials.apiHash,qrCredentials.apiHash);
    return {client,session:{save:()=> 'authorized'}};
  };
  const provision=async (number,askCode)=>{
    assert.equal(number,setupPhone);
    assert.equal(await askCode(),'confirmation');
    return qrCredentials;
  };
  const ask=async label=>label.startsWith('Phone number') ? setupPhone : 'confirmation';
  const result=await runAuth(parse(['login']),store,'test',{},create,provision,ask);
  assert.equal(result.connected,true);
  assert.ok(calls[0] instanceof Api.auth.ExportLoginToken);
  assert.deepEqual(store.read(),{...qrCredentials,session:'authorized'});
});

test('bundled app pair is a fallback and supports session-only login, status and client access',async t=>{
  const appPair={apiId:54321,apiHash:'b'.repeat(32)};
  globalThis.__TG_APP_API_ID__=appPair.apiId;
  globalThis.__TG_APP_API_HASH__=appPair.apiHash;
  t.after(()=>{delete globalThis.__TG_APP_API_ID__; delete globalThis.__TG_APP_API_HASH__;});
  assert.equal(effective(qrCredentials).apiId,qrCredentials.apiId);
  assert.equal(effective({},qrCredentials).apiHash,qrCredentials.apiHash);
  assert.equal(effective({apiId:999}).apiHash,undefined);
  const store=secretStore('test',join(temp(t),'credentials.json'),'fallback');
  const {client,calls}=qrClient([new Api.auth.LoginTokenSuccess({authorization:new Api.auth.Authorization({user})})]);
  client.connect=async()=>{};
  client.disconnect=async()=>{};
  client.checkAuthorization=async()=>true;
  client.getMe=async()=>user;
  const create=credentials=>{
    assert.equal(credentials.apiId,appPair.apiId);
    assert.equal(credentials.apiHash,appPair.apiHash);
    return {client,session:{save:()=> 'authorized'}};
  };
  await runAuth(parse(['login']),store,'test',{},create,
    async()=>assert.fail('Must not open the portal'),async()=>assert.fail('Must not prompt for app credentials'));
  assert.ok(calls[0] instanceof Api.auth.ExportLoginToken);
  assert.deepEqual(store.read(),{session:'authorized'});
  const status=await runAuth(parse(['status']),store,'test',{},create);
  assert.equal(status.connected,true);
  assert.equal(await useClient(store.read(),false,async active=>active.getMe(),create),user);
});

test('default QR login uses stored credentials and persists the resulting session',async t=>{
  const store=secretStore('test',join(temp(t),'credentials.json'),'fallback');
  store.write(qrCredentials);
  const {client,calls,hasHandler}=qrClient([new Api.auth.LoginTokenSuccess({authorization:new Api.auth.Authorization({user})})]);
  client.connect=async()=>{};
  client.disconnect=async()=>{};
  const create=credentials=>{
    assert.equal(credentials.apiId,qrCredentials.apiId);
    assert.equal(credentials.apiHash,qrCredentials.apiHash);
    return {client,session:{save:()=> 'authorized'}};
  };
  const result=await runAuth(parse(['login']),store,'test',{},create);
  assert.equal(result.account_id,'1');
  assert.equal(store.read().session,'authorized');
  assert.ok(calls[0] instanceof Api.auth.ExportLoginToken);
  assert.equal(hasHandler(),false);
});

test('phone login accepts a positional number, an option, and an interactive switch',async t=>{
  const store=secretStore('test',join(temp(t),'credentials.json'),'fallback');
  store.write(qrCredentials);
  for (const argv of [['+15550100123'],['--phone','+15550100123'],['--use-phone']]) {
    const client={
      async connect() {},
      async disconnect() {},
      async signInUser(_creds,{phoneNumber}) {
        if (argv[0]!=='--use-phone') assert.equal(await phoneNumber(),'+15550100123');
        return user;
      },
    };
    const result=await runAuth(parse(['login',...argv]),store,'test',{},()=>({client,session:{save:()=> 'authorized'}}));
    assert.equal(result.connected,true);
  }
  await assert.rejects(runAuth(parse(['login','--qr','--use-phone']),store,'test',{},()=>assert.fail('Must reject before connecting')),/Choose QR or phone/);
});

test('QR scan wakes immediately, polling deduplicates a token, and 2FA retries a wrong password',{timeout:2000},async()=>{
  const {client,calls,scan,hasHandler}=qrClient([loginToken('first'),loginToken('first'),telegramError('SESSION_PASSWORD_NEEDED')],1);
  const shown=[],messages=[],hints=[];
  const result=await signInWithQr(client,qrCredentials,{
    pollMs:5,
    render:token=>{shown.push(token.toString());scan();},
    report:message=>messages.push(message),
    ask:async hint=>{hints.push(hint);return 'test password';},
  });
  assert.equal(result,user);
  assert.deepEqual(shown,['first']);
  assert.deepEqual(hints,['test hint','test hint']);
  assert.deepEqual(messages,['QR code accepted. Account has 2FA enabled.','Incorrect 2FA password, please try again.']);
  assert.equal(calls.length,3);
  assert.ok(calls.every(request=>request instanceof Api.auth.ExportLoginToken));
  assert.equal(hasHandler(),false);
});

test('QR migration handles 2FA after importing the redirected token',async()=>{
  const token=Buffer.from('migration');
  const {client,calls,hasHandler}=qrClient([new Api.auth.LoginTokenMigrateTo({dcId:4,token}),telegramError('SESSION_PASSWORD_NEEDED')]);
  const result=await signInWithQr(client,qrCredentials,{ask:async()=> 'test password',report:()=>{},render:()=>assert.fail('Unexpected QR redraw')});
  assert.equal(result,user);
  assert.equal(calls[1],4);
  assert.ok(calls[2] instanceof Api.auth.ImportLoginToken);
  assert.deepEqual(calls[2].token,token);
  assert.equal(hasHandler(),false);
});

test('QR password verification stops after three incorrect entries',async()=>{
  const {client,hasHandler}=qrClient([telegramError('SESSION_PASSWORD_NEEDED')],3);
  let attempts=0;
  await assert.rejects(signInWithQr(client,qrCredentials,{
    ask:async()=>{attempts++;return 'wrong';},report:()=>{},
  }),/PASSWORD_HASH_INVALID/);
  assert.equal(attempts,3);
  assert.equal(hasHandler(),false);
});

function promptTerminal(t) {
  const input = new PassThrough();
  input.isTTY = true;
  input.setRawMode = enabled => {input.isRaw = enabled; return input;};
  const stderr = new PassThrough();
  stderr.columns = 80;
  let rendered = '';
  stderr.on('data', chunk => {rendered += chunk.toString();});
  t.after(()=>{input.destroy(); stderr.destroy();});
  // Cursor positioning varies with TERM. Keep erase sequences in the capture.
  return {input,stderr,rendered:()=>rendered.replace(/\x1b\[\d+G/g,'')};
}

test('visible API ID prompt survives readline repaint and echoes input', {timeout:2000},async t=>{
  const terminal = promptTerminal(t);
  const answer = prompt('API ID',false,terminal.input,terminal.stderr);
  assert.ok(terminal.rendered().endsWith('API ID: '));
  terminal.input.write('12345\r');
  assert.equal(await answer,'12345');
  assert.match(terminal.rendered(),/API ID: 12345/);
  assert.equal(terminal.input.isRaw,false);
});

test('hidden API hash prompt keeps its label and suppresses input and cursor clears', {timeout:2000},async t=>{
  const terminal = promptTerminal(t);
  const answer = prompt('API hash',true,terminal.input,terminal.stderr);
  assert.equal(terminal.rendered(),'API hash: ');
  terminal.input.write('example-secret\r');
  assert.equal(await answer,'example-secret');
  assert.equal(terminal.rendered(),'API hash: \n');
  assert.equal(terminal.input.isRaw,false);
});

for (const hidden of [false,true]) test('Ctrl+C cancels '+(hidden ? 'hidden' : 'visible')+' input and restores terminal mode',{timeout:2000},async t=>{
  const terminal = promptTerminal(t);
  const answer = prompt('API ID',hidden,terminal.input,terminal.stderr);
  terminal.input.write('\x03');
  await assert.rejects(answer,PromptCancelledError);
  assert.equal(terminal.input.isRaw,false);
  assert.match(terminal.rendered(),/API ID: \r?\n$/);
});

test('compiled CLI emits one JSON value for access and raw dry run',t=>{
  const config=join(temp(t),'config.json');
  const cli=(...args)=>JSON.parse(execFileSync(process.execPath,['dist/cli.js',...args,'--config',config,'--json'],{encoding:'utf8'}));
  assert.equal(cli('access','show').default_chat_policy,'none');
  assert.equal(cli('access','allow','@durov','--level','read').allowed_chats['@durov'].level,'read');
  assert.equal(cli('access','yolo','on').yolo_source,'config');
  assert.equal(cli('raw','help.GetConfig','--dry-run').method,'help.GetConfig');
});
