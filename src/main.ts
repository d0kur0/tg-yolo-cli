import {usage} from './args.js';
import type {Invocation} from './args.js';
import {prompt,runAuth,useClient} from './auth.js';
import {actions,defaults,Guard,levels,normalize} from './policy.js';
import type {Level,Policy} from './policy.js';
import {configPath,policyFor,profileName,secretStore} from './storage.js';
import {execute,rawPlan,resolveChat} from './telegram.js';

function summary(guard: Guard) {
  const policy = guard.policy;
  return {yolo:guard.yolo,yolo_source:guard.source,default_chat_policy:policy.default_chat_policy,
    allowed_chats_count:Object.keys(policy.allowed_chats).length,denied_chats_count:Object.keys(policy.denied_chats).length};
}
export async function main(input: Invocation,withClient = useClient) {
  const {command,args,str,flag} = input;
  if (input.help) return usage(command);
  const profile = profileName(str('profile'));
  const path = configPath(str('config'));
  const {policy,save} = policyFor(path,profile);
  const store = secretStore(profile);
  const guard = new Guard(policy,flag('yolo'));
  const verbose = flag('verbose');
  const show = (next:Policy) => ({...next,configured_yolo:next.yolo,...summary(new Guard(next,flag('yolo'))),profile,config:path});
  if (command.startsWith('access ')) {
    const [arg,second] = args;
    switch (command) {
      case 'access show': return show(policy);
      case 'access yolo':
        if (arg==='status') return show(policy);
        if (!['on','off'].includes(arg)) throw Error('Expected on, off or status');
        policy.yolo=arg==='on';
        break;
      case 'access default':
        if (arg!=='none' && arg!=='read') throw Error('Expected none or read');
        policy.default_chat_policy=arg;
        break;
      case 'access allow': case 'access deny': case 'access revoke': {
        const supplied=normalize(arg);
        if (!supplied || ['__proto__','constructor','prototype'].includes(supplied)) throw Error('Invalid chat identifier');
        const key=/^[a-z][a-z0-9_]*$/.test(supplied) && supplied!=='me' ? '@'+supplied : supplied;
        if (key==='me' && !flag('resolve')) throw Error('Use --resolve for the me alias or provide its peer ID');
        const resolved=flag('resolve') ? await withClient(store.read(),verbose,client=>resolveChat(client,arg)) : undefined;
        const canonical=resolved?.keys[0];
        const from = <V extends {peer_id?:string;aliases?:string[]}>(map:Record<string,V>) => {
          for (const [stored,entry] of Object.entries(map)) {
            if (stored===key || stored===canonical || entry.peer_id===key || entry.aliases?.includes(key) || (canonical && entry.peer_id===canonical)) delete map[stored];
          }
        };
        if (command==='access allow') {
          const level = str('level') ?? 'read';
          if (!levels.slice(1).includes(level as Level)) throw Error('Expected read, write or admin');
          from(policy.allowed_chats);
          policy.allowed_chats[key]={level:level as Level,label:str('label') ?? (resolved && 'title' in resolved.entity ? resolved.entity.title : undefined),
            added_at:new Date().toISOString(),peer_id:canonical,aliases:resolved?.keys.slice(1)};
        } else {
          from(policy.allowed_chats);
          from(policy.denied_chats);
          if (command==='access deny') policy.denied_chats[key]={label:str('label'),peer_id:canonical};
        }
        break;
      }
      case 'access action':
        if (!['enable','disable'].includes(arg) || !actions.includes(second)) throw Error('Expected enable or disable and one of '+actions.join(', '));
        policy.disabled_actions=policy.disabled_actions.filter(action=>action!==second);
        if (arg==='disable') policy.disabled_actions.push(second);
        break;
      case 'access limits':
        for (const kind of ['download','upload'] as const) {
          const incoming=str('max-'+kind+'-mb');
          if (incoming===undefined) continue;
          const amount=Number(incoming);
          if (!incoming.trim() || !Number.isFinite(amount) || amount<0 || amount>Number.MAX_SAFE_INTEGER/1048576) throw Error('Invalid '+kind+' limit');
          policy[kind==='upload' ? 'max_upload_mb' : 'max_download_mb']=amount;
        }
        if (str('max-download-mb')===undefined && str('max-upload-mb')===undefined) return show(policy);
        break;
      case 'access reset': {
        if (!flag('yes') && (await prompt('Reset this profile policy? [y/N]')).toLowerCase()!=='y') return {reset:false};
        const safe=defaults();
        save(safe);
        return show(safe);
      }
    }
    save(policy);
    return show(policy);
  }
  if (['auth setup','login','auth-code','auth-confirm','logout','status'].includes(command)) {
    return runAuth(input,store,profile,summary(guard));
  }
  if (command==='raw') {
    guard.raw();
    if (flag('dry-run')) {
      const {method}=await rawPlan(input,guard);
      return {dry_run:true,action:command,method};
    }
  }
  guard.action(command);
  return withClient(store.read(),verbose,client=>execute(input,guard,client));
}
