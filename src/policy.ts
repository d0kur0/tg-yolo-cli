export const levels = ['none','read','write','admin'] as const;
export type Level = Exclude<typeof levels[number],'none'>;
export const actions = ['send','edit','delete','forward','react','pin','unpin','upload','download','mark-read','search','members'];
export interface Grant { level: Level; label?: string; added_at: string; peer_id?: string; aliases?: string[] }
export interface Policy {
  yolo: boolean;
  default_chat_policy: 'none'|'read';
  allowed_chats: Record<string,Grant>;
  denied_chats: Record<string,{label?: string; peer_id?: string}>;
  disabled_actions: string[];
  max_download_mb: number;
  max_upload_mb: number;
}
export function defaults(): Policy {
  return {yolo:false,default_chat_policy:'none',allowed_chats:{},denied_chats:{},disabled_actions:[],max_download_mb:50,max_upload_mb:50};
}
export function normalize(value: string) {
  const clean = value.trim().toLowerCase();
  return /^-?\d+$/.test(clean) ? BigInt(clean).toString() : clean;
}
export class Guard {
  readonly source: 'flag'|'env'|'config'|'off';
  constructor(readonly policy: Policy, flag = false, env = process.env.TG_YOLO) {
    this.source = flag ? 'flag' : /^(1|true)$/i.test(env ?? '') ? 'env' : policy.yolo ? 'config' : 'off';
  }
  get yolo() { return this.source !== 'off'; }
  level(ids: string[]): typeof levels[number] {
    if (this.yolo) return 'admin';
    const keys = ids.map(normalize);
    for (const [key, entry] of Object.entries(this.policy.denied_chats)) {
      if (keys.includes(key) || (entry.peer_id && keys.includes(entry.peer_id))) return 'none';
    }
    let level: typeof levels[number] = this.policy.default_chat_policy;
    for (const [key, entry] of Object.entries(this.policy.allowed_chats)) {
      if (keys.includes(entry.peer_id ?? key) && levels.indexOf(entry.level) > levels.indexOf(level)) level = entry.level;
    }
    return level;
  }
  action(action: string) {
    if (!this.yolo && this.policy.disabled_actions.includes(action)) throw Error('Policy disables ' + action);
  }
  require(ids: string[], level: Level, action: string) {
    this.action(action);
    if (levels.indexOf(this.level(ids)) < levels.indexOf(level)) throw Error('Policy requires ' + level + ' access for ' + action + ' on ' + ids[0]);
  }
  size(action: 'upload'|'download', bytes?: bigint) {
    if (this.yolo) return;
    const max = this.policy[action === 'upload' ? 'max_upload_mb' : 'max_download_mb'];
    if (bytes === undefined || bytes > BigInt(Math.floor(max * 1048576))) throw Error('Policy requires a known file size within ' + max + ' MiB for ' + action);
  }
  raw() {
    if (!this.yolo) throw Error('Policy requires YOLO for raw. Enable with --yolo or tg access yolo on.');
  }
}
