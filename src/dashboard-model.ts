import { createHash } from 'node:crypto';
import { Candidate, Provider } from './model';
import { accountInput } from './providers';

const actions = ['openDashboard', 'scan', 'sync', 'connect', 'switchGithub', 'repository', 'push', 'pull', 'restore', 'install', 'installCodex', 'installAntigravity', 'installClaude', 'addAccount', 'signIn', 'authenticate', 'configureGoogle', 'unlinkIdentity', 'openProvider', 'mergeInstructions', 'syncAccount', 'importFiles', 'importMemories', 'accountFolders', 'renameAccount', 'removeAccount', 'manageItem', 'toggleItem', 'removeItem', 'importSelection', 'settings', 'openLibrary', 'export', 'addDirectory', 'autoSync'] as const;
export interface DashboardMessage { action: typeof actions[number]; accountId?: string; itemId?: string; provider?: Provider; label?: string; ids?: string[]; enabled?: boolean }
export function discoveryId(source: string): string { return createHash('sha256').update(source).digest('hex'); }
export function candidateId(candidate: Pick<Candidate, 'path' | 'subkey'>): string {
  return discoveryId(candidate.subkey ? `${candidate.path}#${candidate.subkey}` : candidate.path);
}
export function parseDashboardMessage(value: unknown): DashboardMessage {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid interface request.');
  const message = value as DashboardMessage;
  if (!actions.includes(message.action)) throw new Error('Unknown interface action.');
  for (const id of [message.accountId, message.itemId]) if (id !== undefined && (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(id))) throw new Error('Invalid item/account identifier.');
  if (message.ids !== undefined && (!Array.isArray(message.ids) || message.ids.length > 1000 || message.ids.some(id => typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)))) throw new Error('Invalid file selection.');
  if (message.action === 'addAccount') accountInput(message);
  if (message.action === 'authenticate' && !['chatgpt', 'codex', 'antigravity'].includes(message.provider || '')) throw new Error('Choose a supported identity provider.');
  if (message.action === 'autoSync' && typeof message.enabled !== 'boolean') throw new Error('Choose whether automatic sync is enabled.');
  return { action: message.action, accountId: message.accountId, itemId: message.itemId, provider: message.provider, label: message.label, ids: message.ids, enabled: message.enabled };
}
