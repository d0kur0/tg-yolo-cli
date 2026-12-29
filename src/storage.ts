import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { chmodSync,closeSync,lstatSync,mkdirSync,openSync,readFileSync,renameSync,writeFileSync,rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { defaults, levels } from './policy.js';
import type { Policy } from './policy.js';
import { windowsScript } from './windows.js';

const root = join(process.platform === 'win32' ? process.env.APPDATA ?? join(homedir(),'AppData','Roaming') : process.env.XDG_CONFIG_HOME ?? join(homedir(),'.config'),'tg-yolo-cli');
export function configPath(path?: string) { return resolve(path ?? process.env.TG_CLI_CONFIG ?? join(root,'config.json')); }
export function readJson(path: string): unknown {
  try { return JSON.parse(readFileSync(path,'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
}
export function writeJson(path: string, value: unknown) {
  mkdirSync(dirname(path),{recursive:true,mode:0o700});
  const temporary = path + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(temporary,JSON.stringify(value,null,2)+'\n',{mode:0o600,flag:'wx'});
    renameSync(temporary,path);
  } finally { rmSync(temporary,{force:true}); }
}
export function profileName(name = 'default') {
  if (!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(name) || name === 'constructor' || name === 'prototype') throw Error('Invalid profile name');
  return name;
}
export function policyFor(path: string, profile: string) {
  const document = readJson(path) ?? {};
  if (typeof document !== 'object' || Array.isArray(document)) throw Error('Invalid config document');
  const profiles = document as Record<string,Policy>;
  const policy = Object.assign(defaults(),profiles[profile]);
  const map = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value);
  if (typeof policy.yolo !== 'boolean' || !['none','read'].includes(policy.default_chat_policy)
      || !map(policy.allowed_chats) || !map(policy.denied_chats) || !Array.isArray(policy.disabled_actions)
      || !policy.disabled_actions.every(v=>typeof v==='string')
      || ![policy.max_upload_mb,policy.max_download_mb].every(v=>Number.isFinite(v)&&v>=0&&v<=Number.MAX_SAFE_INTEGER/1048576)
      || !Object.values(policy.allowed_chats).every(v=>v && levels.slice(1).includes(v.level) && (v.aliases===undefined || Array.isArray(v.aliases)))
      || !Object.values(policy.denied_chats).every(v=>v && typeof v==='object')) throw Error('Invalid policy config');
  const snapshot = JSON.stringify(profiles[profile]);
  return {policy,save(next: Policy) {
    mkdirSync(dirname(path),{recursive:true,mode:0o700});
    const lockPath = path+'.lock';
    const lock = openSync(lockPath,'wx',0o600);
    try {
      const current = (readJson(path) ?? {}) as Record<string,Policy>;
      if (JSON.stringify(current[profile]) !== snapshot) throw Error('Policy changed concurrently. Run the command again.');
      writeJson(path,{...current,[profile]:next});
    } finally {closeSync(lock);rmSync(lockPath,{force:true});}
  }};
}
export interface Secrets {
  apiId?: number; apiHash?: string; session?: string;
  pending?: {phone:string; hash:string; session:string; expiresAt:number; apiId?:number; apiHash?:string};
}
type Mode = 'read'|'write'|'delete';
export function secretStore(profile: string,path = join(root,'credentials.json'),platform: string = process.platform) {
  const target = 'tg-yolo-cli/' + profileName(profile);
  let backend = platform === 'win32' ? 'windows-credential-manager' : platform === 'darwin' ? 'macos-keychain' : platform === 'linux' ? 'secret-tool' : 'file';
  const fallback = () => {
    try {
      const file = lstatSync(path);
      if (!file.isFile()) throw Error('Credential path must be a regular file');
      if (process.platform !== 'win32' && (file.mode & 0o077)) chmodSync(path,0o600);
    } catch (error) {if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;}
    return (readJson(path) ?? {}) as Record<string,Secrets>;
  };
  function invoke(mode: Mode,value?: Secrets): Secrets {
    if (backend !== 'file') {
      const json = value && JSON.stringify(value);
      const input = json === undefined ? undefined : Buffer.from(json);
      const args = ['service','tg-yolo-cli','profile',profile];
      const options = {windowsHide:true,timeout:30000,input};
      try {
        const result = backend === 'windows-credential-manager'
          ? spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(windowsScript,'utf16le').toString('base64')],
            {...options,env:{...process.env,TG_CREDENTIAL_TARGET:target,TG_CREDENTIAL_MODE:mode}})
          : backend === 'macos-keychain'
          ? spawnSync('security', mode === 'read' ? ['find-generic-password','-s',target,'-w']
            : mode === 'delete' ? ['delete-generic-password','-s',target] : ['-i'],
            {...options,input:mode === 'write' ? 'add-generic-password -U -a '+profile+' -s '+target+' -w '+JSON.stringify(json)+'\n' : undefined})
          : spawnSync('secret-tool',mode === 'read' ? ['lookup',...args] : mode === 'delete' ? ['clear',...args] : ['store','--label='+target,...args],options);
        if (result.status === 0 && !(backend === 'macos-keychain' && mode === 'write' && /SecKeychain|error:/i.test(result.stderr.toString()))) {
          try {
            if (mode === 'read' && result.stdout.length) return JSON.parse(result.stdout.toString());
            if (backend === 'secret-tool') {
              const data = fallback();
              if (mode === 'read') return data[profile] ?? {};
              if (Object.hasOwn(data,profile)) {delete data[profile];writeJson(path,data);}
            }
            return {};
          } finally {result.stdout.fill(0);}
        }
        if (backend === 'macos-keychain' && mode !== 'write' && result.status === 44) return {};
        if (backend !== 'secret-tool') throw Error('Could not access ' + backend);
        if (mode === 'read' && result.status === 1 && !result.stderr.toString().trim() && !Object.hasOwn(fallback(),profile)) return {};
        backend = 'file';
      } finally {input?.fill(0);}
    }
    const data = fallback();
    if (mode === 'read') return data[profile] ?? {};
    if (mode === 'delete') delete data[profile];
    else data[profile] = value!;
    writeJson(path,data);
    return {};
  }
  return {get backend(){return backend;},read:()=>invoke('read'),write:(value: Secrets)=>invoke('write',value),remove:()=>invoke('delete')};
}
export type Store = ReturnType<typeof secretStore>;
