import assert from 'node:assert/strict';
import {test} from 'node:test';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,rmSync,statSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {Api} from 'telegram';
import bigInt from 'big-integer';
import {parse,format,json} from '../build/args.js';
import {Guard,defaults} from '../build/policy.js';
import {secretStore} from '../build/storage.js';
import {runAuth} from '../build/auth.js';
import {execute,rawPlan} from '../build/telegram.js';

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
test('compiled CLI emits one JSON value for access and raw dry run',t=>{
  const config=join(temp(t),'config.json');
  const cli=(...args)=>JSON.parse(execFileSync(process.execPath,['dist/cli.js',...args,'--config',config,'--json'],{encoding:'utf8'}));
  assert.equal(cli('access','show').default_chat_policy,'none');
  assert.equal(cli('access','allow','@durov','--level','read').allowed_chats['@durov'].level,'read');
  assert.equal(cli('access','yolo','on').yolo_source,'config');
  assert.equal(cli('raw','help.GetConfig','--dry-run').method,'help.GetConfig');
});
