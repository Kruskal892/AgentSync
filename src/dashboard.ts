import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import { ViewState } from './tree';
import { providers } from './model';
import { providerDetails } from './providers';
import { DashboardMessage, discoveryId, parseDashboardMessage } from './dashboard-model';

export interface Activity { at: string; action: string; detail: string; failed: boolean }
export interface DashboardState extends ViewState { busy: boolean; error?: string; autoSync: boolean; activity: Activity[] }
export class Dashboard implements vscode.WebviewViewProvider, vscode.Disposable {
  private panel?: vscode.WebviewPanel;
  private readonly surfaces = new Map<vscode.Webview, vscode.Disposable[]>();
  private readonly initialized = new WeakSet<vscode.Webview>();
  private readonly rendered = new vscode.EventEmitter<vscode.Webview>();
  constructor(private readonly extensionUri: vscode.Uri, private readonly state: () => DashboardState, private readonly action: (message: DashboardMessage) => Promise<boolean>) {}
  resolveWebviewView(view: vscode.WebviewView): void { this.attach(view.webview, 'sidebar', view.onDidDispose.bind(view)); }
  async open(): Promise<void> {
    if (this.panel) this.panel.reveal();
    else {
      this.panel = vscode.window.createWebviewPanel('agentsync.workspace', 'AgentSync', vscode.ViewColumn.One, { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'resources')] });
      this.panel.iconPath = vscode.Uri.joinPath(this.extensionUri, 'resources', 'agentsync.svg');
      this.attach(this.panel.webview, 'workspace', this.panel.onDidDispose.bind(this.panel));
      this.panel.onDidDispose(() => { this.panel = undefined; });
    }
    const webview = this.panel.webview;
    if (this.initialized.has(webview)) return;
    await new Promise<void>((resolve, reject) => {
      const subscription = this.rendered.event(view => { if (view === webview) { clearTimeout(timeout); subscription.dispose(); resolve(); } });
      const timeout = setTimeout(() => { subscription.dispose(); reject(new Error('The workspace did not finish loading. Close and reopen it, or use the native File explorer.')); }, 15_000);
    });
  }
  private attach(webview: vscode.Webview, surface: string, onDispose: vscode.Event<void>): void {
    webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'resources')] };
    const nonce = randomBytes(24).toString('base64');
    const resource = (file: string): string => webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'resources', file)).toString();
    webview.html = `<!doctype html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource}; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';"><link rel="stylesheet" href="${resource('dashboard.css')}"><title>AgentSync</title></head><body data-surface="${surface}"><div id="app"><p class="loading" role="status">Opening your AgentSync workspace…</p></div><dialog id="account-dialog" aria-labelledby="dialog-title"><form id="account-form"><h2 id="dialog-title">Add an account</h2><p>Save a source for your imports. Sign in through the provider after adding it.</p><label for="provider">Provider</label><select id="provider" name="provider"></select><label for="nickname">Account nickname</label><input id="nickname" name="nickname" placeholder="Personal, work, or a team name" maxlength="100" required autocomplete="off"><p id="form-error" role="alert"></p><div class="dialog-actions"><button type="button" id="cancel-account" class="secondary">Cancel</button><button type="submit">Add account</button></div></form></dialog><script nonce="${nonce}" src="${resource('dashboard.js')}"></script></body></html>`;
    const subscriptions = [webview.onDidReceiveMessage(async value => {
      try {
        if (value?.action === 'ready') { this.refresh(); return; }
        if (value?.action === 'rendered') { this.initialized.add(webview); this.rendered.fire(webview); return; }
        const message = parseDashboardMessage(value);
        const ok = await this.action(message);
        await webview.postMessage({ type: 'result', action: message.action, ok });
      } catch (e) { await webview.postMessage({ type: 'error', message: e instanceof Error ? e.message : String(e) }); }
    })];
    subscriptions.push(onDispose(() => { for (const subscription of subscriptions) subscription.dispose(); this.surfaces.delete(webview); }));
    this.surfaces.set(webview, subscriptions);
  }
  refresh(): void {
    const state = this.state();
    const snapshot = {
      busy: state.busy, error: state.error, status: state.status, repository: state.repository, github: state.github, lastSync: state.lastSync, autoSync: state.autoSync, activity: state.activity,
      providers: providers.map(id => ({ id, name: providerDetails[id].name, initial: providerDetails[id].initial, description: providerDetails[id].description, installed: !!providerDetails[id].extensionId && !!vscode.extensions.getExtension(providerDetails[id].extensionId!) })),
      accounts: state.accounts.map(a => ({ id: a.id, label: a.label, provider: a.provider, status: a.status, count: state.items.filter(i => i.accounts.includes(a.id)).length, directories: a.directories || [], loginOpenedAt: a.loginOpenedAt, lastImportedAt: a.lastImportedAt,
        identity: a.identity ? { email: a.identity.email, emailVerified: a.identity.emailVerified, name: a.identity.name, verifiedAt: a.identity.verifiedAt, expiresAt: a.identity.expiresAt } : undefined })),
      items: state.items.map(i => ({ id: i.id, name: i.name, kind: i.kind, provider: i.provider, enabled: i.enabled, scope: i.scope, fileCount: i.files.length, modifiedAt: i.modifiedAt, accountIds: i.accounts, compatible: i.compatible })),
      discovered: state.discovered.map(c => ({ id: discoveryId(c.path), name: c.name, path: c.path, kind: c.kind, provider: c.provider, scope: c.scope })), extensions: state.extensions
    };
    for (const webview of this.surfaces.keys()) void webview.postMessage({ type: 'state', state: snapshot });
  }
  dispose(): void {
    for (const subscriptions of this.surfaces.values()) for (const subscription of subscriptions) subscription.dispose();
    this.surfaces.clear(); this.rendered.dispose(); this.panel?.dispose();
  }
}
