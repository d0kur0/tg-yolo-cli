import {Api, TelegramClient} from 'telegram';
import {StringSession} from 'telegram/sessions/index.js';
import {Logger, LogLevel} from 'telegram/extensions/Logger.js';
import {readFile} from 'node:fs/promises';
import {createInterface} from 'node:readline/promises';
import {Writable} from 'node:stream';
import qr from 'qrcode-terminal';
import {integer} from './args.js';
import type {Invocation} from './args.js';
import type {Secrets,Store} from './storage.js';

class TelegramLogger extends Logger {
  override log(level: LogLevel, message: string) {
    if (this.canSend(level)) process.stderr.write('[Telegram] '+message+'\n');
  }
}
export class PromptCancelledError extends Error {
  constructor() {
    super('Input cancelled');
  }
}

export async function prompt(
  label: string,
  hidden = false,
  input: NodeJS.ReadableStream & {isTTY?: boolean} = process.stdin,
  stderr: NodeJS.WritableStream = process.stderr,
) {
  if (!input.isTTY) throw Error(label+' requires an interactive terminal or explicit input');
  const output = hidden ? new Writable({write(_chunk,_encoding,callback) {callback();}}) : stderr;
  const reader = createInterface({input,output,terminal:true});
  const cancellation = new AbortController();
  reader.once('SIGINT',()=>cancellation.abort());
  const question = label+': ';
  try {
    if (hidden) stderr.write(question);
    return await reader.question(hidden ? '' : question,{signal:cancellation.signal});
  } catch (error) {
    if (cancellation.signal.aborted) throw new PromptCancelledError();
    throw error;
  } finally {
    reader.close();
    if (hidden) stderr.write('\n');
  }
}
export async function stdin() {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}
export function effective(saved: Secrets): Secrets {
  return {...saved,apiId:process.env.TG_API_ID === undefined ? saved.apiId : integer(process.env.TG_API_ID,'TG_API_ID'),
    apiHash:process.env.TG_API_HASH ?? saved.apiHash,session:process.env.TG_SESSION ?? saved.session};
}
function credentials(options: Secrets) {
  const apiId = options.apiId;
  const apiHash = options.apiHash;
  if (!apiId || !/^[\da-f]{32}$/i.test(apiHash ?? '')) throw Error('A valid api_id and api_hash are required');
  return {apiId, apiHash:apiHash!};
}
export function connect(options: Secrets,verbose: boolean) {
  const {apiId,apiHash} = credentials(options);
  const session = new StringSession(options.session ?? '');
  const client = new TelegramClient(session,apiId,apiHash,{
    connectionRetries:2,requestRetries:2,autoReconnect:false,floodSleepThreshold:0,
    baseLogger:new TelegramLogger(verbose ? LogLevel.INFO : LogLevel.NONE)
  });
  return {client,session};
}
export function identity(user: Api.TypeUser) {
  if (!(user instanceof Api.User)) return {account_id:user.id.toString()};
  return {account_id:user.id.toString(),username:user.username,name:[user.firstName,user.lastName].filter(Boolean).join(' '),
    phone:user.phone ? '***'+user.phone.slice(-2) : undefined};
}
export async function useClient<T>(saved: Secrets,verbose: boolean,fn: (client: TelegramClient)=>Promise<T>) {
  const options = effective(saved);
  if (!options.session) throw Error('Login required. Run tg login or supply TG_SESSION.');
  const {client} = connect(options,verbose);
  try {
    await client.connect();
    if (!(await client.checkAuthorization())) throw Error('Telegram session is unauthorized');
    return await fn(client);
  } finally {await client.disconnect();}
}
function explicit(input: Invocation) {
  return {apiId:integer(input.str('api-id'),'api-id'),apiHash:input.str('api-hash')};
}
function retain(saved: Secrets, from: {apiId?:number;apiHash?:string}, creds: {apiId:number;apiHash:string}): Secrets {
  // Environment overrides are ephemeral. Explicit arguments take precedence.
  return {...saved,apiId:from.apiId ?? (process.env.TG_API_ID === undefined ? creds.apiId : saved.apiId),
    apiHash:from.apiHash ?? (process.env.TG_API_HASH === undefined ? creds.apiHash : saved.apiHash)};
}
export type Connect = typeof connect;
export async function runAuth(input: Invocation,store: Store,profile: string,summary: object,create: Connect = connect) {
  const {command,args,str,flag} = input;
  const saved = store.read();
  const active = effective(saved);
  const verbose = flag('verbose');
  if (command === 'status') {
    const status = {profile,storage_backend:process.env.TG_SESSION ? 'env' : store.backend,session_present:!!active.session,...summary};
    if (flag('offline') || !active.session) return {...status,connected:flag('offline') ? null : false};
    const {client} = create(active,verbose);
    try {
      await client.connect();
      const connected = await client.checkAuthorization();
      return {...status,connected,...(connected ? identity(await client.getMe()) : {})};
    } finally {await client.disconnect();}
  }
  if (command === 'logout') {
    if (flag('dry-run')) return {dry_run:true,action:command,profile,revoke:flag('revoke')};
    if (flag('revoke') && active.session) {
      if (process.env.TG_SESSION) throw Error('Remove the TG_SESSION override before revoking a stored session');
      await useClient(saved,verbose,client=>client.invoke(new Api.auth.LogOut()));
    }
    const {session: _session,pending: _pending,...remaining} = saved;
    if (remaining.apiId || remaining.apiHash) store.write(remaining);
    else store.remove();
    return {logged_out:true,environment_session:!!process.env.TG_SESSION};
  }
  const from = explicit(input);
  const pending = saved.pending;
  const interactive = ['login','auth setup'].includes(command);
  const apiId = from.apiId ?? active.apiId ?? (command === 'auth-confirm' ? pending?.apiId : undefined)
    ?? (interactive ? integer(await prompt('API ID'),'api id') : undefined);
  const apiHash = from.apiHash ?? active.apiHash ?? (command === 'auth-confirm' ? pending?.apiHash : undefined)
    ?? (interactive ? await prompt('API hash',true) : undefined);
  const creds = credentials({apiId,apiHash});
  const target = retain(saved,from,creds);
  if (command === 'auth setup') {
    store.write(target);
    return {configured:true,profile,storage_backend:store.backend};
  }
  const phone = command === 'login' ? str('phone') : args[0];
  const confirm = command === 'auth-confirm';
  if (confirm && (!pending || pending.phone !== phone || pending.expiresAt <= Date.now())) throw Error('No matching unexpired login. Run tg auth-code again.');
  if (str('password') !== undefined && flag('password-stdin')) throw Error('Choose a single password source');
  if (flag('qr') && phone) throw Error('Choose QR or phone login');
  const {client,session} = create({...creds,session:confirm ? pending?.session : undefined},verbose);
  try {
    await client.connect();
    if (command === 'auth-code') {
      const result = await client.invoke(new Api.auth.SendCode({phoneNumber:phone!,...creds,settings:new Api.CodeSettings({})}));
      if (!(result instanceof Api.auth.SentCode)) throw Error('Unexpected SendCode response');
      const timeout = result.timeout ?? null;
      store.write({...target,pending:{phone:phone!,hash:result.phoneCodeHash,session:session.save(),
        expiresAt:Date.now()+10*60*1000,apiId:target.apiId,apiHash:target.apiHash}});
      return {sent:true,phone,code_type:result.type.className,timeout};
    }
    let user: Api.TypeUser;
    if (confirm) {
      try {
        const result = await client.invoke(new Api.auth.SignIn({phoneNumber:phone!,phoneCodeHash:pending!.hash,phoneCode:args[1]}));
        if (!(result instanceof Api.auth.Authorization)) throw Error('An existing Telegram account is required');
        user = result.user;
      } catch (error) {
        if ((error as {errorMessage?: string}).errorMessage !== 'SESSION_PASSWORD_NEEDED') throw error;
        const password = str('password') ?? (flag('password-stdin') ? (await stdin()).replace(/\r?\n$/,'') : undefined);
        if (!password) throw Error('Telegram requires 2FA. Supply --password-stdin or --password.');
        user = await client.signInWithPassword(creds,{password:async()=>password,onError:async error=>{throw error;}});
      }
    } else if (flag('qr')) {
      user = await client.signInUserWithQrCode(creds,{
        qrCode:async({token})=>{qr.generate('tg://login?token='+token.toString('base64url'),{small:true},code=>process.stderr.write(code+'\n'));},
        password:async()=>prompt('2FA password',true),onError:async error=>{throw error;}
      });
    } else {
      user = await client.signInUser(creds,{phoneNumber:async()=>phone ?? prompt('Phone number'),
        phoneCode:async()=>prompt('Login code',true),password:async()=>prompt('2FA password',true),onError:async error=>{throw error;}});
    }
    delete target.pending;
    store.write({...target,session:session.save()});
    const {phone: _masked,...account} = identity(user);
    return {connected:true,...account,persisted:true};
  } finally {await client.disconnect();}
}
export async function body(input: Invocation,inline: string|undefined) {
  const file = input.str('text-file');
  const readStdin = input.flag('stdin');
  if (Number(file!==undefined)+Number(readStdin)+Number(inline!==undefined)!==1) throw Error('Provide exactly one text source');
  const text = readStdin ? await stdin() : file!==undefined ? await readFile(file,'utf8') : inline!;
  if (!text.length) throw Error('Message text is empty');
  return text;
}
