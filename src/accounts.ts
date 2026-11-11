import * as vscode from 'vscode';
import { randomUUID } from 'node:crypto';
import { Account, Provider, providers } from './model';
import { accountInput, providerDetails } from './providers';

export const accountLimitation = 'Continue with ChatGPT / Google verifies identities connected to AgentSync. It does not sign in another extension, enumerate its sessions, or grant access to cloud memories, conversations, or configuration stores. Local files and reviewed memory text are imported separately. Identity records stay local; access and refresh tokens are not retained.';
export async function addAccount(state: vscode.Memento, input?: unknown): Promise<Account | undefined> {
  if (!input) {
    const selection = await vscode.window.showQuickPick(providers.map(provider => ({ label: providerDetails[provider].name, provider })), { title: 'Add an account or import source' });
    if (!selection) return;
    const label = await vscode.window.showInputBox({ title: 'Account nickname', prompt: 'For example: Personal or Work. Do not enter a password or token.', validateInput: value => { try { accountInput({ provider: selection.provider, label: value }); return undefined; } catch (e) { return (e as Error).message; } } });
    if (!label) return;
    input = { provider: selection.provider, label };
  }
  const parsed = accountInput(input);
  const account: Account = { id: randomUUID(), provider: parsed.provider as Provider, label: parsed.label, status: 'manual', itemIds: [] };
  await state.update('accounts', [...state.get<Account[]>('accounts', []), account]);
  return account;
}
