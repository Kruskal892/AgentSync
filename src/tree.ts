import * as vscode from 'vscode';
import { Account, Candidate, Item, kinds, providers } from './model';
export class Node extends vscode.TreeItem {
  constructor(label: string, readonly children: Node[] = [], command?: string, argument?: unknown, description?: string) {
    super(label, children.length ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
    this.description = description;
    if (command) this.command = { command, title: label, arguments: argument === undefined ? [] : [argument] };
  }
}
export interface ViewState { items: Item[]; discovered: Candidate[]; accounts: Account[]; repository?: string; github?: string; status: string; lastSync?: string; extensions: string[] }
export class Sidebar implements vscode.TreeDataProvider<Node>, vscode.Disposable {
  private readonly change = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.change.event;
  constructor(private readonly state: () => ViewState) {}
  refresh(): void { this.change.fire(undefined); }
  dispose(): void { this.change.dispose(); }
  getTreeItem(node: Node): vscode.TreeItem { return node; }
  getChildren(node?: Node): Node[] {
    if (node) return node.children;
    const s = this.state();
    const action = (label: string, id: string): Node => new Node(label, [], `agentsync.${id}`);
    const accountGroups = providers.map(provider => new Node(provider, s.accounts.filter(a => a.provider === provider).map(a => {
      const count = s.items.filter(i => i.accounts.includes(a.id)).length;
      const row = new Node(a.label, [], 'agentsync.account', a, `${a.status} · ${count} imported${a.status === 'local' ? ` · ${s.discovered.filter(c => c.provider === a.provider).length} discovered` : ''}`);
      row.description = `${a.identity ? Date.parse(a.identity.expiresAt) > Date.now() ? 'identity verified' : 'reverify identity' : a.status} · ${count} imported`;
      row.tooltip = a.identity ? `${a.identity.email || a.identity.name || 'Verified provider identity'}\nIdentity checked ${a.identity.verifiedAt}. Configuration imports are separate.` : 'Local import source; identity has not been verified.'; row.iconPath = new vscode.ThemeIcon('account'); return row;
    })));
    return [
      new Node('GitHub', [action(s.github ? `Connected: ${s.github}` : 'Connect GitHub', 'connect'), action(s.repository || 'Select / Create Repository', 'repository'), new Node(`Status: ${s.status}`), new Node(`Last Sync: ${s.lastSync ? new Date(s.lastSync).toLocaleString() : 'Never'}`), action('Sync All', 'sync')]),
      new Node('AI Accounts', [...accountGroups, action('Add / Import Account', 'addAccount')]),
      new Node('My Collection', kinds.map(kind => new Node(`${kind} (${s.items.filter(i => i.kind === kind).length})`, s.items.filter(i => i.kind === kind).map(item => {
        const row = new Node(item.name, [], 'agentsync.item', item, `${item.enabled ? '' : 'disabled · '}${item.provider} · ${item.scope}`);
        row.tooltip = `${item.format}\nCompatible: ${item.compatible.join(', ') || 'manual export only'}\n${item.files.length} files\n${item.hash}`;
        row.iconPath = new vscode.ThemeIcon(item.enabled ? 'file-code' : 'circle-slash'); return row;
      })))),
      new Node('Local Machine', [...s.extensions.map(e => new Node(e)), ...['codex', 'antigravity', 'claude', 'manual'].map(provider => new Node(`${provider} (${s.discovered.filter(c => c.provider === provider).length})`, s.discovered.filter(c => c.provider === provider).map(c => {
        const row = new Node(c.name, [], 'vscode.open', vscode.Uri.file(c.kind === 'skills' ? `${c.path}/SKILL.md` : c.path), c.kind); row.tooltip = `${c.path}\n${c.scope}`; return row;
      }))), action('Scan Local Machine', 'scan'), action('Add Scan Directory', 'addDirectory')]),
      new Node('Actions', [action('Open AgentSync workspace', 'openDashboard'), action('Merge AGENTS.md / GEMINI.md', 'mergeInstructions'), action('Import Local Configurations', 'import'), action('Import File / Folder', 'importFiles'), action('Import reviewed memory text', 'importMemories'), action('Sync to GitHub', 'sync'), action('Push Collection', 'push'), action('Pull Collection', 'pull'), action('Install to All Agents', 'install'), action('Install to Codex', 'installCodex'), action('Install to Antigravity', 'installAntigravity'), action('Install to Claude', 'installClaude'), action('Restore All', 'restore'), action('Export Portable Collection', 'export'), action('Open Library', 'openLibrary'), action('Open Settings', 'settings')])
    ].map(row => { row.collapsibleState = vscode.TreeItemCollapsibleState.Expanded; return row; });
  }
}
