import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { randomUUID } from 'node:crypto';
import { Bundle, Item, Provider } from './model';
import { digest, exists, noLinks, readFiles, removePath, safeName, writeFiles } from './files';
import { validateBundle } from './library';
import { McpServer, normalizeMcpServer, parseAntigravityMcp, parseAntigravitySettings, parseCodexConfig, stableJson, writeAntigravityMcp, writeAntigravitySettings, writeCodexConfig } from './mcp';
import { isExcludedRule } from './instructions';

export interface InstallPaths { home: string; codexHome: string; codexSkills: string; antigravityHome: string; claudeHome?: string; workspace?: string }
export interface InstallRecord { itemId: string; target: string; hash: string; provider?: Provider; workspace?: string; subkey?: string; fileHash?: string }

export function isMergedTargetItem(item: Item): boolean {
  return item.kind === 'mcp' || item.kind === 'settings';
}

export function targetPath(bundle: Bundle, provider: Provider, paths: InstallPaths): string | undefined {
  const item = bundle.item;
  if (!item.enabled || item.kind === 'memories' || !item.compatible.includes(provider)) return undefined;
  const project = item.scope === 'project';
  if (project && !paths.workspace) return undefined;
  const codex = project ? path.join(paths.workspace!, '.codex') : paths.codexHome;
  const gemini = project ? path.join(paths.workspace!, '.agents') : paths.antigravityHome;
  const claude = project ? path.join(paths.workspace!, '.claude') : (paths.claudeHome || path.join(paths.home, '.claude'));
  const file = item.files[0];
  if (item.format === 'skill') {
    if (provider === 'codex') return path.join(project ? path.join(paths.workspace!, '.agents', 'skills') : paths.codexSkills, item.id);
    if (provider === 'antigravity') return path.join(gemini, 'skills', item.id);
    if (provider === 'claude') return path.join(claude, 'skills', item.id);
    return undefined;
  }
  if (item.format === 'mcp-server') {
    if (provider === 'codex') return path.join(codex, 'config.toml');
    if (provider === 'antigravity') return path.join(gemini, 'mcp_config.json');
    if (provider === 'claude') return project ? path.join(paths.workspace!, '.mcp.json') : path.join(paths.home, '.claude.json');
    return undefined;
  }
  if (item.format === 'codex-settings') return provider === 'codex' && !project ? path.join(paths.codexHome, 'config.toml') : undefined;
  if (item.format === 'antigravity-settings') return provider === 'antigravity' && !project ? path.join(paths.antigravityHome, 'config.json') : undefined;
  if (provider === 'codex') {
    if (item.format === 'shared-instructions') return path.join(project ? paths.workspace! : codex, 'AGENTS.md');
    if (item.format === 'agents-md') return path.join(project ? paths.workspace! : codex, file === 'AGENTS.override.md' ? file : 'AGENTS.md');
    if (item.format === 'codex-rule') return path.join(codex, 'rules', `${item.id}.rules`);
    if (item.format === 'codex-agent') return path.join(codex, 'agents', `${item.id}.toml`);
  }
  if (provider === 'antigravity') {
    if (item.format === 'shared-instructions') return path.join(project ? paths.workspace! : path.dirname(paths.antigravityHome), 'GEMINI.md');
    if (item.format === 'agents-md' || item.format === 'gemini-md') return path.join(project ? paths.workspace! : path.dirname(paths.antigravityHome), item.format === 'agents-md' ? 'AGENTS.md' : 'GEMINI.md');
    if (item.format === 'antigravity-rule') return path.join(gemini, 'rules', `${item.id}.md`);
    if (item.format === 'workflow') return path.join(gemini, 'workflows', `${item.id}.md`);
    if (item.format === 'antigravity-agent') return path.join(gemini, 'agents', `${item.id}.md`);
  }
  if (provider === 'claude') {
    if (item.format === 'shared-instructions' || item.format === 'claude-md') return path.join(project ? paths.workspace! : claude, 'CLAUDE.md');
    if (item.format === 'claude-rule') return path.join(claude, 'rules', `${item.id}.md`);
  }
  return undefined;
}
async function installedHash(target: string, skill: boolean): Promise<string> {
  const { files, executable } = await readFiles(target);
  if (skill) return digest(files, process.platform === 'win32' ? [] : executable);
  return digest(new Map([['content', [...files.values()][0]]]));
}
function desiredHash(bundle: Bundle): string {
  return bundle.item.kind === 'skills' ? digest(bundle.files, process.platform === 'win32' ? [] : bundle.item.executable) : digest(new Map([['content', [...bundle.files.values()][0]]]));
}
export async function readInstallation(item: Item, record: InstallRecord, home = os.homedir()): Promise<{ bundle: Bundle; changed: boolean } | undefined> {
  if (!await exists(record.target)) return undefined;
  if (item.format === 'mcp-server' || item.format === 'codex-settings' || item.format === 'antigravity-settings') {
    await noLinks(record.target);
    const rawText = await fs.readFile(record.target, 'utf8');
    let files: Map<string, Buffer>;
    if (item.format === 'mcp-server') {
      const serverName = record.subkey || item.name;
      const servers = record.provider === 'codex' ? parseCodexConfig(rawText).mcpServers : parseAntigravityMcp(rawText);
      const entry = servers[serverName];
      if (!entry) return undefined;
      const { server } = normalizeMcpServer(serverName, entry, home);
      files = new Map([['mcp.json', Buffer.from(stableJson(server), 'utf8')]]);
    } else {
      const settings = item.format === 'codex-settings' ? parseCodexConfig(rawText).settings : parseAntigravitySettings(rawText);
      if (!Object.keys(settings).length) return undefined;
      files = new Map([['settings.json', Buffer.from(stableJson(settings), 'utf8')]]);
    }
    const hash = digest(files);
    const bundle: Bundle = { item: { ...item, files: [...files.keys()], executable: [], hash, modifiedAt: new Date().toISOString() }, files };
    validateBundle(bundle);
    return { bundle, changed: hash !== record.hash };
  }
  const content = await readFiles(record.target);
  const files = item.kind === 'skills' ? content.files : new Map([[item.files[0], [...content.files.values()][0]]]);
  if (item.files.some(file => !files.has(file))) throw new Error(`Managed installation is missing files: ${record.target}. Restore them or re-install; deletions are not imported automatically.`);
  const executable = process.platform === 'win32' ? item.executable : item.kind === 'skills' ? content.executable : [];
  const bundle: Bundle = { item: { ...item, files: [...files.keys()].sort(), executable, hash: digest(files, executable), modifiedAt: new Date().toISOString() }, files };
  validateBundle(bundle);
  return { bundle, changed: desiredHash(bundle) !== record.hash };
}
export async function installBundle(options: {
  bundle: Bundle; target: string; backupRoot: string; record?: InstallRecord;
  approve: (target: string, reason: string) => Promise<boolean>;
}): Promise<InstallRecord | undefined> {
  const { bundle, target, record } = options; validateBundle(bundle); await noLinks(target);
  const skill = bundle.item.kind === 'skills';
  const wanted = desiredHash(bundle);
  let current: string | undefined;
  if (await exists(target)) {
    current = await installedHash(target, skill);
    if (current === wanted) return { itemId: bundle.item.id, target, hash: wanted };
    if (!record || record.target !== target || record.itemId !== bundle.item.id || record.hash !== current) {
      if (!await options.approve(target, record ? 'The installed configuration was edited locally.' : 'This configuration is not managed by AgentSync.')) return undefined;
    }
  }
  const staging = `${target}.agentsync-${randomUUID()}`;
  if (skill) await writeFiles(staging, bundle.files, bundle.item.executable);
  else { await fs.mkdir(path.dirname(target), { recursive: true }); await fs.writeFile(staging, [...bundle.files.values()][0], { flag: 'wx' }); }
  await noLinks(target);
  const latest = await exists(target) ? await installedHash(target, skill) : undefined;
  if (latest !== current) throw new Error(`Configuration changed during review: ${target}. Retry installation.`);
  let backup: string | undefined;
  if (current !== undefined) {
    backup = path.join(options.backupRoot, `${Date.now()}-${randomUUID()}`, path.basename(target));
    await noLinks(backup); await fs.mkdir(path.dirname(backup), { recursive: true });
    await fs.cp(target, backup, { recursive: true, errorOnExist: true, force: false });
  }
  try {
    if (skill && current !== undefined) {
      const previous = `${target}.agentsync-previous-${randomUUID()}`;
      await fs.rename(target, previous);
      try { await fs.rename(staging, target); } catch (e) { await fs.rename(previous, target); throw e; }
      // Keep the former directory beside its backup; no original files are deleted.
      await fs.rename(previous, `${backup!}-original`);
    } else await fs.rename(staging, target);
  } catch (e) { throw new Error(`Could not install ${target}. Backup: ${backup || 'not needed'}. ${String(e)}`); }
  return { itemId: bundle.item.id, target, hash: wanted };
}

export async function installMergedConfig(options: {
  bundles: Bundle[]; provider: Provider; target: string; home: string; backupRoot: string; records: InstallRecord[];
  approve: (target: string, reason: string) => Promise<boolean>;
}): Promise<InstallRecord[] | undefined> {
  const { bundles, provider, target, home, backupRoot, records } = options;
  for (const bundle of bundles) validateBundle(bundle);
  await noLinks(target);

  const existingText = await exists(target) ? await fs.readFile(target, 'utf8') : undefined;
  const managedServerNames = records
    .filter(r => r.target === target && r.provider === provider && r.subkey && r.subkey !== 'codex-settings' && r.subkey !== 'antigravity-settings')
    .map(r => r.subkey!);

  const mcpBundles = bundles.filter(b => b.item.format === 'mcp-server');
  const settingsBundle = bundles.find(b => b.item.kind === 'settings');
  const servers: McpServer[] = mcpBundles.map(b => JSON.parse(b.files.get('mcp.json')!.toString('utf8')) as McpServer);
  const settings = settingsBundle ? (JSON.parse(settingsBundle.files.get('settings.json')!.toString('utf8')) as Record<string, unknown>) : undefined;

  let nextText: string;
  if (provider === 'antigravity' && settingsBundle && !mcpBundles.length) {
    nextText = writeAntigravitySettings(existingText, settings!);
  } else if (provider === 'antigravity' || provider === 'claude') {
    nextText = writeAntigravityMcp(existingText, servers, managedServerNames, home);
  } else {
    nextText = writeCodexConfig(existingText, {
      ...(mcpBundles.length || managedServerNames.length ? { servers, managedServers: managedServerNames } : {}),
      ...(settings ? { settings } : {}),
      home
    });
  }

  const currentFileHash = existingText !== undefined ? digest(new Map([['content', Buffer.from(existingText, 'utf8')]])) : undefined;
  const nextFileHash = digest(new Map([['content', Buffer.from(nextText, 'utf8')]]));

  const buildRecords = (fileHash: string): InstallRecord[] => bundles.map(b => ({
    itemId: b.item.id,
    target,
    hash: b.item.hash,
    provider,
    subkey: b.item.format === 'mcp-server' ? (JSON.parse(b.files.get('mcp.json')!.toString('utf8')) as McpServer).name : b.item.format,
    fileHash
  }));

  if (existingText !== undefined && currentFileHash === nextFileHash) {
    return buildRecords(nextFileHash);
  }
  if (existingText !== undefined && !records.some(r => r.target === target && r.fileHash === currentFileHash)) {
    const reason = records.some(r => r.target === target) ? 'The installed configuration was edited locally.' : 'This configuration is not managed by AgentSync.';
    if (!await options.approve(target, reason)) return undefined;
  }

  if (existingText !== undefined) {
    const backup = path.join(backupRoot, `${Date.now()}-${randomUUID()}`, path.basename(target));
    await noLinks(backup);
    await fs.mkdir(path.dirname(backup), { recursive: true });
    await fs.cp(target, backup, { recursive: true, errorOnExist: true, force: false });
  }

  const staging = `${target}.agentsync-${randomUUID()}`;
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(staging, nextText, { flag: 'wx' });
  await fs.rename(staging, target);
  return buildRecords(nextFileHash);
}

export async function activeAntigravityPluginSkills(paths: InstallPaths, project: boolean): Promise<Set<string>> {
  const result = new Set<string>();
  let configPlugins: Record<string, { enabled?: boolean }> | undefined;
  const configPath = path.join(paths.antigravityHome, 'config.json');
  try {
    if (await exists(configPath)) {
      const parsed = JSON.parse(await fs.readFile(configPath, 'utf8')) as { plugins?: Record<string, { enabled?: boolean }> };
      configPlugins = parsed?.plugins;
    }
  } catch { /* ignore malformed config */ }

  const roots = [paths.antigravityHome];
  if (project && paths.workspace) roots.push(path.join(paths.workspace, '.agents'));

  for (const root of roots) {
    const pluginsDir = path.join(root, 'plugins');
    if (!await exists(pluginsDir)) continue;
    let pluginDirs: string[];
    try { pluginDirs = await fs.readdir(pluginsDir); } catch { continue; }
    for (const pluginDir of pluginDirs) {
      const pDir = path.join(pluginsDir, pluginDir);
      let disabled = false;
      try {
        const pj = path.join(pDir, 'plugin.json');
        if (await exists(pj)) disabled = (JSON.parse(await fs.readFile(pj, 'utf8')) as { disabled?: boolean })?.disabled === true;
      } catch { /* ignore */ }
      const enabled = configPlugins?.[pluginDir]?.enabled ?? !disabled;
      if (!enabled) continue;
      const skillsDir = path.join(pDir, 'skills');
      if (!await exists(skillsDir)) continue;
      let skillDirs: string[];
      try { skillDirs = await fs.readdir(skillsDir); } catch { continue; }
      for (const skillDir of skillDirs) {
        const skillMd = path.join(skillsDir, skillDir, 'SKILL.md');
        if (!await exists(skillMd)) continue;
        result.add(safeName(skillDir));
        try {
          const text = await fs.readFile(skillMd, 'utf8');
          const fm = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1];
          const fmName = /^name:[ \t]*([^\r\n]+)$/m.exec(fm || '')?.[1]?.trim().replace(/^(['"])(.*)\1$/, '$2').trim();
          if (fmName) result.add(safeName(fmName));
        } catch { /* ignore */ }
      }
    }
  }
  return result;
}

export async function cleanupSkillDuplicates(skillId: string, provider: Provider, project: boolean, paths: InstallPaths, target: string, backupRoot: string): Promise<void> {
  const candidates: string[] = [];
  if (provider === 'codex') {
    candidates.push(project ? path.join(paths.workspace!, '.codex', 'skills', skillId) : path.join(paths.codexHome, 'skills', skillId));
  } else if (provider === 'antigravity') {
    if (project) {
      candidates.push(path.join(paths.workspace!, '.agent', 'skills', skillId));
    } else {
      const parent = path.dirname(paths.antigravityHome);
      candidates.push(path.join(parent, 'skills', skillId), path.join(parent, 'antigravity', 'skills', skillId));
    }
  }
  const resolvedTarget = path.resolve(target).toLowerCase();
  for (const dup of candidates) {
    if (path.resolve(dup).toLowerCase() !== resolvedTarget) await removePath(dup, backupRoot);
  }
}

export async function cleanupInstructionDuplicates(bundle: Bundle, provider: Provider, paths: InstallPaths, target: string, backupRoot: string): Promise<void> {
  if (bundle.item.format !== 'shared-instructions') return;
  const candidates: string[] = [];
  const claudeHome = paths.claudeHome || path.join(paths.home, '.claude');
  const ruleDirs: string[] = [];
  if (bundle.item.scope === 'project' && paths.workspace) {
    candidates.push(
      path.join(paths.workspace, '.agents', 'AGENTS.md'),
      path.join(paths.workspace, '.agents', 'GEMINI.md'),
      path.join(paths.workspace, '.agents', 'CLAUDE.md'),
      path.join(paths.workspace, '.agent', 'AGENTS.md'),
      path.join(paths.workspace, '.agent', 'GEMINI.md'),
      path.join(paths.workspace, '.agent', 'CLAUDE.md'),
      path.join(paths.workspace, '.codex', 'AGENTS.md'),
      path.join(paths.workspace, '.codex', 'GEMINI.md'),
      path.join(paths.workspace, '.codex', 'CLAUDE.md'),
      path.join(paths.workspace, '.claude', 'AGENTS.md'),
      path.join(paths.workspace, '.claude', 'GEMINI.md'),
      path.join(paths.workspace, '.claude', 'CLAUDE.md')
    );
    ruleDirs.push(path.join(paths.workspace, '.agents', 'rules'), path.join(paths.workspace, '.claude', 'rules'));
  } else if (bundle.item.scope !== 'project') {
    if (provider === 'antigravity') {
      const parent = path.dirname(paths.antigravityHome);
      candidates.push(
        path.join(parent, 'AGENTS.md'),
        path.join(parent, 'CLAUDE.md'),
        path.join(paths.antigravityHome, 'AGENTS.md'),
        path.join(paths.antigravityHome, 'GEMINI.md')
      );
      ruleDirs.push(path.join(paths.antigravityHome, 'rules'));
    } else if (provider === 'codex') {
      candidates.push(path.join(paths.codexHome, 'GEMINI.md'), path.join(paths.codexHome, 'CLAUDE.md'));
    } else if (provider === 'claude') {
      candidates.push(path.join(claudeHome, 'AGENTS.md'), path.join(claudeHome, 'GEMINI.md'));
      ruleDirs.push(path.join(claudeHome, 'rules'));
    }
  }
  for (const dir of ruleDirs) {
    if (!await exists(dir)) continue;
    try {
      for (const entry of await fs.readdir(dir)) {
        if (entry.endsWith('.md')) candidates.push(path.join(dir, entry));
      }
    } catch { /* ignore */ }
  }
  const resolvedTarget = path.resolve(target).toLowerCase();
  for (const dup of candidates) {
    if (path.resolve(dup).toLowerCase() === resolvedTarget) continue;
    if (!await exists(dup)) continue;
    try {
      const text = await fs.readFile(dup, 'utf8');
      if (isExcludedRule(dup, text)) continue;
    } catch { continue; }
    await removePath(dup, backupRoot);
  }
}

export async function cleanupRemovedClones(cloneIds: string[], paths: InstallPaths, backupRoot: string): Promise<void> {
  const parent = path.dirname(paths.antigravityHome);
  const claudeHome = paths.claudeHome || path.join(paths.home, '.claude');
  for (const id of cloneIds) {
    for (const dir of [
      path.join(paths.codexSkills, id),
      path.join(paths.codexHome, 'skills', id),
      path.join(paths.antigravityHome, 'skills', id),
      path.join(parent, 'skills', id),
      path.join(parent, 'antigravity', 'skills', id),
      path.join(claudeHome, 'skills', id)
    ]) {
      await removePath(dir, backupRoot);
    }
  }
}
