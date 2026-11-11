import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Bundle, Item, Provider } from './model';
import { digest, exists, noLinks, readFiles, writeFiles } from './files';
import { validateBundle } from './library';

export interface InstallPaths { home: string; codexHome: string; codexSkills: string; antigravityHome: string; workspace?: string }
export interface InstallRecord { itemId: string; target: string; hash: string; provider?: Provider; workspace?: string }
export function targetPath(bundle: Bundle, provider: Provider, paths: InstallPaths): string | undefined {
  const item = bundle.item;
  if (!item.enabled || item.kind === 'memories' || !item.compatible.includes(provider)) return undefined;
  const project = item.scope === 'project';
  if (project && !paths.workspace) return undefined;
  const codex = project ? path.join(paths.workspace!, '.codex') : paths.codexHome;
  const gemini = project ? path.join(paths.workspace!, '.agents') : paths.antigravityHome;
  const file = item.files[0];
  if (item.format === 'skill') return provider === 'codex' ? path.join(project ? path.join(paths.workspace!, '.agents', 'skills') : paths.codexSkills, item.id) : provider === 'antigravity' ? path.join(gemini, 'skills', item.id) : undefined;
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
export async function readInstallation(item: Item, record: InstallRecord): Promise<{ bundle: Bundle; changed: boolean } | undefined> {
  if (!await exists(record.target)) return undefined;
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
