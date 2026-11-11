import * as vscode from 'vscode';
import * as assert from 'node:assert/strict';
import { Sidebar } from '../src/tree';

export async function run(): Promise<void> {
  const extension = vscode.extensions.getExtension('agentsync-local.agentsync');
  assert.ok(extension, 'AgentSync is discovered by the real extension host');
  await extension.activate(); assert.equal(extension.isActive, true);
  console.log(`AgentSync loaded from ${extension.extensionPath}`);
  const commands = await vscode.commands.getCommands(true);
  for (const contribution of extension.packageJSON.contributes.commands as { command: string }[]) assert.ok(commands.includes(contribution.command), `${contribution.command} is registered`);
  const found = await vscode.commands.executeCommand<number>('agentsync.scan');
  assert.equal(typeof found, 'number'); assert.ok(found! >= 2, 'Finds real fixture skills and instructions');
  const sidebar = new Sidebar(() => ({ items: [], discovered: [], accounts: [], status: 'Local only', extensions: [] }));
  const roots = sidebar.getChildren();
  assert.deepEqual(roots.map(r => r.label), ['GitHub', 'AI Accounts', 'My Collection', 'Local Machine', 'Actions']);
  assert.ok(roots[4].children.some(r => r.command?.command === 'agentsync.restore'));
  sidebar.dispose();
  await vscode.commands.executeCommand('workbench.view.extension.agentsync');
  const before = await vscode.commands.executeCommand<number>('agentsync.scan');
  await vscode.commands.executeCommand('agentsync.addAccount', { provider: 'chatgpt', label: 'Personal (test fixture)' });
  await vscode.commands.executeCommand('agentsync.addAccount', { provider: 'codex', label: 'Work (test fixture)' });
  await vscode.commands.executeCommand('agentsync.addAccount', { provider: 'antigravity', label: 'Team (test fixture)' });
  assert.equal(await vscode.commands.executeCommand('agentsync.openDashboard'), true, 'Dashboard JavaScript renders and reports ready');
  for (let attempt = 0; attempt < 30 && !vscode.window.tabGroups.all.flatMap(group => group.tabs).some(tab => tab.label === 'AgentSync'); attempt++) await new Promise(resolve => setTimeout(resolve, 100));
  assert.ok(vscode.window.tabGroups.all.flatMap(group => group.tabs).some(tab => tab.label === 'AgentSync'));
  assert.ok(before! >= 2);
  console.log('AgentSync extension-host smoke test passed: activation, commands, fixture scanning, source creation, sidebar and dashboard panel.');
  if (process.env.AGENTSYNC_UI_PREVIEW === '1') await new Promise(resolve => setTimeout(resolve, 60_000));
}
