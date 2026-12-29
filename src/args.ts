import {parseArgs} from 'node:util';

export const commands: Record<string,string> = {
  'auth setup':'[--auto] [--api-id <id>] [--api-hash <hash>]',
  login:'[<phone>] [--qr] [--phone <phone>] [--use-phone] [--api-id <id>] [--api-hash <hash>]',
  'auth-code':'<phone> [--api-id <id>] [--api-hash <hash>]',
  'auth-confirm':'<phone> <code> [--password <2fa>] [--password-stdin]',
  logout:'[--revoke] [--dry-run]',
  status:'[--offline]',
  'access show':'',
  'access yolo':'<on|off|status>',
  'access default':'<none|read>',
  'access allow':'<chat> [--level <read|write|admin>] [--label <name>] [--resolve]',
  'access deny':'<chat> [--label <name>] [--resolve]',
  'access revoke':'<chat>',
  'access action':'<enable|disable> <action>',
  'access limits':'[--max-download-mb <n>] [--max-upload-mb <n>]',
  'access reset':'[--yes]',
  chats:'[--query <q>] [--type <all|user|group|channel|forum>] [--limit <n>] [--archived] [--discover]',
  'chat-info':'<chat>',
  members:'<chat> [--query <q>] [--limit <n>]',
  user:'<user>',
  history:'<chat> [--limit <n>] [--from <msg_id>] [--min-id <msg_id>] [--offset-date <iso>]',
  topics:'<chat> [--query <q>] [--limit <n>]',
  thread:'<chat> <msg_or_topic_id> [--limit <n>] [--from <msg_id>]',
  message:'<chat> <msg_id...>',
  pinned:'<chat> [--limit <n>]',
  search:'<query> [--chat <chat>] [--from-user <user>] [--limit <n>]',
  send:'<chat> [<text>] [--stdin] [--text-file <path>] [--reply-to <msg_id>] [--topic <topic_id>] [--parse-mode <md|html|plain>] [--silent] [--no-webpage] [--schedule <iso>] [--dry-run]',
  edit:'<chat> <msg_id> [<text>] [--stdin] [--text-file <path>] [--parse-mode <md|html|plain>] [--no-webpage] [--dry-run]',
  delete:'<chat> <msg_id...> [--revoke] [--dry-run]',
  forward:'<from_chat> <to_chat> <msg_id...> [--topic <topic_id>] [--drop-author] [--silent] [--dry-run]',
  react:'<chat> <msg_id> [<emoji>] [--clear] [--big] [--dry-run]',
  pin:'<chat> <msg_id> [--notify] [--pm-oneside] [--dry-run]',
  unpin:'<chat> [<msg_id>] [--all] [--dry-run]',
  upload:'<chat> <file_path> [--caption <text>] [--reply-to <msg_id>] [--topic <topic_id>] [--voice] [--video-note] [--force-document] [--silent] [--dry-run]',
  download:'<chat> <msg_id> [--out <file_or_dir>]',
  'mark-read':'<chat> [--max-id <msg_id>] [--dry-run]',
  raw:'<Namespace.Method|Method> [--params <json>] [--params-file <path>] [--dry-run]',
};
const aliases: Record<string,string> = {
  'read-chat':'history','read-thread':'thread',threads:'topics',discussions:'topics',sender:'user','access status':'access show',
};
const globals = '[--json] [--verbose] [--profile <name>] [--config <path>] [--yolo] [--help]';
const opts: Record<string,{type:'string'|'boolean'}> = Object.create(null);
for (const spec of [globals,...Object.values(commands)]) for (const match of spec.matchAll(/--([\w-]+)( <[^>]+>)?/g)) {
  opts[match[1]] = {type:match[2] ? 'string' : 'boolean'};
}
export function usage(command = '') {
  if (Object.hasOwn(commands,command)) return 'Usage: tg '+command+' '+commands[command]+'\n\nGlobal options: '+globals;
  const list = Object.keys(commands).filter(key=>!command || key.startsWith(command+' '));
  return 'Usage: tg <command> [options]\n\n'+list.map(key=>'  '+key+' '+commands[key]).join('\n')+
    '\n\nAliases: '+Object.entries(aliases).map(([a,b])=>a+' = '+b).join(', ')+'\n\nGlobal options: '+globals;
}
export function parse(argv: string[]) {
  // Marked Telegram IDs are positionals unless they are values for a string option.
  const markers = new Map<string,string>();
  const input = argv.map((arg,i)=>{
    const prior = argv[i-1]?.slice(2);
    if (!/^-\d+$/.test(arg) || (argv[i-1]?.startsWith('--') && opts[prior]?.type === 'string')) return arg;
    let marker = 'TG_NEGATIVE_ID_'+i;
    while (argv.includes(marker)) marker += '_';
    markers.set(marker,arg);
    return marker;
  });
  const result = parseArgs({args:input,options:opts,allowPositionals:true,tokens:true});
  const args = result.positionals.map(arg=>markers.get(arg)??arg);
  let command = args.shift() ?? '';
  if (['access','auth'].includes(command) && args.length) command += ' '+args.shift();
  if (Object.hasOwn(aliases,command)) command = aliases[command];
  const known = Object.hasOwn(commands,command);
  const values = result.values;
  const str = (key: string) => typeof values[key] === 'string' ? values[key] : undefined;
  const flag = (key: string) => values[key] === true;
  if (!flag('help') && command) {
    if (!known) throw Error('Unknown command: '+command);
    const spec = commands[command];
    for (const token of result.tokens) {
      if (token.kind==='option' && ![globals,spec].some(text=>text.includes('[--'+token.name+' ')||text.includes('[--'+token.name+']'))) throw Error('Unsupported option --'+token.name);
    }
    const positional = spec.split(/ \[--|^\[--/)[0].trim();
    const required = [...positional.matchAll(/(?:^| )<[^>]+>/g)].length;
    const maximum = [...positional.matchAll(/<[^>]+>/g)].length;
    if (args.length < required || (!positional.includes('...') && args.length > maximum)) throw Error(usage(command));
  }
  return {command,args,str,flag,help:flag('help')||!command};
}
export type Invocation = ReturnType<typeof parse>;
export function json(value: unknown) {
  return JSON.stringify(value ?? null,(_,item: unknown)=>typeof item === 'bigint' ? item.toString() : item,2);
}
export function format(value: unknown, asJson: boolean) {
  if (asJson) return json(value);
  if (typeof value === 'string') return value;
  const human = (item: unknown): string => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return json(item) ?? '';
    return Object.entries(item).filter(([,v])=>v!==undefined).map(([k,v])=>k+': '+(typeof v==='string' ? JSON.stringify(v) : json(v))).join('\n');
  };
  return Array.isArray(value) ? value.map(human).join('\n\n') : human(value);
}
export function integer(value: string|undefined, label: string, maximum = 2147483647) {
  if (value === undefined) return undefined;
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number<1 || number>maximum) throw Error('Invalid '+label);
  return number;
}
