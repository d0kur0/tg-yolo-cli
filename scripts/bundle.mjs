import { build } from 'esbuild';
import { readFile, readdir, rm, writeFile } from 'node:fs/promises';
const appApiId = process.env.TG_APP_API_ID?.trim() || undefined;
const appApiHash = process.env.TG_APP_API_HASH?.trim() || undefined;
if (appApiId !== undefined || appApiHash !== undefined) {
  if (!appApiId || !/^[1-9]\d*$/.test(appApiId) || Number(appApiId)>2147483647 || !/^[a-f0-9]{32}$/i.test(appApiHash ?? '')) {
    throw new Error('Provide both a valid TG_APP_API_ID and TG_APP_API_HASH, or leave both unset');
  }
}
await rm(new URL('../dist/',import.meta.url),{recursive:true,force:true});
const bundle = await build({
  entryPoints:['src/cli.ts'], outfile:'dist/cli.js', bundle:true, platform:'node', format:'esm',
  target:'node20', metafile:true, legalComments:'inline',
  banner:{js:"import {createRequire as bundleRequire} from 'node:module'; const require = bundleRequire(import.meta.url); const tgLibraryLog = (...args) => { if (process.argv.includes('--verbose')) console.error(...args); };"},
  alias:{websocket:'./scripts/websocket.cjs'},
  external:['bufferutil','utf-8-validate'],
  define:{
    'console.log':'tgLibraryLog','console.warn':'tgLibraryLog','console.error':'tgLibraryLog',
    'process.env.WS_NO_BUFFER_UTIL':'"1"','process.env.WS_NO_UTF_8_VALIDATE':'"1"',
    __TG_APP_API_ID__:appApiId ?? 'undefined',
    __TG_APP_API_HASH__:appApiHash ? JSON.stringify(appApiHash) : 'undefined',
  },
});
const packages = new Set(Object.keys(bundle.metafile.inputs).flatMap(path=>{
  const match=path.match(/^node_modules\/((?:@[^/]+\/)?[^/]+)/);
  return match ? [match[1]] : [];
}));
const notices = [];
for (const name of [...packages].sort()) {
  const root='node_modules/'+name;
  const {version,license}=JSON.parse(await readFile(root+'/package.json','utf8'));
  const files=(await readdir(root)).filter(file=>/^(licen[cs]e|copying|notice)(\.|$)/i.test(file));
  notices.push(name+' '+version+' ('+(license ?? 'see license terms')+')\n'+
    (await Promise.all(files.map(file=>readFile(root+'/'+file,'utf8')))).join('\n'));
}
await writeFile('dist/THIRD_PARTY_NOTICES.txt',notices.join('\n\n'));
