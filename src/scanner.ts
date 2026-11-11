import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { Candidate, Format, Kind, Provider } from './model';
import { exists, noLinks } from './files';

export interface ScanOptions { home: string; workspaces: string[]; codexHome?: string; antigravityHome?: string; extra?: string[] }
export async function scan(options: ScanOptions): Promise<{ items: Candidate[]; warnings: string[] }> {
  const items: Candidate[] = [];
  const warnings: string[] = [];
  const seen = new Set<string>();
  async function add(file: string, kind: Kind, format: Format, provider: Provider, scope: Candidate['scope']): Promise<void> {
    if (!await exists(file)) return;
    const key = path.resolve(file).toLowerCase();
    if (seen.has(key)) return;
    try { await noLinks(file); } catch (e) { warnings.push(String(e)); return; }
    seen.add(key);
    items.push({ name: kind === 'skills' ? path.basename(file) : path.basename(file, path.extname(file)), kind, format, provider, path: file, scope,
      compatible: format === 'skill' ? ['codex', 'antigravity', 'chatgpt'] : path.basename(file) === 'AGENTS.override.md' ? ['codex'] : format === 'agents-md' ? ['codex', 'antigravity'] : provider === 'manual' ? [] : [provider] });
  }
  async function children(dir: string): Promise<string[]> {
    if (!await exists(dir)) return [];
    await noLinks(dir);
    return (await fs.readdir(dir)).sort();
  }
  async function skills(dir: string, provider: Provider, scope: Candidate['scope']): Promise<void> {
    if (await exists(path.join(dir, 'SKILL.md'))) { await add(dir, 'skills', 'skill', provider, scope); return; }
    for (const name of await children(dir)) {
      if (name.startsWith('.')) continue;
      const folder = path.join(dir, name);
      if (await exists(path.join(folder, 'SKILL.md'))) await add(folder, 'skills', 'skill', provider, scope);
    }
  }
  async function flat(dir: string, extension: string, kind: Kind, format: Format, provider: Provider, scope: Candidate['scope']): Promise<void> {
    for (const name of await children(dir)) if (name.endsWith(extension) && (await fs.lstat(path.join(dir, name))).isFile()) await add(path.join(dir, name), kind, format, provider, scope);
  }
  async function codex(root: string, scope: Candidate['scope']): Promise<void> {
    await skills(path.join(root, 'skills'), 'codex', scope);
    await add(path.join(root, 'AGENTS.md'), 'instructions', 'agents-md', 'codex', scope);
    await add(path.join(root, 'AGENTS.override.md'), 'instructions', 'agents-md', 'codex', scope);
    await flat(path.join(root, 'rules'), '.rules', 'rules', 'codex-rule', 'codex', scope);
    await flat(path.join(root, 'agents'), '.toml', 'agents', 'codex-agent', 'codex', scope);
  }
  async function gemini(root: string, scope: Candidate['scope']): Promise<void> {
    await skills(path.join(root, 'skills'), 'antigravity', scope);
    await add(path.join(root, 'AGENTS.md'), 'instructions', 'agents-md', 'antigravity', scope);
    await add(path.join(root, 'GEMINI.md'), 'instructions', 'gemini-md', 'antigravity', scope);
    await flat(path.join(root, 'rules'), '.md', 'rules', 'antigravity-rule', 'antigravity', scope);
    await flat(path.join(root, 'workflows'), '.md', 'workflows', 'workflow', 'antigravity', scope);
    await flat(path.join(root, 'agents'), '.md', 'agents', 'antigravity-agent', 'antigravity', scope);
  }
  async function attempt(fn: () => Promise<void>): Promise<void> { try { await fn(); } catch (e) { warnings.push(String(e)); } }
  await attempt(() => skills(path.join(options.home, '.agents', 'skills'), 'codex', 'global'));
  await attempt(() => codex(options.codexHome || path.join(options.home, '.codex'), 'global'));
  await attempt(() => gemini(options.antigravityHome || path.join(options.home, '.gemini', 'config'), 'global'));
  await attempt(() => gemini(path.join(options.home, '.gemini'), 'global'));
  await attempt(() => gemini(path.join(options.home, '.gemini', 'antigravity'), 'global'));
  for (const workspace of options.workspaces) {
    let folder = path.resolve(workspace);
    while (folder !== path.dirname(folder)) {
      await attempt(async () => {
        await add(path.join(folder, 'AGENTS.md'), 'instructions', 'agents-md', 'codex', 'project');
        await add(path.join(folder, 'AGENTS.override.md'), 'instructions', 'agents-md', 'codex', 'project');
        await add(path.join(folder, 'GEMINI.md'), 'instructions', 'gemini-md', 'antigravity', 'project');
        await gemini(path.join(folder, '.agents'), 'project');
        await gemini(path.join(folder, '.agent'), 'project');
        await codex(path.join(folder, '.codex'), 'project');
      });
      if (await exists(path.join(folder, '.git'))) break;
      // A folder outside a repository does not inherit arbitrary parents.
      if (!await hasRepositoryParent(folder)) break;
      folder = path.dirname(folder);
    }
  }
  for (const root of options.extra || []) await attempt(async () => {
    await skills(root, 'manual', 'manual');
    await codex(root, 'manual');
    await gemini(root, 'manual');
    await gemini(path.join(root, '.agents'), 'manual');
    await gemini(path.join(root, '.agent'), 'manual');
  });
  return { items, warnings };
}
async function hasRepositoryParent(dir: string): Promise<boolean> {
  for (let parent = path.dirname(dir); parent !== path.dirname(parent); parent = path.dirname(parent)) if (await exists(path.join(parent, '.git'))) return true;
  return false;
}
