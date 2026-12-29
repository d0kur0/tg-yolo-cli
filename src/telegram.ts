import {Api,utils} from 'telegram';
import type {TelegramClient} from 'telegram';
import bigInt from 'big-integer';
import {randomBytes,randomUUID} from 'node:crypto';
import {readFile,stat,mkdtemp,link,rm} from 'node:fs/promises';
import {basename,dirname,join,resolve} from 'node:path';
import {integer} from './args.js';
import type {Invocation} from './args.js';
import {body} from './auth.js';
import {normalize} from './policy.js';
import type {Guard,Level} from './policy.js';

type Entity = Awaited<ReturnType<TelegramClient['getMe']>> | Api.TypeChat;
function names(entity: Entity) {
  if (!(entity instanceof Api.User || entity instanceof Api.Channel)) return [];
  return [entity.username,...(entity.usernames ?? []).filter(u=>u.active).map(u=>u.username)]
    .filter((name):name is string=>!!name).map(name=>'@'+name.toLowerCase());
}
function keys(entity: Entity) {return [utils.getPeerId(entity),...names(entity)];}
function metadata(entity: Entity) {
  const title = entity instanceof Api.User ? [entity.firstName,entity.lastName].filter(Boolean).join(' ') : 'title' in entity ? entity.title : undefined;
  const type = entity instanceof Api.User ? 'user' : entity instanceof Api.Channel && entity.forum ? 'forum'
    : entity instanceof Api.Channel && entity.broadcast ? 'channel' : 'group';
  return {chat_id:utils.getPeerId(entity),title,username:names(entity)[0]?.slice(1),type};
}
export async function resolveChat(client: TelegramClient,identifier: string) {
  const supplied = normalize(identifier);
  let entity: Entity;
  if (/^-?\d+$/.test(supplied)) {
    const id = bigInt(supplied);
    try {entity = await client.getEntity(id) as Entity;}
    catch (error) {
      // A fresh StringSession has no access-hash cache. Dialogs populate it.
      for await (const dialog of client.iterDialogs({})) if (dialog.id?.toString() === supplied && dialog.entity) {
        return {entity:dialog.entity as Entity,keys:keys(dialog.entity as Entity)};
      }
      throw error;
    }
  } else {
    try {entity = await client.getEntity(identifier) as Entity;}
    catch (error) {
      if (identifier.startsWith('@') || /^https?:/.test(identifier)) throw error;
      const matches: Entity[] = [];
      for await (const dialog of client.iterDialogs({})) {
        if (dialog.entity && normalize(dialog.title ?? '') === supplied) matches.push(dialog.entity as Entity);
      }
      if (matches.length!==1) throw Error('Expected one matching chat title');
      entity = matches[0];
    }
  }
  return {entity,keys:keys(entity)};
}
function messageView(message: Api.Message) {
  const outgoing = Boolean(message.out);
  const senderPeer = message.fromId ?? (!outgoing && message.peerId instanceof Api.PeerUser ? message.peerId : undefined);
  const sender = message.sender;
  const senderName = sender instanceof Api.User ? [sender.firstName,sender.lastName].filter(Boolean).join(' ')
    : sender instanceof Api.Chat || sender instanceof Api.Channel ? sender.title : undefined;
  const reply = message.replyTo instanceof Api.MessageReplyHeader ? message.replyTo : undefined;
  const reactions = message.reactions?.results?.flatMap(({reaction,count,chosenOrder})=>{
    const label = reaction instanceof Api.ReactionEmoji ? reaction.emoticon
      : reaction instanceof Api.ReactionCustomEmoji ? reaction.documentId.toString()
      : reaction instanceof Api.ReactionPaid ? 'paid' : undefined;
    return label === undefined ? [] : [{reaction:label,count,chosen:chosenOrder != null ? true : undefined}];
  });
  // GramJS derives File from the underlying photo or document attributes.
  const mediaFile = message.file;
  const name = mediaFile?.name || undefined;
  const mimeType = mediaFile?.mimeType || undefined;
  const size = mediaFile?.size?.toString();
  return {
    id:message.id,chat_id:message.peerId ? utils.getPeerId(message.peerId) : undefined,
    outgoing,sender_id:senderPeer ? utils.getPeerId(senderPeer) : undefined,sender_name:senderName || undefined,
    date:message.date,text:message.message,media:message.media?.className,reply_to:reply?.replyToMsgId,
    topic_id:reply?.replyToTopId ?? (reply?.forumTopic ? reply.replyToMsgId : undefined),
    edited:message.editDate ?? undefined,pinned:message.pinned ? true : undefined,views:message.views ?? undefined,
    reactions:reactions?.length ? reactions : undefined,
    file:name || mimeType || size !== undefined ? {name,mime_type:mimeType,size} : undefined,
  };
}

function topicView(topic: Api.TypeForumTopic) {
  if (topic instanceof Api.ForumTopicDeleted) return {topic_id:topic.id,deleted:true};
  return {topic_id:topic.id,title:topic.title,icon_emoji_id:topic.iconEmojiId?.toString(),
    top_message:topic.topMessage,unread_count:topic.unreadCount,closed:Boolean(topic.closed),
    pinned:Boolean(topic.pinned),date:topic.date};
}
const randomId = () => bigInt(randomBytes(8).readBigInt64LE().toString());
function date(value: string|undefined) {
  if (!value) return undefined;
  const millis = Date.parse(value);
  if (!Number.isFinite(millis)) throw Error('Invalid ISO date');
  return Math.floor(millis/1000);
}
function choice<T extends string>(value:string|undefined, options:readonly T[], label:string): T|undefined {
  if (value === undefined) return undefined;
  if (!options.includes(value as T)) throw Error('Invalid '+label);
  return value as T;
}
type TLConstructor = {new(args:object):Api.AnyRequest;classType:string;className:string};
function tlClass(name: string) {
  const parts = name.replace(/^Api\./,'').split('.');
  if (parts.length > 2 || parts.some(p=>!/^[A-Za-z][A-Za-z0-9]*$/.test(p))) throw Error('Invalid TL name');
  let value: unknown = Api;
  for (const part of parts) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value,part)) throw Error('Unknown TL name: '+name);
    value = (value as Record<string,unknown>)[part];
  }
  if (typeof value !== 'function' || !(value as unknown as TLConstructor).classType) throw Error('Unknown TL class: '+name);
  return value as unknown as TLConstructor;
}
function hydrate(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(hydrate);
  if (!value || typeof value !== 'object') return value;
  const {$type,$long,$bytes,...rest} = value as Record<string,unknown>;
  if (Object.keys(value).length===1 && typeof $long==='string') return bigInt($long);
  if (Object.keys(value).length===1 && typeof $bytes==='string') return Buffer.from($bytes,'base64');
  const args = Object.fromEntries(Object.entries(rest).map(([k,v])=>{
    if (['__proto__','constructor','prototype'].includes(k)) throw Error('Invalid TL parameter name');
    return [k,hydrate(v)];
  }));
  return typeof $type==='string' ? new (tlClass($type))(args) : args;
}
export async function rawPlan(input: Invocation,guard: Guard) {
  guard.raw();
  const inline = input.str('params');
  const file = input.str('params-file');
  if (inline!==undefined && file!==undefined) throw Error('Choose a single raw parameter source');
  const original: unknown = JSON.parse(file!==undefined ? await readFile(file,'utf8') : inline ?? '{}');
  if (!original || typeof original !== 'object' || Array.isArray(original)) throw Error('Raw parameters must be a JSON object');
  const method = tlClass(input.args[0]);
  if (method.classType!=='request') throw Error('Raw method must be a TL request');
  const params = Object.fromEntries(Object.entries(original).map(([k,v])=>{
    if (['__proto__','constructor','prototype'].includes(k)) throw Error('Invalid TL parameter name');
    return [k,hydrate(v)];
  }));
  return {request:new method(params),method:method.className};
}

export async function execute(input: Invocation,guard: Guard,client: TelegramClient) {
  const {command,args,str,flag} = input;
  guard.action(command);
  const number = (key:string)=>integer(str(key),key);
  const id = (value:string)=>integer(value,'message ID')!;
  const limit = integer(str('limit'),'limit',10000) ?? 50;
  const plan = (details:object)=>({dry_run:true,action:command,...details});
  if (command === 'raw') {
    const {request,method} = await rawPlan(input,guard);
    return flag('dry-run') ? plan({method}) : client.invoke(request);
  }
  if (command === 'chats') {
    const filter = choice(str('type'),['all','user','group','channel','forum'],'chat type');
    const query = str('query')?.toLowerCase();
    const results = [];
    for await (const dialog of client.iterDialogs({archived:flag('archived')})) {
      if (!dialog.entity) continue;
      const entity = dialog.entity as Entity;
      const info = metadata(entity);
      const access_level = guard.level(keys(entity));
      if (!flag('discover') && access_level==='none') continue;
      if (filter && filter!=='all' && info.type!==filter) continue;
      if (query && ![info.title,info.username,info.chat_id].some(value=>value?.toLowerCase().includes(query))) continue;
      results.push({...info,access_level});
      if (results.length>=limit) break;
    }
    return results;
  }
  const authorize = async (value: string,level: Level) => {
    const found = await resolveChat(client,value);
    guard.require(found.keys,level,command);
    return found;
  };
  if (command === 'search' && !str('chat')) {
    const results = [];
    const peers = new Map<string,boolean>();
    for await (const message of client.iterMessages(undefined,{search:args[0],fromUser:str('from-user')})) {
      const peer = message.peerId;
      if (!peer) continue;
      const key = utils.getPeerId(peer);
      if (!peers.has(key)) {
        if (guard.yolo) peers.set(key,true);
        else {
          try {
            const entity = await client.getEntity(peer);
            peers.set(key,guard.level(keys(entity as Entity))!=='none');
          } catch {peers.set(key,false);}
        }
      }
      if (peers.get(key)) results.push(messageView(message));
      if (results.length>=limit) break;
    }
    return results;
  }
  const level: Level = ['delete','pin','unpin'].includes(command) ? 'admin'
    : ['send','edit','react','upload','mark-read'].includes(command) ? 'write' : 'read';
  const chat = await authorize(command==='search' ? str('chat')! : args[0],level);
  const {entity} = chat;
  const chatId = chat.keys[0];
  const getMessages = async (ids:number[]) => {
    const found = await client.getMessages(entity,{ids});
    return found.filter(message=>message?.peerId && utils.getPeerId(message.peerId)===chatId);
  };
  const requireMessages = async (ids:number[]) => {
    const found = await getMessages(ids);
    if (!ids.every(id=>found.some(message=>message.id===id))) throw Error('Message ID does not exist in this chat');
    return found;
  };
  switch (command) {
    case 'chat-info': return {...metadata(entity),access_level:guard.level(chat.keys)};
    case 'user':
      if (!(entity instanceof Api.User)) throw Error('Expected a user');
      return metadata(entity);
    case 'members':
      return (await client.getParticipants(entity,{search:str('query'),limit})).map(metadata);
    case 'topics': {
      if (!(entity instanceof Api.Channel) || !entity.forum) throw Error('Expected a forum');
      const results: Api.TypeForumTopic[] = [];
      let offsetDate=0,offsetId=0,offsetTopic=0;
      while (results.length<limit) {
        const page = await client.invoke(new Api.channels.GetForumTopics({channel:entity,q:str('query'),offsetDate,offsetId,offsetTopic,limit:Math.min(100,limit-results.length)}));
        results.push(...page.topics.filter(topic=>!results.some(prior=>prior.id===topic.id)));
        if (!page.topics.length || results.length>=page.count) break;
        const last = page.topics.at(-1);
        if (!(last instanceof Api.ForumTopic) || last.id===offsetTopic) break;
        offsetTopic=last.id;
        offsetId=last.topMessage;
        const top = page.messages.find(message=>message.id===last.topMessage);
        offsetDate=top && 'date' in top ? top.date : last.date;
      }
      return results.slice(0,limit).map(topicView);
    }
    case 'history': case 'thread': case 'pinned': case 'search':
      return (await client.getMessages(entity,{limit,offsetId:number('from'),minId:number('min-id'),
        offsetDate:date(str('offset-date')),replyTo:command==='thread' ? id(args[1]) : undefined,
        filter:command==='pinned' ? new Api.InputMessagesFilterPinned() : undefined,
        search:command==='search' ? args[0] : undefined,fromUser:str('from-user')})).map(messageView);
    case 'message': return (await getMessages(args.slice(1).map(id))).map(messageView);
    case 'send': case 'edit': {
      const editing = command==='edit';
      const text = await body(input,args[editing?2:1]);
      const mode = choice(str('parse-mode'),['md','html','plain'],'parse mode') ?? 'plain';
      client.setParseMode(mode==='plain' ? undefined : mode);
      const linkPreview = !flag('no-webpage');
      if (editing) {
        const messageId = id(args[1]);
        const [message] = await requireMessages([messageId]);
        if (entity instanceof Api.Channel && entity.broadcast || !message.out) guard.require(chat.keys,'admin',command);
        if (!message.out && !(entity instanceof Api.Channel && entity.broadcast)) throw Error('Only own messages can be edited in this chat');
        return flag('dry-run') ? plan({chat_id:chatId,message_id:messageId,text,parse_mode:mode})
          : messageView(await client.editMessage(entity,{message:messageId,text,linkPreview}));
      }
      const topMsgId = number('topic');
      const replyTo = number('reply-to') ?? topMsgId;
      const schedule = date(str('schedule'));
      return flag('dry-run') ? plan({chat_id:chatId,text,reply_to:replyTo,topic:topMsgId,schedule,parse_mode:mode,silent:flag('silent'),link_preview:linkPreview})
        : messageView(await client.sendMessage(entity,{message:text,replyTo,topMsgId,schedule,silent:flag('silent'),linkPreview}));
    }
    case 'delete': {
      const ids = args.slice(1).map(id);
      await requireMessages(ids);
      return flag('dry-run') ? plan({chat_id:chatId,ids,revoke:flag('revoke')}) : client.deleteMessages(entity,ids,{revoke:flag('revoke')});
    }
    case 'forward': {
      const target = await authorize(args[1],'write');
      const ids = args.slice(2).map(id);
      const topMsgId = number('topic');
      await requireMessages(ids);
      return flag('dry-run') ? plan({from_chat:chatId,to_chat:target.keys[0],ids,topic:topMsgId,drop_author:flag('drop-author'),silent:flag('silent')})
        : client.invoke(new Api.messages.ForwardMessages({fromPeer:entity,toPeer:target.entity,id:ids,randomId:ids.map(randomId),topMsgId,dropAuthor:flag('drop-author'),silent:flag('silent')}));
    }
    case 'react': {
      const clear = flag('clear'),emoji = args[2],msgId = id(args[1]);
      if (clear === !!emoji) throw Error('Provide either an emoji or --clear');
      return flag('dry-run') ? plan({chat_id:chatId,message_id:msgId,emoji,clear,big:flag('big')})
        : client.invoke(new Api.messages.SendReaction({peer:entity,msgId,big:flag('big'),reaction:clear ? [] : [new Api.ReactionEmoji({emoticon:emoji})]}));
    }
    case 'pin': case 'unpin': {
      const all = flag('all');
      const messageId = args[1]===undefined ? undefined : id(args[1]);
      if (all === !!messageId) throw Error('Provide a message ID or --all');
      if (flag('dry-run')) return plan({chat_id:chatId,message_id:messageId,all,notify:flag('notify'),pm_oneside:flag('pm-oneside')});
      if (all) {
        let response: Api.messages.AffectedHistory;
        do {response = await client.invoke(new Api.messages.UnpinAllMessages({peer:entity}));} while (response.offset>0);
        return response;
      }
      return command==='pin' ? client.pinMessage(entity,messageId!,{notify:flag('notify'),pmOneSide:flag('pm-oneside')})
        : client.unpinMessage(entity,messageId!);
    }
    case 'upload': {
      const file = resolve(args[1]);
      const info = await stat(file,{bigint:true});
      if (!info.isFile()) throw Error('Expected a regular file');
      guard.size('upload',info.size);
      const topMsgId = number('topic');
      const replyTo = number('reply-to') ?? topMsgId;
      if (flag('voice') && flag('video-note')) throw Error('Choose voice or video note');
      const options = {file,caption:str('caption'),topMsgId,replyTo,voiceNote:flag('voice'),
        videoNote:flag('video-note'),forceDocument:flag('force-document'),silent:flag('silent')};
      if (flag('dry-run')) return plan({chat_id:chatId,bytes:info.size,...options});
      return messageView(await client.sendFile(entity,options));
    }
    case 'download': {
      const [message] = await requireMessages([id(args[1])]);
      if (!message.media) throw Error('Message has no media');
      const photo = message.photo instanceof Api.Photo ? message.photo.sizes.at(-1) : undefined;
      const photoSize = photo instanceof Api.PhotoSize ? photo.size : photo instanceof Api.PhotoSizeProgressive ? photo.sizes.at(-1) : undefined;
      const size = message.file?.size?.toString() ?? photoSize?.toString();
      guard.size('download',size===undefined ? undefined : BigInt(size));
      const name = basename(message.file?.name ?? ('telegram-'+message.id+(message.photo ? '.jpg' : '.bin'))).replace(/[<>:"/\\|?*\x00-\x1f]/g,'_');
      let output = resolve(str('out') ?? '.');
      let directory = false;
      try {directory=(await stat(output)).isDirectory();}
      catch (error) {if ((error as NodeJS.ErrnoException).code!=='ENOENT') throw error;}
      if (directory) output=join(output,name);
      const stage = await mkdtemp(join(dirname(output),'.tg-download-'+randomUUID()+'-'));
      try {
        const temporary=join(stage,'media');
        const result = await client.downloadMedia(message,{outputFile:temporary,progressCallback:async bytes=>guard.size('download',BigInt(bytes.toString()))});
        if (!result) throw Error('Telegram returned no downloadable media');
        const actual=(await stat(temporary,{bigint:true})).size;
        guard.size('download',actual);
        await link(temporary,output);
        return {path:output,bytes:actual};
      } finally {await rm(stage,{recursive:true,force:true});}
    }
    case 'mark-read': {
      const maxId = number('max-id');
      return flag('dry-run') ? plan({chat_id:chatId,max_id:maxId}) : client.markAsRead(entity,undefined,{maxId});
    }
    default: throw Error('Unknown Telegram command');
  }
}
