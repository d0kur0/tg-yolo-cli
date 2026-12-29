import {Api, TelegramClient} from 'telegram';
import {StringSession} from 'telegram/sessions/index.js';
import {Logger, LogLevel} from 'telegram/extensions/Logger.js';
import {Raw} from 'telegram/events/Raw.js';
import {DomUtils,parseDocument} from 'htmlparser2';
import {randomInt} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {release,type} from 'node:os';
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
declare const __TG_APP_API_ID__: number | undefined;
declare const __TG_APP_API_HASH__: string | undefined;
type CredentialOverrides = Pick<Secrets,'apiId'|'apiHash'>;

export function effective(saved: Secrets, options: CredentialOverrides = {}): Secrets {
  const apiId = options.apiId ?? (process.env.TG_API_ID === undefined ? saved.apiId : integer(process.env.TG_API_ID,'TG_API_ID'));
  const apiHash = options.apiHash ?? process.env.TG_API_HASH ?? saved.apiHash;
  const session = process.env.TG_SESSION ?? saved.session;
  if (apiId===undefined && apiHash===undefined &&
      typeof __TG_APP_API_ID__==='number' && typeof __TG_APP_API_HASH__==='string') {
    return {...saved,apiId:__TG_APP_API_ID__,apiHash:__TG_APP_API_HASH__,session};
  }
  return {...saved,apiId,apiHash,session};
}
function credentials(options: Secrets) {
  const apiId = options.apiId;
  const apiHash = options.apiHash;
  if (apiId===undefined || apiHash===undefined) throw Error('Telegram API credentials are required. Run tg auth setup --auto or supply your API ID and hash.');
  if (!apiId || !/^[\da-f]{32}$/i.test(apiHash ?? '')) throw Error('A valid api_id and api_hash are required');
  return {apiId, apiHash};
}
export function connect(options: Secrets,verbose: boolean) {
  const {apiId,apiHash} = credentials(options);
  const session = new StringSession(options.session ?? '');
  const client = new TelegramClient(session,apiId,apiHash,{
    connectionRetries:2,requestRetries:2,autoReconnect:false,floodSleepThreshold:0,
    deviceModel:type()+' Desktop',systemVersion:release(),langCode:'en',systemLangCode:'en',
    baseLogger:new TelegramLogger(verbose ? LogLevel.INFO : LogLevel.NONE)
  });
  return {client,session};
}
export function identity(user: Api.TypeUser) {
  if (!(user instanceof Api.User)) return {account_id:user.id.toString()};
  return {account_id:user.id.toString(),username:user.username,name:[user.firstName,user.lastName].filter(Boolean).join(' '),
    phone:user.phone ? '***'+user.phone.slice(-2) : undefined};
}
export async function useClient<T>(saved: Secrets,verbose: boolean,fn: (client: TelegramClient)=>Promise<T>,create = connect) {
  const options = effective(saved);
  if (!options.session) throw Error('Login required. Run tg login or supply TG_SESSION.');
  const {client} = create(options,verbose);
  try {
    await client.connect();
    if (!(await client.checkAuthorization())) throw Error('Telegram session is unauthorized');
    return await fn(client);
  } finally {await client.disconnect();}
}
function explicit(input: Invocation) {
  return {apiId:integer(input.str('api-id'),'api-id'),apiHash:input.str('api-hash')};
}
type ApiCredentials = ReturnType<typeof credentials>;
const portal = 'https://my.telegram.org';
type PortalElement = NonNullable<ReturnType<typeof DomUtils.findOne>>;

function inSummary(element: PortalElement) {
  for (let node = element.parent; node; node=node.parent) {
    if ('name' in node && node.name==='summary') return true;
  }
  return element.name==='summary';
}

function newAppPath(href: string | null | undefined) {
  if (!href) return undefined;
  try {
    const url = new URL(href,portal);
    if (url.origin===portal && url.pathname==='/apps/new') return url.pathname+url.search;
  } catch { /* An invalid URL cannot be used for navigation. */ }
  return undefined;
}

function readPortalApp(page: string) {
  const document = parseDocument(page);
  const byId = (id: string) => DomUtils.findOne(element=>element.attribs.id===id,document.children);
  const fieldValues = (elements: PortalElement[], matches: RegExp) => {
    const values = new Set(elements.filter(element=>!inSummary(element)).flatMap(element=>
      [element.attribs['data-value'],element.attribs['data-copy']].filter(value=>value && matches.test(value))));
    return values.size===1 ? [...values][0] : undefined;
  };
  const dataFields = (scope: PortalElement | typeof document) =>
    DomUtils.findAll(element=>Boolean(element.attribs['data-value'] || element.attribs['data-copy']),scope);
  const field = (name: 'id' | 'hash') => {
    const attributePattern = name==='id' ? /^[1-9]\d{3,11}$/ : /^[a-f0-9]{32}$/i;
    const legacyPattern = name==='id' ? /^\d+$/ : attributePattern;
    const labelPattern = new RegExp('^(?:App\\s+)?api_'+name+'\\s*:?$','i');
    const label = DomUtils.findOne(element=>!inSummary(element)
      && labelPattern.test(DomUtils.textContent(element).trim()),document.children);
    const element = byId('app_'+name) ?? byId('api_'+name)
      ?? (label?.attribs.for ? byId(label.attribs.for) : undefined)
      ?? (label ? DomUtils.nextElementSibling(label) : undefined);
    if (element && !inSummary(element)) {
      const value = fieldValues([element,...dataFields(element)],attributePattern);
      if (value) return value;
      const input = element.name==='input' ? element : DomUtils.findOne(node=>node.name==='input',element.children);
      const visible = (input?.attribs.value ?? DomUtils.textContent(element)).trim();
      if (legacyPattern.test(visible)) return visible;
    }
    for (let row=label?.parent; row && 'attribs' in row; row=row.parent) {
      if (!/(?:^|\s)(?:field|cred)(?:\s|$)/.test(row.attribs.class ?? '')) continue;
      const value = fieldValues([row,...dataFields(row)],attributePattern);
      if (value) return value;
      const valueNode = DomUtils.findOne(node=>!inSummary(node) && /(?:^|\s)vv(?:\s|$)/.test(node.attribs.class ?? ''),row);
      const visible = valueNode && DomUtils.textContent(valueNode).trim();
      if (visible && attributePattern.test(visible)) return visible;
    }
    const edit = byId('app_edit_form');
    return edit ? fieldValues(dataFields(edit),attributePattern) ?? fieldValues(dataFields(document),attributePattern) : undefined;
  };
  const rawId = field('id');
  const apiHash = field('hash');
  if (rawId && /^\d+$/.test(rawId) && /^[a-f0-9]{32}$/i.test(apiHash ?? '')) {
    return {creds:credentials({apiId:integer(rawId,'API ID'),apiHash})};
  }
  const form = byId('app_create_form');
  if (form?.name==='form') {
    const hash = DomUtils.findOne(node=>node.name==='input' && node.attribs.name==='hash'
      && node.attribs.type==='hidden',form.children)?.attribs.value;
    if (hash) return {creationHash:hash};
  }
  const newApp = DomUtils.findOne(element=>element.name==='a' && Boolean(newAppPath(element.attribs.href)),document.children);
  const newPath = newAppPath(newApp?.attribs.href);
  if (newPath) return {newPath};
  throw Error('Could not read the app credentials or creation form from my.telegram.org. Use tg auth setup with your API ID and hash.');
}

export async function provisionApiCredentials(
  phone: string,
  askCode: () => Promise<string>,
  request: typeof fetch = fetch,
): Promise<ApiCredentials> {
  const send = (path: string, fields?: Record<string,string>, cookie?: string) => {
    const headers: Record<string,string> = {};
    if (cookie) headers.Cookie=cookie;
    if (fields) {
      headers['Content-Type']='application/x-www-form-urlencoded';
      headers['X-Requested-With']='fetch';
      headers.Origin=portal;
      headers.Referer=portal+(path.startsWith('/apps/') ? '/apps' : '/auth');
    }
    return request(portal+path,{method:fields ? 'POST' : 'GET',headers,redirect:'manual',
      signal:AbortSignal.timeout(30000),body:fields ? new URLSearchParams(fields) : undefined});
  };
  const response = await send('/auth/send_password',{phone});
  const body = await response.text();
  let challenge: {random_hash?: unknown; text?: unknown} | undefined;
  try {challenge=JSON.parse(body) as typeof challenge;} catch { /* Telegram can respond with a plain-text error. */ }
  if (!response.ok || typeof challenge?.random_hash!=='string' || !challenge.random_hash) {
    const message = (typeof challenge?.text==='string' ? challenge.text : challenge===undefined ? body : '').trim();
    const detail = /^[^<>\x00-\x1f\x7f-\x9f]{1,200}$/.test(message) ? ' '+message : '';
    throw Error('my.telegram.org could not send a confirmation code.'+detail);
  }
  const password = (await askCode()).trim();
  if (!password) throw Error('Telegram confirmation code is required');
  const login = await send('/auth/login',{phone,random_hash:challenge.random_hash,password});
  const loginBody = await login.text();
  if (/invalid confirmation code/i.test(loginBody)) throw Error('Invalid confirmation code from my.telegram.org');
  const cookies = login.headers.getSetCookie?.() ?? [login.headers.get('set-cookie') ?? ''];
  const cookie = cookies.map(header=>header.match(/(?:^|,\s*)(stel_token=[^;,\s]+)/)?.[1]).find(Boolean);
  if (login.status>=400 || !cookie) throw Error('my.telegram.org did not create an authenticated session. Check the confirmation code and try again.');
  const getApp = async () => {
    const apps = await send('/apps',undefined,cookie);
    const page = await apps.text();
    const redirect = [301,302,303].includes(apps.status) ? newAppPath(apps.headers.get('location')) : undefined;
    if (!apps.ok && !redirect) throw Error('Could not open my.telegram.org/apps (HTTP '+apps.status+')');
    const app = redirect ? {newPath:redirect} : readPortalApp(page);
    if (!app.newPath) return app;
    const newApp = await send(app.newPath,undefined,cookie);
    if (!newApp.ok) throw Error('Could not open my.telegram.org/apps/new (HTTP '+newApp.status+')');
    const form = readPortalApp(await newApp.text());
    if (!form.creationHash && !form.creds) throw Error('Could not read the app creation form on my.telegram.org/apps/new');
    return form;
  };
  const existing = await getApp();
  if (existing.creds) return existing.creds;
  if (!existing.creationHash) throw Error('Could not read the app creation form on my.telegram.org');
  const shortName = 'tgyolo'+randomInt(1000000).toString().padStart(6,'0');
  const creation = await send('/apps/create',{hash:existing.creationHash,app_title:'tgYoloCli',app_shortname:shortName,
    app_url:'',app_platform:'desktop',app_desc:''},cookie);
  await creation.text();
  if (creation.status>=400) throw Error('my.telegram.org could not create the app (HTTP '+creation.status+')');
  const created = await getApp();
  if (!created.creds) throw Error('my.telegram.org did not create the app. Retry later or use tg auth setup with your API ID and hash.');
  return created.creds;
}

type AskPassword = (hint?: string) => Promise<string>;
const askPassword: AskPassword = hint=>prompt(hint ? '2FA password (hint: '+hint+')' : '2FA password',true);
const notice = (message: string) => {process.stderr.write(message+'\n');};

function isTelegramError(error: unknown, name: string) {
  return (error as {errorMessage?: string} | null | undefined)?.errorMessage===name;
}

function passwordCallbacks(ask: AskPassword, report: typeof notice) {
  let failures = 0;
  return {
    password:ask,
    onError:async (error: Error) => {
      if (!isTelegramError(error,'PASSWORD_HASH_INVALID') || ++failures>=3) throw error;
      report('Incorrect 2FA password, please try again.');
      return false;
    },
  };
}

function renderQr(token: Buffer) {
  return new Promise<void>(resolve=>{
    qr.generate('tg://login?token='+token.toString('base64url'),{small:true},code=>{
      notice(code);
      resolve();
    });
  });
}

interface QrLoginOptions {
  ask?: AskPassword;
  report?: typeof notice;
  render?: (token: Buffer) => void | Promise<void>;
  pollMs?: number;
}

type QrClient = Pick<TelegramClient,'invoke'|'addEventHandler'|'removeEventHandler'|'_switchDC'|'signInWithPassword'>;
export async function signInWithQr(
  client: QrClient,
  creds: ApiCredentials,
  {ask=askPassword,report=notice,render=renderQr,pollMs=2500}: QrLoginOptions = {},
): Promise<Api.TypeUser> {
  const updates = new Raw({types:[Api.UpdateLoginToken]});
  let updated = false;
  let wake: (()=>void) | undefined;
  const onUpdate = () => {updated=true; wake?.();};
  client.addEventHandler(onUpdate,updates);
  let displayedToken: Buffer | undefined;
  try {
    for (;;) {
      updated=false;
      let result = await client.invoke(new Api.auth.ExportLoginToken({...creds,exceptIds:[]}));
      for (let redirects=0; result instanceof Api.auth.LoginTokenMigrateTo; redirects++) {
        if (redirects===3) throw Error('Too many Telegram QR login redirects');
        await client._switchDC(result.dcId);
        result=await client.invoke(new Api.auth.ImportLoginToken({token:result.token}));
      }
      if (result instanceof Api.auth.LoginTokenSuccess && result.authorization instanceof Api.auth.Authorization) {
        return result.authorization.user;
      }
      if (!(result instanceof Api.auth.LoginToken)) throw Error('Unexpected Telegram QR login response');
      if (!displayedToken?.equals(result.token)) {
        await render(result.token);
        displayedToken=Buffer.from(result.token);
      }
      if (!updated) await new Promise<void>(resolve=>{
        const timer = setTimeout(finish,Math.min(pollMs,Math.max(50,result.expires*1000-Date.now())));
        function finish() {
          clearTimeout(timer);
          wake=undefined;
          resolve();
        }
        wake=finish;
      });
    }
  } catch (error) {
    if (!isTelegramError(error,'SESSION_PASSWORD_NEEDED')) throw error;
  } finally {client.removeEventHandler(onUpdate,updates);}
  report('QR code accepted. Account has 2FA enabled.');
  return client.signInWithPassword(creds,passwordCallbacks(ask,report));
}

export type Connect = typeof connect;
export async function runAuth(input: Invocation,store: Store,profile: string,summary: object,create: Connect = connect,
  provision = provisionApiCredentials,ask = prompt) {
  const {command,args,str,flag} = input;
  const saved = store.read();
  const verbose = flag('verbose');
  if (command === 'status') {
    const active = effective(saved);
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
    const active = effective(saved);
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
  if (command==='login' && args[0] && str('phone')) throw Error('Provide the phone number only once');
  let phone = command === 'login' ? str('phone') ?? args[0] : args[0];
  const phoneLogin = command==='login' && (phone!==undefined || flag('use-phone'));
  const confirm = command === 'auth-confirm';
  if (confirm && (!pending || pending.phone !== phone || pending.expiresAt <= Date.now())) throw Error('No matching unexpired login. Run tg auth-code again.');
  if (str('password') !== undefined && flag('password-stdin')) throw Error('Choose a single password source');
  if (flag('qr') && phoneLogin) throw Error('Choose QR or phone login');
  const setupViaPortal = async (suppliedPhone?: string) => {
    if (ask===prompt && !process.stdin.isTTY) throw Error('API key setup requires an interactive terminal. Supply --api-id and --api-hash instead.');
    const setupPhone = (suppliedPhone ?? await ask('Phone number for one-time API key setup (+...)')).trim();
    if (!/^\+[1-9]\d{3,14}$/.test(setupPhone)) throw Error('Enter the phone number in international format, starting with +');
    const creds = await provision(setupPhone,()=>ask('Confirmation code from Telegram (my.telegram.org)',false));
    const stored = {...saved,...creds};
    store.write(stored);
    notice('Saved personal Telegram API credentials to '+store.backend+'.');
    return {creds,stored,phone:setupPhone};
  };
  if (command === 'auth setup') {
    if (flag('auto')) {
      if (from.apiId!==undefined || from.apiHash!==undefined) throw Error('Choose --auto or manual API credentials');
      await setupViaPortal();
    } else {
      const creds=credentials({
        apiId:from.apiId ?? integer(await ask('API ID'),'api id'),
        apiHash:from.apiHash ?? await ask('API hash',true),
      });
      store.write({...saved,...creds});
    }
    return {configured:true,profile,storage_backend:store.backend};
  }
  const options = effective(confirm ? {...saved,apiId:saved.apiId ?? pending?.apiId,apiHash:saved.apiHash ?? pending?.apiHash} : saved,from);
  let creds: ApiCredentials;
  // Retain explicit user credentials. Build-time and environment defaults stay ephemeral.
  let target = {...saved,apiId:from.apiId ?? saved.apiId,apiHash:from.apiHash ?? saved.apiHash};
  if (command==='login' && options.apiId===undefined && options.apiHash===undefined) {
    const setup=await setupViaPortal(phone);
    if (phoneLogin) phone=setup.phone;
    creds=setup.creds;
    target={...target,...setup.stored};
  } else {
    creds=credentials(options);
  }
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
        if (!isTelegramError(error,'SESSION_PASSWORD_NEEDED')) throw error;
        const password = str('password') ?? (flag('password-stdin') ? (await stdin()).replace(/\r?\n$/,'') : undefined);
        if (!password) throw Error('Telegram requires 2FA. Supply --password-stdin or --password.');
        user = await client.signInWithPassword(creds,{password:async()=>password,onError:async error=>{throw error;}});
      }
    } else if (!phoneLogin) {
      notice('Scan this QR code in Telegram (Settings -> Devices -> Link Desktop Device), or use "tg login --use-phone" for phone login:');
      user = await signInWithQr(client,creds);
    } else {
      user = await client.signInUser(creds,{phoneNumber:async()=>phone ?? prompt('Phone number (+...)'),
        phoneCode:async()=>prompt('Login code'),...passwordCallbacks(askPassword,notice)});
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
