import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { Candidate, Format, Kind, Provider } from './model';
import { contentSignature, exists, noLinks, readFiles, safeName } from './files';
import { normalizeMcpServer, parseAntigravityMcp, parseAntigravitySettings, parseCodexConfig, stableJson } from './mcp';

export interface ScanOptions { home: string; workspaces: string[]; codexHome?: string; antigravityHome?: string; claudeHome?: string; extra?: string[] }
export async function scan(options: ScanOptions): Promise<{ items: Candidate[]; warnings: string[] }> {
  const items: Candidate[] = [];
  const warnings: string[] = [];
  const seen = new Set<string>();
  async function add(file: string, kind: Kind, format: Format, provider: Provider, scope: Candidate['scope'], nameOverride?: string, subkey?: string): Promise<void> {
    if (!await exists(file)) return;
    const key = `${path.resolve(file).toLowerCase()}#${subkey || ''}`;
    if (seen.has(key)) return;
    try { await noLinks(file); } catch (e) { warnings.push(String(e)); return; }
    seen.add(key);
    items.push({
      name: nameOverride || (kind === 'skills' ? path.basename(file) : path.basename(file, path.extname(file))),
      kind, format, provider, path: file, scope, ...(subkey ? { subkey } : {}),
      compatible: format === 'skill' ? ['codex', 'antigravity', 'claude', 'chatgpt']
        : format === 'mcp-server' ? ['codex', 'antigravity', 'claude']
        : path.basename(file) === 'AGENTS.override.md' ? ['codex']
        : format === 'agents-md' ? ['codex', 'antigravity']
        : provider === 'manual' ? [] : [provider]
    });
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
  async function mcpJson(file: string, provider: Provider, scope: Candidate['scope']): Promise<void> {
    if (!await exists(file)) return;
    await noLinks(file);
    const servers = parseAntigravityMcp(await fs.readFile(file, 'utf8'));
    const normalizedScope = scope === 'manual' ? 'global' : scope;
    for (const name of Object.keys(servers).sort()) {
      await add(file, 'mcp', 'mcp-server', provider, normalizedScope, name, name);
    }
  }
  async function antigravitySettings(file: string): Promise<void> {
    if (!await exists(file)) return;
    await noLinks(file);
    const parsed = parseAntigravitySettings(await fs.readFile(file, 'utf8'));
    if (Object.keys(parsed).length) await add(file, 'settings', 'antigravity-settings', 'antigravity', 'global', 'antigravity-settings', 'antigravity-settings');
  }
  async function codexConfig(file: string, scope: Candidate['scope'], includeSettings: boolean): Promise<void> {
    if (!await exists(file)) return;
    await noLinks(file);
    const parsed = parseCodexConfig(await fs.readFile(file, 'utf8'));
    const normalizedScope = scope === 'manual' ? 'global' : scope;
    for (const name of Object.keys(parsed.mcpServers).sort()) {
      await add(file, 'mcp', 'mcp-server', 'codex', normalizedScope, name, name);
    }
    if (includeSettings && Object.keys(parsed.settings).length) {
      await add(file, 'settings', 'codex-settings', 'codex', 'global', 'codex-settings', 'codex-settings');
    }
  }
  async function codex(root: string, scope: Candidate['scope']): Promise<void> {
    await skills(path.join(root, 'skills'), 'codex', scope);
    await add(path.join(root, 'AGENTS.md'), 'instructions', 'agents-md', 'codex', scope);
    await add(path.join(root, 'AGENTS.override.md'), 'instructions', 'agents-md', 'codex', scope);
    await flat(path.join(root, 'rules'), '.rules', 'rules', 'codex-rule', 'codex', scope);
    await flat(path.join(root, 'agents'), '.toml', 'agents', 'codex-agent', 'codex', scope);
    await codexConfig(path.join(root, 'config.toml'), scope, scope === 'global');
  }
  async function gemini(root: string, scope: Candidate['scope']): Promise<void> {
    await skills(path.join(root, 'skills'), 'antigravity', scope);
    await add(path.join(root, 'AGENTS.md'), 'instructions', 'agents-md', 'antigravity', scope);
    await add(path.join(root, 'GEMINI.md'), 'instructions', 'gemini-md', 'antigravity', scope);
    await flat(path.join(root, 'rules'), '.md', 'rules', 'antigravity-rule', 'antigravity', scope);
    await flat(path.join(root, 'workflows'), '.md', 'workflows', 'workflow', 'antigravity', scope);
    await flat(path.join(root, 'agents'), '.md', 'agents', 'antigravity-agent', 'antigravity', scope);
    await mcpJson(path.join(root, 'mcp_config.json'), 'antigravity', scope);
    if (scope === 'global' && path.basename(root).toLowerCase() !== '.gemini') {
      await antigravitySettings(path.join(root, 'config.json'));
    }
  }
  async function claude(root: string, scope: Candidate['scope']): Promise<void> {
    await skills(path.join(root, 'skills'), 'claude', scope);
    await add(path.join(root, 'CLAUDE.md'), 'instructions', 'claude-md', 'claude', scope);
    await flat(path.join(root, 'rules'), '.md', 'rules', 'claude-rule', 'claude', scope);
  }
  async function attempt(fn: () => Promise<void>): Promise<void> { try { await fn(); } catch (e) { warnings.push(String(e)); } }
  await attempt(() => skills(path.join(options.home, '.agents', 'skills'), 'codex', 'global'));
  await attempt(() => codex(options.codexHome || path.join(options.home, '.codex'), 'global'));
  await attempt(() => gemini(options.antigravityHome || path.join(options.home, '.gemini', 'config'), 'global'));
  await attempt(() => gemini(path.join(options.home, '.gemini'), 'global'));
  await attempt(() => gemini(path.join(options.home, '.gemini', 'antigravity'), 'global'));
  await attempt(() => claude(options.claudeHome || path.join(options.home, '.claude'), 'global'));
  await attempt(() => mcpJson(path.join(options.home, '.claude.json'), 'claude', 'global'));
  for (const workspace of options.workspaces) {
    let folder = path.resolve(workspace);
    while (folder !== path.dirname(folder)) {
      await attempt(async () => {
        await add(path.join(folder, 'AGENTS.md'), 'instructions', 'agents-md', 'codex', 'project');
        await add(path.join(folder, 'AGENTS.override.md'), 'instructions', 'agents-md', 'codex', 'project');
        await add(path.join(folder, 'GEMINI.md'), 'instructions', 'gemini-md', 'antigravity', 'project');
        await add(path.join(folder, 'CLAUDE.md'), 'instructions', 'claude-md', 'claude', 'project');
        await gemini(path.join(folder, '.agents'), 'project');
        await gemini(path.join(folder, '.agent'), 'project');
        await codex(path.join(folder, '.codex'), 'project');
        await claude(path.join(folder, '.claude'), 'project');
        await mcpJson(path.join(folder, '.mcp.json'), 'claude', 'project');
      });
      if (await exists(path.join(folder, '.git'))) break;
      // A folder outside a repository does not inherit arbitrary parents.
      if (!await hasRepositoryParent(folder)) break;
      folder = path.dirname(folder);
    }
  }
  for (const root of options.extra || []) await attempt(async () => {
    await skills(root, 'manual', 'global');
    await codex(root, 'global');
    await gemini(root, 'global');
    await gemini(path.join(root, '.agents'), 'global');
    await gemini(path.join(root, '.agent'), 'global');
    await claude(root, 'global');
    await claude(path.join(root, '.claude'), 'global');
    if (path.basename(root).toLowerCase() === 'mcp_config.json') await mcpJson(root, 'antigravity', 'global');
    if (path.basename(root).toLowerCase() === 'config.toml') await codexConfig(root, 'global', false);
  });

  // Deduplicate identical discovered skills and MCP servers across local directories.
  const deduped: Candidate[] = [];
  const sigIndex = new Map<string, Candidate>();
  const fileCache = new Map<string, string>();
  for (const candidate of items) {
    if (candidate.kind !== 'skills' && candidate.kind !== 'mcp') {
      deduped.push(candidate);
      continue;
    }
    try {
      let sig: string;
      if (candidate.kind === 'skills') {
        sig = contentSignature((await readFiles(candidate.path)).files);
      } else {
        let rawText = fileCache.get(candidate.path);
        if (rawText === undefined) { rawText = await fs.readFile(candidate.path, 'utf8'); fileCache.set(candidate.path, rawText); }
        const servers = candidate.provider === 'codex' ? parseCodexConfig(rawText).mcpServers : parseAntigravityMcp(rawText);
        const entry = servers[candidate.subkey || candidate.name];
        if (!entry) { deduped.push(candidate); continue; }
        sig = stableJson(normalizeMcpServer(candidate.subkey || candidate.name, entry, options.home).server);
      }
      const key = `${candidate.kind}:${candidate.scope}:${safeName(candidate.name)}:${sig}`;
      const existing = sigIndex.get(key);
      if (existing) {
        existing.compatible = [...new Set([...existing.compatible, ...candidate.compatible])];
        continue;
      }
      sigIndex.set(key, candidate);
      deduped.push(candidate);
    } catch {
      deduped.push(candidate);
    }
  }

  return { items: deduped, warnings };
}
async function hasRepositoryParent(dir: string): Promise<boolean> {
  for (let parent = path.dirname(dir); parent !== path.dirname(parent); parent = path.dirname(parent)) if (await exists(path.join(parent, '.git'))) return true;
  return false;
}
