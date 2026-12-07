import * as path from 'node:path';
import { Account, Candidate, Provider, providers } from './model';
import { randomUUID } from 'node:crypto';
import { Identity } from './oauth';

export const providerDetails: Record<Provider, { name: string; initial: string; extensionId?: string; signInCommand?: string; url: string; description: string }> = {
  chatgpt: { name: 'ChatGPT', initial: 'Ch', url: 'https://chatgpt.com/', description: 'Verify your account with Continue with ChatGPT. Import reviewed instructions, skills, and memory text separately.' },
  codex: { name: 'Codex', initial: 'Cx', extensionId: 'openai.chatgpt', signInCommand: 'chatgpt.openSidebar', url: 'https://learn.chatgpt.com/docs/auth', description: 'Verify your ChatGPT identity for this source. Local Codex sign-in and configuration imports remain separate.' },
  antigravity: { name: 'Antigravity', initial: 'Ag', extensionId: 'google.google-antigravity', signInCommand: 'antigravity.signIn', url: 'https://antigravity.google/docs/getting-started', description: 'Verify your Google identity with an AgentSync Desktop OAuth client. Import Antigravity local files separately.' },
  claude: { name: 'Claude', initial: 'Cl', extensionId: 'anthropic.claude-code', url: 'https://claude.ai/', description: 'Import and deploy Claude Code skills, CLAUDE.md rules, and MCP configurations.' },
  manual: { name: 'Other tool', initial: '+', url: 'https://agentskills.io/', description: 'A named source for portable skills and text. No authentication integration.' }
};
export function accountInput(value: unknown): { provider: Provider; label: string } {
  const input = value as { provider?: unknown; label?: unknown } | undefined;
  if (!input || !providers.includes(input.provider as Provider) || typeof input.label !== 'string' || !input.label.trim() || input.label.trim().length > 100 || /[\x00-\x1f\x7f]/.test(input.label)) throw new Error('Choose a provider and enter an account nickname of 1–100 characters.');
  return { provider: input.provider as Provider, label: input.label.trim() };
}
export function candidatesForAccount(candidates: Candidate[], account: Account): Candidate[] {
  if (account.directories?.length) return candidates.filter(c => account.directories!.some(dir => {
    const relative = path.relative(path.resolve(dir), path.resolve(c.path));
    return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
  }));
  return candidates.filter(c => c.provider === account.provider || c.format === 'skill' || c.provider === 'manual');
}
export function verifiedAccount(accounts: Account[], provider: Provider, identity: Identity, selectedId?: string): Account[] {
  const selected = selectedId ? accounts.find(a => a.id === selectedId) : undefined;
  if (selectedId && (!selected || selected.provider !== provider)) throw new Error('Choose an existing source for this provider.');
  if ((provider === 'chatgpt' || provider === 'codex') ? identity.issuer !== 'https://auth.openai.com' : provider !== 'antigravity' || identity.issuer !== 'https://accounts.google.com') throw new Error('The verified identity does not match this provider.');
  const same = accounts.find(a => a.provider === provider && a.identity?.issuer === identity.issuer && a.identity.subject === identity.subject && a.identity.clientId === identity.clientId);
  if (selected?.identity && (selected.identity.issuer !== identity.issuer || selected.identity.subject !== identity.subject || selected.identity.clientId !== identity.clientId)) throw new Error('A different identity is already linked to this source.');
  if (same && selected && same.id !== selected.id) throw new Error('This identity is already linked to another account source. Use that source or remove its identity link first.');
  const account = selected || same || { id: randomUUID(), provider, label: (identity.email || identity.name || providerDetails[provider].name).slice(0, 100), status: 'manual' as const, itemIds: [] };
  const updated = { ...account, identity };
  return accounts.some(a => a.id === updated.id) ? accounts.map(a => a.id === updated.id ? updated : a) : [...accounts, updated];
}
