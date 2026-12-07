import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { randomUUID } from 'node:crypto';
import { Account, Bundle, Candidate, Item, Origin, Provider, Resolution, Resolve } from './model';
import { atomicJson, digest, exists, noLinks, readFiles, removePath, writeFiles } from './files';
import { Library, fromCandidate, portable, renameSkill, validateBundle } from './library';
import { scan } from './scanner';
import { GitHub, githubRequest } from './github';
import { mergeRemote, synchronize } from './sync';
import { InstallPaths, InstallRecord, activeAntigravityPluginSkills, cleanupInstructionDuplicates, cleanupRemovedClones, cleanupSkillDuplicates, installBundle, installMergedConfig, isMergedTargetItem, readInstallation, targetPath } from './installer';
import { accountLimitation, addAccount } from './accounts';
import { Sidebar } from './tree';
import { Activity, Dashboard } from './dashboard';
import { DashboardMessage, candidateId, parseDashboardMessage } from './dashboard-model';
import { accountInput, candidatesForAccount, providerDetails, verifiedAccount } from './providers';
import { googleClient, oauthSignIn } from './oauth';
import { isExcludedRule, mergeableInstruction, mergeInstructions } from './instructions';

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const storage = context.globalStorageUri.fsPath;
  const library = new Library(path.join(storage, 'agent-library'), path.join(storage, 'backups', 'library'));
  const output = vscode.window.createOutputChannel('AgentSync'); context.subscriptions.push(output);
  await library.load();
  let discovered: Candidate[] = [];
  let githubLabel: string | undefined;
  let status = 'Local only';
  let busy = false;
  let lastError: string | undefined;
  let suppressUntil = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let watchers: vscode.FileSystemWatcher[] = [];
  const config = (): vscode.WorkspaceConfiguration => vscode.workspace.getConfiguration('agentsync');
  const state = context.globalState;
  const accounts = (): Account[] => state.get<Account[]>('accounts', []);
  const origins = (): Origin[] => state.get<Origin[]>('origins', []);
  const resolvePath = (value: string): string => path.resolve(value.startsWith('~') ? path.join(os.homedir(), value.slice(1)) : value);
  const paths = (): InstallPaths => ({ home: os.homedir(), codexHome: resolvePath(config().get<string>('codexHome') || process.env.CODEX_HOME || path.join(os.homedir(), '.codex')), codexSkills: resolvePath(config().get<string>('codexSkillsPath') || path.join(os.homedir(), '.agents', 'skills')), antigravityHome: resolvePath(config().get<string>('antigravityHome') || path.join(os.homedir(), '.gemini', 'config')), claudeHome: resolvePath(config().get<string>('claudeHome') || path.join(os.homedir(), '.claude')) });
  const extensions = (): string[] => ['openai.chatgpt', 'google.google-antigravity', 'anthropic.claude-code'].map(id => {
    const extension = vscode.extensions.getExtension(id); return `${id}: ${extension ? extension.packageJSON.version as string : 'not installed in this host'}`;
  });
  const sidebar = new Sidebar(() => ({ items: library.manifest.items, discovered, accounts: accounts(), repository: state.get<string>('repository'), github: githubLabel, status, lastSync: state.get<string>('lastSync'), extensions: extensions() }));
  context.subscriptions.push(sidebar, vscode.window.registerTreeDataProvider('agentsync.library', sidebar));
  const dashboard = new Dashboard(context.extensionUri, () => ({ items: library.manifest.items, discovered, accounts: accounts(), repository: state.get<string>('repository'), github: githubLabel, status, lastSync: state.get<string>('lastSync'), extensions: extensions(), busy, error: lastError, autoSync: config().get<boolean>('autoSync', false), activity: state.get<Activity[]>('activity', []) }), dispatch);
  context.subscriptions.push(dashboard, vscode.window.registerWebviewViewProvider('agentsync.dashboard', dashboard), sidebar.onDidChangeTreeData(() => dashboard.refresh()));

  const resolve: Resolve = async (existing, incoming) => {
    const root = path.join(storage, 'conflicts', randomUUID());
    await writeFiles(path.join(root, 'existing'), existing.files, existing.item.executable);
    await writeFiles(path.join(root, 'incoming'), incoming.files, incoming.item.executable);
    const names = [...new Set([...existing.files.keys(), ...incoming.files.keys()])].sort();
    async function compare(): Promise<void> {
      const file = await vscode.window.showQuickPick(names, { title: `Compare ${existing.item.name}: choose a file` });
      if (!file) return;
      for (const side of ['existing', 'incoming']) {
        const target = path.join(root, side, file);
        if (!await exists(target)) { await fs.mkdir(path.dirname(target), { recursive: true }); await fs.writeFile(target, ''); }
      }
      await vscode.commands.executeCommand('vscode.diff', vscode.Uri.file(path.join(root, 'existing', file)), vscode.Uri.file(path.join(root, 'incoming', file)), `${existing.item.name}: existing ↔ imported`);
    }
    while (true) {
      const noBoth = ['skills', 'mcp', 'settings', 'instructions'].includes(existing.item.kind);
      const options = noBoth
        ? ['Compare files', 'Keep existing', 'Use imported', 'Manually merge', 'Cancel']
        : ['Compare files', 'Keep existing', 'Use imported', 'Keep both', 'Manually merge', 'Cancel'];
      const placeHolder = noBoth
        ? `Existing: ${existing.item.provider} · Imported: ${incoming.item.provider} — one canonical item syncs to all compatible agents & accounts`
        : `Existing: ${existing.item.provider}, ${existing.item.enabled ? 'enabled' : 'disabled'} · Imported: ${incoming.item.provider}, ${incoming.item.enabled ? 'enabled' : 'disabled'}`;
      const choice = await vscode.window.showQuickPick(options, { title: `Conflict: ${existing.item.name}`, placeHolder });
      if (choice === 'Compare files') { await compare(); continue; }
      if (choice === 'Keep existing') return 'existing';
      if (choice === 'Use imported') return 'incoming';
      if (choice === 'Keep both') return 'both';
      if (choice === 'Manually merge') {
        const merged = path.join(root, 'merged');
        if (!await exists(merged)) await writeFiles(merged, existing.files, existing.item.executable);
        const file = await vscode.window.showQuickPick(names, { title: 'Choose a file to edit in the merged copy' });
        if (!file) continue;
        const target = path.join(merged, file);
        if (!await exists(target)) { await fs.mkdir(path.dirname(target), { recursive: true }); await fs.writeFile(target, incoming.files.get(file) || ''); }
        await vscode.window.showTextDocument(vscode.Uri.file(target));
        const result = await vscode.window.showInformationMessage('Edit and save the merged folder, then select Use merged. Other files can be edited from the folder on disk. Original copies are preserved.', 'Use merged', 'Back');
        if (result !== 'Use merged') continue;
        if (vscode.workspace.textDocuments.some(d => d.uri.fsPath.startsWith(merged + path.sep) && d.isDirty)) { void vscode.window.showWarningMessage('Save your merge edits first.'); continue; }
        const content = await readFiles(merged);
        incoming.files = content.files;
        incoming.item = { ...incoming.item, hash: digest(content.files, content.executable), files: [...content.files.keys()].sort(), executable: content.executable, modifiedAt: new Date().toISOString() };
        validateBundle(incoming); return 'incoming';
      }
      return 'cancel';
    }
  };
  async function connect(create = true, switchAccount = false): Promise<GitHub | undefined> {
    const session = await vscode.authentication.getSession('github', ['repo'], switchAccount ? { forceNewSession: true } : create ? { createIfNone: true } : { silent: true });
    if (!session) return;
    githubLabel = session.account.label; sidebar.refresh(); return new GitHub(githubRequest(session.accessToken));
  }
  async function repository(github: GitHub): Promise<string | undefined> {
    const repos = await github.repositories();
    const selection = await vscode.window.showQuickPick([{ label: '$(add) Create private repository', name: '' }, { label: '$(edit) Enter owner/repository', name: 'input' }, ...repos.map(r => ({ label: r.full_name, name: r.full_name }))], { title: 'Select a dedicated private AgentSync repository' });
    if (!selection) return;
    let name = selection.name;
    if (name === 'input') {
      name = await vscode.window.showInputBox({ title: 'Private repository', prompt: 'owner/repository' }) || '';
      if (!name) return;
      await github.read(name);
    } else if (!name) {
      const proposed = await vscode.window.showInputBox({ title: 'New private repository', value: 'my-ai-config', validateInput: v => /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(v) ? undefined : 'Enter a valid repository name.' });
      if (!proposed) return;
      if (await vscode.window.showWarningMessage(`Create private GitHub repository "${proposed}"? No local files will be uploaded yet.`, { modal: true }, 'Create private repository') !== 'Create private repository') return;
      name = (await github.create(proposed)).full_name;
    }
    await state.update('repository', name); await state.update('lastSync', undefined); sidebar.refresh(); return name;
  }
  async function remote(): Promise<{ github: GitHub; name: string } | undefined> {
    const github = await connect(); if (!github) return;
    const name = state.get<string>('repository') || await repository(github); return name ? { github, name } : undefined;
  }
  async function scanLocal(): Promise<number> {
    const p = paths();
    const result = await scan({ home: p.home, workspaces: (vscode.workspace.workspaceFolders || []).filter(w => w.uri.scheme === 'file').map(w => w.uri.fsPath), codexHome: p.codexHome, antigravityHome: p.antigravityHome, claudeHome: p.claudeHome, extra: [...config().get<string[]>('extraDirectories', []), ...accounts().flatMap(a => a.directories || [])].map(resolvePath) });
    discovered = result.items; sidebar.refresh();
    const known = accounts();
    for (const provider of ['codex', 'antigravity', 'claude'] as const) if (discovered.some(c => c.provider === provider) && !known.some(a => a.id === `local-${provider}`)) known.push({ id: `local-${provider}`, provider, label: `Local ${provider} files (account unknown)`, status: 'local', itemIds: [] });
    await state.update('accounts', known);
    for (const warning of result.warnings) output.appendLine(warning);
    if (result.warnings.length) void vscode.window.showWarningMessage(`Scan found ${discovered.length} items and ${result.warnings.length} skipped paths. See AgentSync output.`, 'Show output').then(v => { if (v) output.show(); });
    status = `Found ${discovered.length} local configurations`; sidebar.refresh();
    return discovered.length;
  }
  async function consolidateLibrary(): Promise<string[]> {
    const removedClones = await library.deduplicateSkills(resolve);
    const consolidated = await library.consolidateInstructions();
    const removedIds = [...removedClones, ...consolidated.flatMap(c => c.removedIds)];
    if (removedIds.length) {
      await state.update('removed', [...new Set([...state.get<string[]>('removed', []), ...removedIds])]);
      await state.update('origins', origins().filter(o => !removedIds.includes(o.itemId)));
      await state.update('installations', state.get<InstallRecord[]>('installations', []).filter(r => !removedIds.includes(r.itemId)));
      const replaceMap = new Map<string, string>();
      for (const { merged, removedIds: instRemoved } of consolidated) {
        for (const oldId of instRemoved) replaceMap.set(oldId, merged.id);
      }
      await state.update('accounts', accounts().map(a => ({
        ...a,
        itemIds: [...new Set(a.itemIds.map(id => replaceMap.get(id) ?? id).filter(id => !removedClones.includes(id)))]
      })));
    }
    return removedClones;
  }
  async function importCandidates(candidates: Candidate[], account?: Account, reviewedMemory?: Buffer): Promise<void> {
    await library.refresh();
    const remembered = origins();
    let count = 0;
    for (const candidate of candidates) {
      try {
        const bundle = await fromCandidate(candidate, account?.id, paths().home);
        if (candidate.kind === 'memories' && (!reviewedMemory || !reviewedMemory.equals([...bundle.files.values()][0]))) throw new Error('Memory text changed during review. Save it and import again.');
        const sourceHash = bundle.item.hash;
        let decision: Resolution | undefined;
        const imported = await library.import(bundle, async (existing, incoming) => { decision = await resolve(existing, incoming); return decision; });
        if (!imported) break;
        if (decision !== 'existing' && candidate.kind !== 'memories') {
          const origin = { itemId: imported.id, candidate, hash: sourceHash, account: account?.id };
          const index = remembered.findIndex(o => o.candidate.path === candidate.path && o.candidate.subkey === candidate.subkey && o.account === account?.id);
          if (index >= 0) remembered[index] = origin; else remembered.push(origin);
          await state.update('origins', remembered);
        }
        if (account) {
          if (account.status !== 'local') account.status = 'imported';
          account.lastImportedAt = new Date().toISOString();
          account.itemIds = [...new Set([...account.itemIds, imported.id])];
          await state.update('accounts', accounts().map(a => a.id === account.id ? account : a));
        }
        if (decision !== 'existing') count++;
      } catch (e) { lastError = `Import skipped ${candidate.name}: ${e instanceof Error ? e.message : String(e)}`; output.appendLine(`${candidate.path}: ${String(e)}`); void vscode.window.showErrorMessage(lastError); }
    }
    await consolidateLibrary();
    status = `Imported ${count} items`; sidebar.refresh();
  }
  async function selectImports(account?: Account): Promise<void> {
    await scanLocal();
    const candidates = account ? candidatesForAccount(discovered, account) : discovered;
    const picked = await vscode.window.showQuickPick(candidates.map(candidate => ({ label: candidate.name, description: `${candidate.provider} · ${candidate.kind} · ${candidate.scope}`, detail: candidate.path, candidate })), { canPickMany: true, title: account ? `Import for ${account.label}` : 'Select local configurations to copy into your collection' });
    if (picked?.length) await importCandidates(picked.map(p => p.candidate), account);
  }
  async function importFiles(account?: Account): Promise<void> {
    const method = await vscode.window.showQuickPick(['Skill or configuration folder', 'Portable text / rule / agent file'], { title: 'Manual import; no session data or account exports containing conversations' });
    if (!method) return;
    const selected = await vscode.window.showOpenDialog({ canSelectFiles: method.startsWith('Portable'), canSelectFolders: !method.startsWith('Portable'), canSelectMany: true, openLabel: 'Import selected configurations' });
    if (!selected) return;
    const candidates: Candidate[] = [];
    for (const uri of selected) {
      if (method.startsWith('Skill') || ['mcp_config.json', 'config.toml'].includes(path.basename(uri.fsPath).toLowerCase())) {
        const result = await scan({ home: path.join(storage, 'unused-scan-home'), workspaces: [], codexHome: path.join(storage, 'unused-codex'), antigravityHome: path.join(storage, 'unused-gemini'), extra: [uri.fsPath] });
        for (const warning of result.warnings) output.appendLine(warning);
        candidates.push(...result.items.map(c => ({ ...c, provider: account?.provider || c.provider })));
        if (!result.items.length) void vscode.window.showWarningMessage(`No supported configurations in ${uri.fsPath}. Select a folder containing SKILL.md or supported agent subdirectories.`);
      } else {
        const type = await vscode.window.showQuickPick([
          { label: 'Custom instructions / portable text (manual export)', itemKind: 'instructions', format: 'text', compatible: ['chatgpt'] },
          { label: 'AGENTS.md instructions', itemKind: 'instructions', format: 'agents-md', compatible: ['codex', 'antigravity'] },
          { label: 'GEMINI.md instructions', itemKind: 'instructions', format: 'gemini-md', compatible: ['antigravity'] },
          { label: 'Codex command rules (.rules)', itemKind: 'rules', format: 'codex-rule', compatible: ['codex'] },
          { label: 'Antigravity rule (.md with trigger frontmatter)', itemKind: 'rules', format: 'antigravity-rule', compatible: ['antigravity'] },
          { label: 'Antigravity workflow (.md, legacy)', itemKind: 'workflows', format: 'workflow', compatible: ['antigravity'] },
          { label: 'Codex custom agent (.toml)', itemKind: 'agents', format: 'codex-agent', compatible: ['codex'] },
          { label: 'Antigravity custom agent (.md)', itemKind: 'agents', format: 'antigravity-agent', compatible: ['antigravity'] },
          { label: 'Other portable text (export only)', itemKind: 'other', format: 'text', compatible: [] }
        ], { title: `Format of ${path.basename(uri.fsPath)}` });
        if (!type) continue;
        if (!/\.(md|txt|rules|toml|yaml|yml)$/i.test(uri.fsPath)) throw new Error('Select a portable text configuration, not an archive, account export, or database.');
        const scope = await vscode.window.showQuickPick(['global', 'project'], { title: 'Installation scope (project instructions should stay project-specific)' });
        if (!scope) continue;
        candidates.push({ name: path.basename(uri.fsPath, path.extname(uri.fsPath)), kind: type.itemKind as Candidate['kind'], format: type.format as Candidate['format'], provider: account?.provider || 'manual', path: uri.fsPath, compatible: type.compatible as Provider[], scope: scope as Candidate['scope'] });
      }
    }
    await importCandidates(candidates, account);
  }
  async function refreshOrigins(): Promise<void> {
    const remembered = origins();
    for (const origin of remembered) {
      if (!library.manifest.items.some(i => i.id === origin.itemId)) continue;
      if (!await exists(origin.candidate.path)) { output.appendLine(`Source missing; canonical copy retained: ${origin.candidate.path}`); continue; }
      const bundle = await fromCandidate(origin.candidate, origin.account, paths().home);
      if (bundle.item.hash === origin.hash) continue;
      const sourceHash = bundle.item.hash;
      bundle.item.id = origin.itemId;
      const current = library.manifest.items.find(i => i.id === origin.itemId)!;
      if (current.name !== origin.candidate.name && bundle.item.format === 'skill') { bundle.item.name = current.name; renameSkill(bundle, current.id); }
      let decision: Resolution | undefined;
      const imported = await library.import(bundle, async (existing, incoming) => { decision = await resolve(existing, incoming); return decision; });
      if (!imported) throw new Error('Source update cancelled; no upload performed.');
      if (decision !== 'existing') { origin.hash = sourceHash; origin.itemId = imported.id; await state.update('origins', remembered); }
    }
    const records = state.get<InstallRecord[]>('installations', []);
    for (const record of records.filter((r, i) => records.findIndex(other => other.target === r.target) === i)) {
      const item = library.manifest.items.find(i => i.id === record.itemId);
      if (!item || !item.enabled) continue;
      const installed = await readInstallation(item, record);
      if (!installed) { output.appendLine(`Managed installation missing; canonical copy retained: ${record.target}`); continue; }
      if (installed.changed && installed.bundle.item.hash !== item.hash) {
        if (item.format === 'shared-instructions' && item.hash === record.hash) {
          await library.import({ ...installed.bundle, item: { ...installed.bundle.item, id: item.id, name: item.name, format: 'shared-instructions', provider: item.provider, compatible: item.compatible } }, async () => 'incoming', true);
        } else if (!await library.import(installed.bundle, resolve)) {
          throw new Error('Installed configuration import cancelled; no upload performed.');
        }
      }
    }
    // Compare & merge any local non-excluded rule/instruction files on disk into the shared library copy.
    const p = paths();
    const localScan = await scan({ home: p.home, workspaces: (vscode.workspace.workspaceFolders || []).filter(w => w.uri.scheme === 'file').map(w => w.uri.fsPath), codexHome: p.codexHome, antigravityHome: p.antigravityHome, claudeHome: p.claudeHome });
    for (const c of localScan.items) {
      if (!mergeableInstruction({ id: c.name, name: c.name, kind: c.kind, format: c.format, provider: c.provider, accounts: [], importedAt: '', modifiedAt: '', hash: '', compatible: c.compatible, enabled: true, scope: c.scope, files: [path.basename(c.path)], executable: [] })) continue;
      const bundle = await fromCandidate(c, undefined, p.home);
      const text = [...bundle.files.values()][0].toString('utf8');
      if (isExcludedRule(c.path, text)) continue;
      const hasSameScope = library.manifest.items.some(i => mergeableInstruction(i) && (i.scope === 'project') === (bundle.item.scope === 'project'));
      if (hasSameScope && !library.manifest.items.some(i => i.hash === bundle.item.hash)) {
        await library.import(bundle, async () => 'incoming', true);
      }
    }
  }
  async function importMemories(account?: Account): Promise<void> {
    const selected = await vscode.window.showOpenDialog({ canSelectFiles: true, canSelectFolders: false, canSelectMany: false, filters: { 'Reviewed memory text': ['md', 'txt'] }, title: 'Select memory text you want to review and import', openLabel: 'Review memory text' });
    const file = selected?.[0]; if (!file) return;
    if (!/\.(md|txt)$/i.test(file.fsPath)) throw new Error('Only reviewed Markdown or plain-text memory files are supported.');
    const content = await readFiles(file.fsPath);
    const reviewed = [...content.files.values()][0];
    await vscode.window.showTextDocument(file);
    if (await vscode.window.showInformationMessage('Review the open memory text for private information. Import a portable copy? It will be included in future approved GitHub uploads; no provider memory store will be changed.', 'Import reviewed text', 'Cancel') !== 'Import reviewed text') return;
    if (vscode.workspace.textDocuments.some(d => d.uri.toString() === file.toString() && d.isDirty)) throw new Error('Save your memory edits before importing.');
    await importCandidates([{ name: path.basename(file.fsPath, path.extname(file.fsPath)), path: file.fsPath, provider: account?.provider || 'manual', kind: 'memories', format: 'memory-text', compatible: [], scope: 'manual' }], account, reviewed);
  }
  async function install(targets: Provider[], onlyManaged = false): Promise<void> {
    const bundles = await library.refresh();
    const records = state.get<InstallRecord[]>('installations', []);
    const p = paths();
    const installBackupRoot = path.join(storage, 'backups', 'installations');
    const projectItems = bundles.some(b => b.item.scope === 'project' && b.item.enabled);
    if (projectItems && !onlyManaged) {
      const folder = await vscode.window.showWorkspaceFolderPick({ placeHolder: 'Install project configurations into which workspace? Cancel skips project items.' });
      p.workspace = folder?.uri.scheme === 'file' ? folder.uri.fsPath : undefined;
    }
    const plans: { bundle: Bundle; target: string; provider: Provider; workspace?: string }[] = [];
    let skipped = 0;
    for (const provider of targets) for (const bundle of bundles) {
      if (onlyManaged) {
        const destinations = records.filter(r => r.provider === provider && (bundle.item.scope === 'project' ? !!r.workspace : !r.workspace));
        const workspaces = new Set(destinations.map(r => r.workspace));
        if (bundle.item.scope !== 'project' && !workspaces.size && isMergedTargetItem(bundle.item) && records.some(r => r.provider === provider && !r.workspace)) {
          workspaces.add(undefined);
        }
        for (const workspace of workspaces) {
          const target = targetPath(bundle, provider, { ...p, workspace });
          if (target) plans.push({ bundle, target, provider, workspace });
        }
      } else {
        const target = targetPath(bundle, provider, p);
        if (target) plans.push({ bundle, target, provider, workspace: bundle.item.scope === 'project' ? p.workspace : undefined }); else if (bundle.item.enabled) { skipped++; output.appendLine(`${provider}: skipped ${bundle.item.name} (${bundle.item.format}, ${bundle.item.scope}); use portable export/manual installation.`); }
      }
    }

    const mergedGroups = new Map<string, { bundles: Bundle[]; target: string; provider: Provider; workspace?: string }>();
    const regularPlans: typeof plans = [];
    for (const plan of plans) {
      if (isMergedTargetItem(plan.bundle.item)) {
        const key = `${plan.provider}:${plan.target.toLowerCase()}`;
        const group = mergedGroups.get(key) || { bundles: [], target: plan.target, provider: plan.provider, workspace: plan.workspace };
        if (!group.bundles.some(b => b.item.id === plan.bundle.item.id)) group.bundles.push(plan.bundle);
        mergedGroups.set(key, group);
      } else {
        regularPlans.push(plan);
      }
    }

    const selected: typeof plans = [];
    for (const target of new Set(regularPlans.map(p => p.target.toLowerCase()))) {
      const matches = regularPlans.filter(p => p.target.toLowerCase() === target);
      const unique = matches.filter((p, i) => matches.findIndex(q => q.bundle.item.id === p.bundle.item.id) === i);
      if (unique.length === 1) selected.push(unique[0]);
      else {
        const pick = await vscode.window.showQuickPick(unique.map(plan => ({ label: plan.bundle.item.name, detail: `${plan.bundle.item.provider}: ${plan.target}`, plan })), { title: 'Several items share one install destination. Choose one; the others remain in the library.' });
        if (pick) selected.push(pick.plan);
      }
    }
    const totalToInstall = selected.length + [...mergedGroups.values()].reduce((sum, g) => sum + g.bundles.length, 0);
    if (!onlyManaged && totalToInstall && await vscode.window.showWarningMessage(`Install ${totalToInstall} configurations into local agent directories? Review skills and command rules before enabling them in an agent. Existing differing unmanaged files require separate approval.`, { modal: true }, 'Install') !== 'Install') return;

    let installed = 0;
    const approveOverwrite = async (target: string, reason: string): Promise<boolean> =>
      await vscode.window.showWarningMessage(`${reason}\n${target}\nBack up and replace this configuration?`, { modal: true }, 'Back up and replace') === 'Back up and replace';

    for (const group of mergedGroups.values()) {
      const nextRecords = await installMergedConfig({
        bundles: group.bundles,
        provider: group.provider,
        target: group.target,
        home: p.home,
        backupRoot: installBackupRoot,
        records,
        approve: approveOverwrite
      });
      if (nextRecords) {
        const filtered = records.filter(r => !(r.target.toLowerCase() === group.target.toLowerCase() && r.provider === group.provider));
        records.length = 0;
        records.push(...filtered, ...nextRecords.map(r => ({ ...r, workspace: group.workspace })));
        await state.update('installations', records);
        installed += nextRecords.length;
      }
    }

    const pluginSkillCache = new Map<string, Set<string>>();
    for (const plan of selected) {
      const project = plan.bundle.item.scope === 'project';
      if (plan.provider === 'antigravity' && plan.bundle.item.kind === 'skills') {
        const cacheKey = `${project ? plan.workspace || '' : 'global'}`;
        let pluginSkills = pluginSkillCache.get(cacheKey);
        if (!pluginSkills) {
          pluginSkills = await activeAntigravityPluginSkills({ ...p, workspace: plan.workspace }, project);
          pluginSkillCache.set(cacheKey, pluginSkills);
        }
        if (pluginSkills.has(plan.bundle.item.id)) {
          await removePath(plan.target, installBackupRoot);
          output.appendLine(`antigravity: skipped ${plan.bundle.item.name} (already provided by active plugin)`);
          continue;
        }
      }

      const record = records.find(r => r.target === plan.target);
      const result = await installBundle({ ...plan, backupRoot: installBackupRoot, record, approve: approveOverwrite });
      if (result) {
        if (plan.bundle.item.kind === 'skills') {
          await cleanupSkillDuplicates(plan.bundle.item.id, plan.provider, project, { ...p, workspace: plan.workspace }, plan.target, installBackupRoot);
        } else if (plan.bundle.item.format === 'shared-instructions') {
          await cleanupInstructionDuplicates(plan.bundle, plan.provider, { ...p, workspace: plan.workspace }, plan.target, installBackupRoot);
        }
        const remembered = origins();
        const targetLower = path.resolve(plan.target).toLowerCase();
        let originUpdated = false;
        for (const o of remembered) {
          if (!o.candidate.subkey && path.resolve(o.candidate.path).toLowerCase() === targetLower) {
            o.hash = plan.bundle.item.hash;
            o.itemId = plan.bundle.item.id;
            originUpdated = true;
          }
        }
        if (originUpdated) await state.update('origins', remembered);

        for (const destination of plans.filter(pl => pl.target === plan.target && pl.bundle.item.id === plan.bundle.item.id)) {
          const saved = { ...result, provider: destination.provider, workspace: destination.workspace };
          const index = records.findIndex(r => r.target === result.target && r.provider === destination.provider);
          if (index >= 0) records[index] = saved; else records.push(saved);
        }
        await state.update('installations', records); installed++;
      }
    }
    const archivedClones = state.get<string[]>('removed', []).filter(id => /^.+-[0-9a-f]{8}$/.test(id));
    if (archivedClones.length) await cleanupRemovedClones(archivedClones, p, installBackupRoot);
    status = `Installed ${installed}; skipped ${skipped}`; output.appendLine(status); sidebar.refresh();
    void vscode.window.showInformationMessage(`${status}. Disabled/export-only items and provider formats are preserved in the library. Restart agents if changes do not appear.`);
  }
  async function push(syncAll: boolean): Promise<void> {
    await library.refresh();
    if (syncAll) await refreshOrigins();
    await consolidateLibrary();
    const selected = await remote(); if (!selected) return;
    const result = await synchronize({ library, github: selected.github, repository: selected.name, resolve, removed: state.get<string[]>('removed', []), approve: async bundles => {
      const count = bundles.reduce((sum, b) => sum + b.files.size, 0);
      const memories = bundles.filter(b => b.item.kind === 'memories').length;
      output.appendLine(`Upload review for ${selected.name}:\n${bundles.map(b => `${b.item.kind}/${b.item.id}: ${b.files.size} files`).join('\n')}`);
      output.show(true);
      return await vscode.window.showWarningMessage(`Upload ${bundles.length} items (${count} files${memories ? `, including ${memories} reviewed memory items` : ''}) to private repository ${selected.name}? Source paths and account labels stay local. Known credential files and patterns are blocked, but review the canonical content for secrets before approving.`, { modal: true }, 'Upload collection') === 'Upload collection';
    } });
    if (result.uploaded) {
      await state.update('lastSync', new Date().toISOString()); await state.update('removed', []);
      status = `Synced ${result.sha.slice(0, 7)}`;
      if (syncAll && config().get<boolean>('installAfterSync', true)) await install(['codex', 'antigravity', 'claude'], true);
    } else status = 'Upload cancelled; local changes kept';
    sidebar.refresh();
  }
  async function pull(): Promise<boolean> {
    const selected = await remote(); if (!selected) return false;
    await library.refresh(); const snapshot = await selected.github.read(selected.name);
    await mergeRemote(library, snapshot, resolve, state.get<string[]>('removed', []));
    await consolidateLibrary();
    await state.update('lastSync', new Date().toISOString()); status = `Pulled ${snapshot.sha.slice(0, 7)}`; sidebar.refresh(); return true;
  }
  async function openProvider(account: Account): Promise<void> {
    const details = providerDetails[account.provider];
    const commands = await vscode.commands.getCommands(true);
    if (details.extensionId && vscode.extensions.getExtension(details.extensionId) && details.signInCommand && commands.includes(details.signInCommand)) await vscode.commands.executeCommand(details.signInCommand);
    else if (!await vscode.env.openExternal(vscode.Uri.parse(details.url))) throw new Error('The provider page could not be opened. Use the provider’s own app to sign in.');
    await state.update('accounts', accounts().map(a => a.id === account.id ? { ...a, loginOpenedAt: new Date().toISOString() } : a));
    status = `Opened ${details.name}; login status is managed by the provider`;
    void vscode.window.showInformationMessage(`Sign in or switch accounts in ${details.name}, then return to AgentSync and use Scan & import for "${account.label}". Opening sign-in does not authenticate AgentSync or transfer cloud data.`);
  }
  async function configureGoogle(): Promise<boolean> {
    const choice = await vscode.window.showInformationMessage('Google sign-in needs your own AgentSync OAuth client. In Google Cloud Console, configure an OAuth consent screen and create an OAuth client of type Desktop app. Download its JSON. Do not use Antigravity’s client or a service-account key.', 'Import Desktop client JSON', 'Open Google setup guide', 'Cancel');
    if (choice === 'Open Google setup guide') { await vscode.env.openExternal(vscode.Uri.parse('https://developers.google.com/identity/protocols/oauth2/native-app')); return false; }
    if (choice !== 'Import Desktop client JSON') return false;
    const selected = await vscode.window.showOpenDialog({ canSelectFiles: true, canSelectFolders: false, canSelectMany: false, filters: { 'Google OAuth Desktop client': ['json'] }, openLabel: 'Configure Google OAuth' });
    const file = selected?.[0]; if (!file) return false;
    await noLinks(file.fsPath);
    if ((await fs.stat(file.fsPath)).size > 64 * 1024) throw new Error('The OAuth client JSON is too large.');
    let parsed: unknown;
    try { parsed = JSON.parse(await fs.readFile(file.fsPath, 'utf8')); } catch { throw new Error('Could not read valid Google Desktop client JSON. Download it again from Google Cloud Console.'); }
    const client = googleClient(parsed);
    await context.secrets.store('googleOAuthClient', JSON.stringify(client));
    status = 'Google Desktop OAuth client configured securely'; return true;
  }
  async function authenticate(provider: Provider, account?: Account): Promise<void> {
    if (!['chatgpt', 'codex', 'antigravity'].includes(provider)) throw new Error('This source has no identity integration.');
    let google: { clientId: string; clientSecret?: string } | undefined;
    if (provider === 'antigravity') {
      if (!await context.secrets.get('googleOAuthClient') && !await configureGoogle()) return;
      google = JSON.parse((await context.secrets.get('googleOAuthClient'))!);
    }
    let hostId = state.get<string>('oauthHostId');
    if (!hostId) { hostId = `urn:uuid:${randomUUID()}`; await state.update('oauthHostId', hostId); }
    const identity = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `AgentSync: continue with ${provider === 'antigravity' ? 'Google' : 'ChatGPT'} in your browser`, cancellable: true }, async (_progress, cancellation) => {
      const controller = new AbortController();
      const subscription = cancellation.onCancellationRequested(() => controller.abort());
      if (cancellation.isCancellationRequested) controller.abort();
      try { return await oauthSignIn({ provider: provider === 'antigravity' ? 'google' : 'openai', clientId: google?.clientId || account?.identity?.clientId, clientSecret: google?.clientSecret, hostId, previous: account?.identity, signal: controller.signal, openBrowser: async url => vscode.env.openExternal(vscode.Uri.parse(url)) }); }
      finally { subscription.dispose(); }
    });
    await state.update('accounts', verifiedAccount(accounts(), provider, identity, account?.id));
    status = `Verified ${identity.email || identity.name || providerDetails[provider].name}; configuration imports are separate`;
  }
  async function unlinkIdentity(account: Account): Promise<void> {
    if (await vscode.window.showInformationMessage(`Forget AgentSync's identity link for "${account.label}"? This keeps imported files and does not sign out the browser or other extensions.`, 'Forget identity', 'Cancel') !== 'Forget identity') return;
    await state.update('accounts', accounts().map(a => a.id === account.id ? { ...a, identity: undefined } : a)); status = 'Identity link removed; import source retained';
  }
  async function mergeInstructionItems(): Promise<void> {
    const items = library.manifest.items.filter(item => mergeableInstruction(item));
    if (items.length < 2) { void vscode.window.showInformationMessage('Import at least two AGENTS.md / GEMINI.md instruction files first. Original files stay untouched.'); return; }
    const selection = await vscode.window.showQuickPick(items.map(item => ({ label: `${item.files[0]}: ${item.name}`, description: `${item.scope} / ${item.provider}`, item })), { canPickMany: true, title: 'Merge AGENTS.md and GEMINI.md into one shared instruction file', placeHolder: 'Choose at least two items with the same scope. Old separate items will be replaced.' });
    if (!selection?.length) return;
    const bundles: Bundle[] = [];
    for (const { item } of selection) bundles.push(await library.bundle(item, true));
    const merged = mergeInstructions(bundles);
    const preview = path.join(storage, 'conflicts', randomUUID(), 'AGENTS.md');
    await writeFiles(path.dirname(preview), merged.files);
    await vscode.window.showTextDocument(vscode.Uri.file(preview));
    if (await vscode.window.showInformationMessage('Review the merged instructions. Replace the old separate AGENTS.md / GEMINI.md library items with this single shared copy?', 'Merge & replace originals', 'Cancel') !== 'Merge & replace originals') return;
    const previewDoc = vscode.workspace.textDocuments.find(d => d.uri.fsPath === preview);
    if (previewDoc?.isDirty) await previewDoc.save();
    const previewContent = await readFiles(preview);
    const finalBytes = previewContent.files.get('AGENTS.md')!;
    if (!finalBytes.equals(merged.files.get('AGENTS.md')!)) {
      merged.files = new Map([['AGENTS.md', finalBytes]]);
      merged.item = { ...merged.item, hash: digest(merged.files), modifiedAt: new Date().toISOString() };
    }
    const item = await library.import(merged, async () => 'incoming', true);
    if (item) {
      const removedIds: string[] = [];
      for (const { item: old } of selection) {
        if (old.id !== item.id && library.manifest.items.some(i => i.id === old.id)) {
          await library.remove(old);
          removedIds.push(old.id);
        }
      }
      if (removedIds.length) {
        await state.update('removed', [...new Set([...state.get<string[]>('removed', []), ...removedIds])]);
        await state.update('origins', origins().filter(o => !removedIds.includes(o.itemId)));
        await state.update('accounts', accounts().map(a => ({ ...a, itemIds: [...new Set(a.itemIds.map(id => removedIds.includes(id) ? item.id : id))] })));
      }
      await consolidateLibrary();
      status = 'Merged AGENTS.md and GEMINI.md into one shared instruction item';
      await openItem(item);
    }
  }
  async function chooseAccount(argument?: unknown): Promise<Account | undefined> {
    const id = typeof argument === 'string' ? argument : (argument as Account | undefined)?.id;
    if (id) { const account = accounts().find(a => a.id === id); if (!account) throw new Error('This account source no longer exists.'); return account; }
    return (await vscode.window.showQuickPick(accounts().map(account => ({ label: account.label, description: providerDetails[account.provider].name, account })), { title: 'Choose an account source' }))?.account;
  }
  async function chooseItem(argument?: unknown): Promise<Item | undefined> {
    const id = typeof argument === 'string' ? argument : (argument as Item | undefined)?.id;
    if (id) { const item = library.manifest.items.find(i => i.id === id); if (!item) throw new Error('This collection item no longer exists.'); return item; }
    return (await vscode.window.showQuickPick(library.manifest.items.map(item => ({ label: item.name, description: item.kind, item })), { title: 'Manage a collection item' }))?.item;
  }
  async function renameAccount(account: Account): Promise<void> {
    const label = await vscode.window.showInputBox({ title: 'Rename account source', value: account.label, validateInput: value => { try { accountInput({ provider: account.provider, label: value }); return undefined; } catch (e) { return (e as Error).message; } } });
    if (label) { const input = accountInput({ provider: account.provider, label }); await state.update('accounts', accounts().map(a => a.id === account.id ? { ...a, label: input.label } : a)); status = 'Account nickname updated'; }
  }
  async function removeAccount(account: Account): Promise<void> {
    if (await vscode.window.showWarningMessage(`Remove the source "${account.label}"? Imported items will stay in the collection. Provider sessions and original files are unchanged.`, { modal: true }, 'Remove source') !== 'Remove source') return;
    await state.update('accounts', accounts().filter(a => a.id !== account.id));
    for (const item of library.manifest.items) item.accounts = item.accounts.filter(id => id !== account.id);
    await library.save(); await state.update('origins', origins().map(o => o.account === account.id ? { ...o, account: undefined } : o)); status = 'Account source removed; imported files retained';
  }
  async function accountFolders(account: Account): Promise<void> {
    const action = await vscode.window.showQuickPick(['Choose source folders', 'Use shared local discovery'], { title: `Source folders for ${account.label}`, placeHolder: account.directories?.join(', ') || 'Uses shared local configuration directories' });
    if (!action) return;
    let directories: string[] = [];
    if (action === 'Choose source folders') {
      const picked = await vscode.window.showOpenDialog({ canSelectFiles: false, canSelectFolders: true, canSelectMany: true, openLabel: 'Use these account source folders' });
      if (!picked) return;
      directories = picked.map(uri => uri.fsPath);
    }
    await state.update('accounts', accounts().map(a => a.id === account.id ? { ...a, directories } : a)); await scanLocal(); status = 'Account source folders updated';
  }
  async function manageAccount(account: Account): Promise<void> {
    const canVerify = ['chatgpt', 'codex', 'antigravity'].includes(account.provider);
    const action = await vscode.window.showQuickPick([...(canVerify ? ['Verify account identity', 'Open provider app'] : account.provider === 'claude' ? ['Open provider app'] : []), ...(account.identity ? ['Forget verified identity'] : []), 'Import discovered local files', 'Import file / folder', 'Import reviewed memory text', 'Source folders', 'Rename account source', 'Provider access limitations', 'Remove account source'], { title: `${providerDetails[account.provider].name}: ${account.label}` });
    if (action === 'Import discovered local files') await selectImports(account);
    if (action === 'Import file / folder') await importFiles(account);
    if (action === 'Provider access limitations') void vscode.window.showInformationMessage(accountLimitation);
    if (action === 'Verify account identity') await authenticate(account.provider, account);
    if (action === 'Open provider app') await openProvider(account);
    if (action === 'Forget verified identity') await unlinkIdentity(account);
    if (action === 'Import reviewed memory text') await importMemories(account);
    if (action === 'Source folders') await accountFolders(account);
    if (action === 'Rename account source') await renameAccount(account);
    if (action === 'Remove account source') await removeAccount(account);
  }
  async function manageItem(item: Item): Promise<void> {
    const action = await vscode.window.showQuickPick(['Open files', item.enabled ? 'Disable' : 'Enable', 'Remove from collection'], { title: `${item.name} · ${item.format} · ${item.scope}` });
    if (action === 'Open files') {
      await openItem(item);
    }
    if (action === 'Enable' || action === 'Disable') await toggleItem(item);
    if (action === 'Remove from collection' && await vscode.window.showWarningMessage(`Archive ${item.name} locally and remove it from the next approved GitHub upload? Original source files and existing installations are retained.`, { modal: true }, 'Archive item') === 'Archive item') {
      await library.remove(item); await state.update('removed', [...new Set([...state.get<string[]>('removed', []), item.id])]);
      await state.update('origins', origins().filter(o => o.itemId !== item.id));
    }
  }
  async function openItem(item: Item): Promise<void> {
    const file = item.files.length === 1 ? item.files[0] : await vscode.window.showQuickPick(item.files, { title: 'Open canonical file; changes will be included in the next approved sync' });
    if (file) await vscode.window.showTextDocument(vscode.Uri.file(path.join(library.folder(item), file)));
  }
  async function toggleItem(item: Item): Promise<void> {
    item.enabled = !item.enabled; await library.save(); status = `${item.name}: ${item.enabled ? 'enabled' : 'disabled'}`;
    void vscode.window.showInformationMessage('Installations already on disk are retained. Disable prevents future deployment; remove old installations manually if needed.');
  }
  async function dispatch(message: DashboardMessage): Promise<boolean> {
    if (busy) throw new Error('AgentSync is finishing another operation.');
    const accountActions: Partial<Record<DashboardMessage['action'], string>> = { signIn: 'signIn', openProvider: 'openProvider', unlinkIdentity: 'unlinkIdentity', syncAccount: 'syncAccount', accountFolders: 'account', renameAccount: 'renameAccount', removeAccount: 'removeAccount' };
    const command = accountActions[message.action];
    if (command) {
      if (!message.accountId || !accounts().some(a => a.id === message.accountId)) throw new Error('Choose an existing account source.');
      await vscode.commands.executeCommand(`agentsync.${command}`, message.accountId);
    } else if (message.action === 'addAccount') await vscode.commands.executeCommand('agentsync.addAccount', { provider: message.provider, label: message.label });
    else if (message.action === 'authenticate') await vscode.commands.executeCommand('agentsync.authenticate', message.provider);
    else if (message.action === 'importSelection') await vscode.commands.executeCommand('agentsync.importSelection', message);
    else if (message.action === 'autoSync') await vscode.commands.executeCommand('agentsync.autoSync', message.enabled);
    else if (['manageItem', 'toggleItem', 'removeItem'].includes(message.action)) {
      if (!message.itemId || !library.manifest.items.some(i => i.id === message.itemId)) throw new Error('Choose an existing collection item.');
      await vscode.commands.executeCommand(`agentsync.${message.action === 'manageItem' ? 'openItem' : message.action === 'removeItem' ? 'item' : 'toggleItem'}`, message.itemId);
    } else if (message.action === 'importFiles' || message.action === 'importMemories') await vscode.commands.executeCommand(`agentsync.${message.action}`, message.accountId);
    else await vscode.commands.executeCommand(`agentsync.${message.action}`);
    return !lastError;
  }
  function watch(): void {
    for (const watcher of watchers) watcher.dispose(); watchers = [];
    if (timer) clearTimeout(timer);
    if (!config().get<boolean>('autoSync', false)) return;
    const changed = (): void => {
      if (busy || Date.now() < suppressUntil) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        void vscode.window.showInformationMessage('AgentSync found configuration changes. Compare sources, pull GitHub changes, and review an upload?', 'Sync All').then(answer => { if (answer) void vscode.commands.executeCommand('agentsync.sync'); });
      }, config().get<number>('autoSyncDelay', 10) * 1000);
    };
    const managed = state.get<InstallRecord[]>('installations', []).filter(r => library.manifest.items.some(i => i.id === r.itemId));
    const patterns = [new vscode.RelativePattern(library.root, '**/*'), ...origins().map(o => new vscode.RelativePattern(path.dirname(o.candidate.path), o.candidate.kind === 'skills' ? `${path.basename(o.candidate.path)}/**/*` : path.basename(o.candidate.path))), ...managed.map(r => new vscode.RelativePattern(path.dirname(r.target), library.manifest.items.find(i => i.id === r.itemId)?.kind === 'skills' ? `${path.basename(r.target)}/**/*` : path.basename(r.target)))];
    for (const pattern of patterns) {
      const watcher = vscode.workspace.createFileSystemWatcher(pattern); watcher.onDidCreate(changed); watcher.onDidChange(changed); watcher.onDidDelete(changed); watchers.push(watcher);
    }
  }
  const commands: Record<string, (argument?: unknown) => Promise<unknown>> = {
    openDashboard: async () => { await dashboard.open(); return true; },
    scan: scanLocal,
    import: () => selectImports(),
    importFiles: async argument => importFiles(argument ? await chooseAccount(argument) : undefined),
    importMemories: async argument => {
      let account = argument ? await chooseAccount(argument) : undefined;
      if (!argument && accounts().length) {
        const chosen = await vscode.window.showQuickPick([{ label: 'No account label (manual source)', account: undefined as Account | undefined }, ...accounts().map(a => ({ label: `${providerDetails[a.provider].name}: ${a.label}`, account: a }))], { title: 'Which account is this reviewed memory text from?' });
        if (!chosen) return; account = chosen.account;
      }
      await importMemories(account);
    },
    importSelection: async argument => {
      const message = parseDashboardMessage({ ...(argument as object), action: 'importSelection' });
      const ids = [...new Set(message.ids || [])];
      const candidates = discovered.filter(c => ids.includes(candidateId(c)));
      if (!ids.length || candidates.length !== ids.length) throw new Error('The discovery results changed. Scan and select the files again.');
      await importCandidates(candidates, message.accountId ? await chooseAccount(message.accountId) : undefined);
    },
    connect: () => connect(),
    switchGithub: () => connect(true, true),
    repository: async () => { const github = await connect(); if (github) await repository(github); },
    push: () => push(false), sync: () => push(true), pull,
    restore: async () => { if (await pull()) await install(['codex', 'antigravity', 'claude']); },
    install: () => install(['codex', 'antigravity', 'claude']), installCodex: () => install(['codex']), installAntigravity: () => install(['antigravity']), installClaude: () => install(['claude']),
    addAccount: async argument => { const account = await addAccount(state, argument); if (account) { status = `Added ${providerDetails[account.provider].name} source: ${account.label}`; if (!argument) await manageAccount(account); } },
    account: async argument => {
      const selected = await chooseAccount(argument);
      if (selected) await manageAccount(selected);
    },
    signIn: async argument => { const account = await chooseAccount(argument); if (account) await authenticate(account.provider, account); },
    authenticate: async argument => {
      if (typeof argument !== 'string' || !['chatgpt', 'codex', 'antigravity'].includes(argument)) throw new Error('Choose ChatGPT, Codex, or Antigravity.');
      await authenticate(argument as Provider);
    },
    configureGoogle,
    openProvider: async argument => { const account = await chooseAccount(argument); if (account) await openProvider(account); },
    unlinkIdentity: async argument => { const account = await chooseAccount(argument); if (account) await unlinkIdentity(account); },
    mergeInstructions: mergeInstructionItems,
    syncAccount: async argument => { const account = await chooseAccount(argument); if (account) await selectImports(account); },
    renameAccount: async argument => { const account = await chooseAccount(argument); if (account) await renameAccount(account); },
    removeAccount: async argument => { const account = await chooseAccount(argument); if (account) await removeAccount(account); },
    accountFolders: async argument => { const account = await chooseAccount(argument); if (account) await accountFolders(account); },
    openItem: async argument => { const item = await chooseItem(argument); if (item) await openItem(item); },
    toggleItem: async argument => { const item = await chooseItem(argument); if (item) await toggleItem(item); },
    item: async argument => {
      const selected = await chooseItem(argument);
      if (selected) await manageItem(selected);
    },
    autoSync: async argument => {
      if (typeof argument !== 'boolean') throw new Error('Choose whether automatic sync is enabled.');
      await config().update('autoSync', argument, vscode.ConfigurationTarget.Global); status = argument ? 'Watching for changes; uploads still require approval' : 'Automatic change watching disabled';
    },
    settings: async () => { await vscode.commands.executeCommand('workbench.action.openSettings', '@ext:agentsync-local.agentsync'); },
    openLibrary: async () => { await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(path.join(library.root, 'manifest.json'))); },
    addDirectory: async () => {
      const selected = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, canSelectMany: true, openLabel: 'Add scan directories' });
      if (selected) { await config().update('extraDirectories', [...new Set([...config().get<string[]>('extraDirectories', []), ...selected.map(s => s.fsPath)])], vscode.ConfigurationTarget.Global); await scanLocal(); }
    },
    export: async () => {
      const selected = await vscode.window.showOpenDialog({ canSelectFiles: false, canSelectFolders: true, openLabel: 'Export into a new subfolder here' }); if (!selected?.[0]) return;
      const destination = path.join(selected[0].fsPath, `agentsync-export-${Date.now()}`); await noLinks(destination);
      const bundles = await library.refresh();
      for (const bundle of bundles) await writeFiles(path.join(destination, bundle.item.kind, bundle.item.id), bundle.files, bundle.item.executable);
      await atomicJson(path.join(destination, 'manifest.json'), portable(library.manifest));
      await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(destination));
      status = 'Portable collection exported';
      void vscode.window.showInformationMessage('Portable skill directories and reviewed text exported. For ChatGPT, use its official import flow or apply custom instructions manually. Reviewed memory text is an archive; no cloud memory store or account settings were changed.');
    }
  };
  for (const [name, command] of Object.entries(commands)) context.subscriptions.push(vscode.commands.registerCommand(`agentsync.${name}`, async argument => {
    if (busy) { void vscode.window.showInformationMessage('AgentSync is finishing another operation.'); return; }
    busy = true; lastError = undefined; dashboard.refresh();
    try { return await command(argument); }
    catch (e) { status = 'Action failed'; lastError = e instanceof Error ? e.message : String(e); output.appendLine(String(e)); void vscode.window.showErrorMessage(`AgentSync: ${lastError}`, 'Show output').then(v => { if (v) output.show(); }); }
    finally {
      suppressUntil = Date.now() + 1000;
      if (!['openDashboard', 'settings', 'openLibrary', 'openItem', 'item', 'account'].includes(name)) {
        const title = name.replace(/([A-Z])/g, ' $1');
        try { await state.update('activity', [{ at: new Date().toISOString(), action: title[0].toUpperCase() + title.slice(1), detail: lastError || status, failed: !!lastError }, ...state.get<Activity[]>('activity', [])].slice(0, 40)); }
        catch (e) { output.appendLine(`Could not save activity history: ${String(e)}`); }
      }
      busy = false; sidebar.refresh(); watch();
    }
  }));
  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(e => { if (e.affectsConfiguration('agentsync')) { watch(); sidebar.refresh(); } }), vscode.authentication.onDidChangeSessions(e => { if (e.provider.id === 'github') { githubLabel = undefined; sidebar.refresh(); } }), vscode.extensions.onDidChange(() => sidebar.refresh()), vscode.workspace.onDidChangeWorkspaceFolders(() => { if (!busy) void vscode.commands.executeCommand('agentsync.scan'); }), { dispose: () => { for (const watcher of watchers) watcher.dispose(); if (timer) clearTimeout(timer); } });
  await scanLocal(); watch();
  try { await connect(false); } catch (e) { output.appendLine(`GitHub unavailable; local features remain available: ${String(e)}`); }
}
