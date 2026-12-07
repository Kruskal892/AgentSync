export const providers = ['codex', 'antigravity', 'claude', 'chatgpt', 'manual'] as const;
export type Provider = typeof providers[number];
export const kinds = ['skills', 'mcp', 'settings', 'instructions', 'rules', 'workflows', 'agents', 'memories', 'other'] as const;
export type Kind = typeof kinds[number];
export type Format = 'skill' | 'mcp-server' | 'codex-settings' | 'antigravity-settings' | 'agents-md' | 'gemini-md' | 'claude-md' | 'shared-instructions' | 'codex-rule' | 'antigravity-rule' | 'claude-rule' | 'workflow' | 'codex-agent' | 'antigravity-agent' | 'memory-text' | 'text';
export interface Item {
  id: string;
  name: string;
  kind: Kind;
  format: Format;
  provider: Provider;
  accounts: string[];
  importedAt: string;
  modifiedAt: string;
  hash: string;
  compatible: Provider[];
  enabled: boolean;
  scope: 'global' | 'project' | 'manual';
  files: string[];
  executable: string[];
}
export interface Manifest { version: 1; items: Item[] }
export interface Candidate { name: string; kind: Kind; format: Format; provider: Provider; path: string; compatible: Provider[]; scope: 'global' | 'project' | 'manual'; subkey?: string }
export interface Bundle { item: Item; files: Map<string, Buffer> }
export type Resolution = 'existing' | 'incoming' | 'both' | 'cancel';
export type Resolve = (existing: Bundle, incoming: Bundle) => Promise<Resolution>;
export interface Origin { itemId: string; candidate: Candidate; hash: string; account?: string }
export interface Account { id: string; provider: Provider; label: string; status: 'manual' | 'imported' | 'local'; itemIds: string[]; directories?: string[]; loginOpenedAt?: string; lastImportedAt?: string; identity?: import('./oauth').Identity }
