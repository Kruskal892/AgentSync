import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { randomUUID } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import { Bundle, Candidate, Item, Kind, Manifest, Resolve, kinds, providers } from './model';
import { MAX_BYTES, MAX_FILES, atomicJson, contentSignature, digest, exists, noLinks, readFiles, safeName, safeRelative, validateFile, writeFiles } from './files';
import { normalizeMcpServer, parseAntigravityMcp, parseAntigravitySettings, parseCodexConfig, stableJson } from './mcp';
import { canonicalInstructionId, mergeInstructions, mergeableInstruction, upgradeSingleSharedInstruction } from './instructions';

const formats = ['skill', 'mcp-server', 'codex-settings', 'antigravity-settings', 'agents-md', 'gemini-md', 'claude-md', 'shared-instructions', 'codex-rule', 'antigravity-rule', 'claude-rule', 'workflow', 'codex-agent', 'antigravity-agent', 'memory-text', 'text'];

function sameScope(a: Item['scope'], b: Item['scope'], kind: Kind): boolean {
  return kind === 'memories' ? a === b : (a === 'project') === (b === 'project');
}

function parseSkillFrontmatterName(text: string): string | undefined {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1];
  const raw = /^name:[ \t]*([^\r\n]+)$/m.exec(frontmatter || '')?.[1]?.trim();
  if (!raw) return undefined;
  return raw.replace(/^(['"])(.*)\1$/, '$2').trim() || undefined;
}

export function validateManifest(value: unknown): Manifest {
  const manifest = value as Manifest;
  if (!manifest || manifest.version !== 1 || !Array.isArray(manifest.items) || manifest.items.length > 1000) throw new Error('Not a supported AgentSync manifest.');
  const ids = new Set<string>();
  for (const item of manifest.items) {
    if (!item || typeof item.id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,99}$/.test(item.id) || !safeRelative(item.id) || ids.has(item.id) || !kinds.includes(item.kind) || !formats.includes(item.format) || !providers.includes(item.provider)
      || typeof item.name !== 'string' || item.name.length > 200 || !/^[a-f0-9]{64}$/.test(item.hash) || typeof item.enabled !== 'boolean'
      || !['global', 'project', 'manual'].includes(item.scope) || !Array.isArray(item.accounts) || item.accounts.some(x => typeof x !== 'string' || x.length > 200)
      || !Array.isArray(item.compatible) || item.compatible.some(x => !providers.includes(x)) || !Array.isArray(item.files) || !item.files.length || item.files.length > MAX_FILES
      || item.files.some(x => typeof x !== 'string' || !safeRelative(x)) || new Set(item.files.map(x => x.toLowerCase())).size !== item.files.length
      || !Array.isArray(item.executable) || item.executable.some(x => !item.files.includes(x))
      || typeof item.importedAt !== 'string' || !Number.isFinite(Date.parse(item.importedAt)) || typeof item.modifiedAt !== 'string' || !Number.isFinite(Date.parse(item.modifiedAt))) throw new Error('Invalid or unsafe library item in manifest.');
    if ((item.kind === 'skills') !== (item.format === 'skill') || (item.format === 'skill' && !item.files.includes('SKILL.md')) || (item.kind !== 'skills' && item.files.length !== 1)) throw new Error(`Invalid file layout for ${item.name}.`);
    if ((item.kind === 'mcp') !== (item.format === 'mcp-server') || (item.kind === 'mcp' && item.files[0] !== 'mcp.json')) throw new Error(`Invalid MCP layout for ${item.name}.`);
    if ((item.kind === 'settings') !== ['codex-settings', 'antigravity-settings'].includes(item.format) || (item.kind === 'settings' && item.files[0] !== 'settings.json')) throw new Error(`Invalid settings layout for ${item.name}.`);
    if (item.format === 'shared-instructions' && (item.kind !== 'instructions' || item.files[0] !== 'AGENTS.md')) throw new Error('Shared instructions must be a single AGENTS.md instruction item.');
    if ((item.kind === 'memories') !== (item.format === 'memory-text') || (item.kind === 'memories' && (item.compatible.length > 0 || item.scope !== 'manual'))) throw new Error('Memory text is archive-only and cannot target a provider memory store.');
    ids.add(item.id);
  }
  return manifest;
}
export function portable(manifest: Manifest): Manifest {
  return { version: 1, items: manifest.items.map(i => ({ id: i.id, name: i.name, kind: i.kind, format: i.format, provider: i.provider, accounts: [], importedAt: i.importedAt, modifiedAt: i.modifiedAt, hash: i.hash, compatible: i.compatible, enabled: i.enabled, scope: i.scope, files: i.files, executable: i.executable })) };
}
export function validateBundle(bundle: Bundle): void {
  validateManifest({ version: 1, items: [bundle.item] });
  if (bundle.files.size !== bundle.item.files.length) throw new Error('Bundle file count does not match manifest.');
  let size = 0;
  for (const [name, data] of bundle.files) {
    if (!bundle.item.files.includes(name)) throw new Error('Unexpected bundle file.');
    validateFile(name, data); size += data.length;
  }
  if (size > MAX_BYTES || digest(bundle.files, bundle.item.executable) !== bundle.item.hash) throw new Error(`Content hash/size mismatch: ${bundle.item.name}`);
  if (bundle.item.kind === 'memories') {
    const data = [...bundle.files.values()][0];
    if (!isUtf8(data) || data.includes(0)) throw new Error('Reviewed memory files must contain UTF-8 text.');
  }
  if (bundle.item.format === 'skill') {
    const text = bundle.files.get('SKILL.md')!.toString('utf8');
    const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1];
    if (!frontmatter || !/^name:[ \t]*\S[^\r\n]*$/m.test(frontmatter) || !/^description:[ \t]*\S/m.test(frontmatter)) throw new Error('SKILL.md must have YAML frontmatter with name and description.');
  }
  if (bundle.item.format === 'mcp-server') {
    const parsed = JSON.parse(bundle.files.get('mcp.json')!.toString('utf8')) as { name?: unknown; command?: unknown; url?: unknown };
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.name !== 'string' || !parsed.name.trim() || (typeof parsed.command !== 'string' && typeof parsed.url !== 'string')) {
      throw new Error('MCP server bundle must contain a valid mcp.json with name and command or url.');
    }
  }
  if (bundle.item.kind === 'settings') {
    const parsed = JSON.parse(bundle.files.get('settings.json')!.toString('utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Settings bundle must contain a valid settings.json object.');
    }
  }
}
export function renameSkill(bundle: Bundle, name: string): void {
  const data = bundle.files.get('SKILL.md')!;
  bundle.files = new Map(bundle.files);
  bundle.files.set('SKILL.md', Buffer.from(data.toString('utf8').replace(/^name:[^\r\n]*/m, `name: ${name}`)));
  bundle.item.hash = digest(bundle.files, bundle.item.executable);
}
export async function fromCandidate(candidate: Candidate, account?: string, home = os.homedir()): Promise<Bundle> {
  const now = new Date().toISOString();
  const stat = await fs.stat(candidate.path);
  let files: Map<string, Buffer>;
  let executable: string[] = [];
  let itemName = candidate.name;
  let scope: Item['scope'] = candidate.kind === 'memories' ? candidate.scope : candidate.scope === 'project' ? 'project' : 'global';

  if (candidate.format === 'mcp-server') {
    await noLinks(candidate.path);
    const rawText = await fs.readFile(candidate.path, 'utf8');
    const serverName = candidate.subkey || candidate.name;
    const servers = candidate.provider === 'codex' ? parseCodexConfig(rawText).mcpServers : parseAntigravityMcp(rawText);
    const entry = servers[serverName];
    if (!entry) throw new Error(`MCP server "${serverName}" not found in ${candidate.path}.`);
    const { server } = normalizeMcpServer(serverName, entry, home);
    itemName = server.name;
    files = new Map([['mcp.json', Buffer.from(stableJson(server), 'utf8')]]);
  } else if (candidate.format === 'codex-settings' || candidate.format === 'antigravity-settings') {
    await noLinks(candidate.path);
    const rawText = await fs.readFile(candidate.path, 'utf8');
    const settings = candidate.format === 'codex-settings' ? parseCodexConfig(rawText).settings : parseAntigravitySettings(rawText);
    files = new Map([['settings.json', Buffer.from(stableJson(settings), 'utf8')]]);
  } else {
    const read = await readFiles(candidate.path);
    files = read.files;
    executable = read.executable;
    if (candidate.format === 'skill') {
      const skillMd = files.get('SKILL.md')?.toString('utf8');
      const fmName = skillMd ? parseSkillFrontmatterName(skillMd) : undefined;
      if (fmName) itemName = fmName;
    }
  }

  const item: Item = {
    id: safeName(itemName),
    name: itemName,
    kind: candidate.kind,
    format: candidate.format,
    provider: candidate.provider,
    accounts: account ? [account] : [],
    scope,
    importedAt: now,
    modifiedAt: stat.mtime.toISOString(),
    hash: digest(files, executable),
    compatible: candidate.compatible,
    enabled: true,
    files: [...files.keys()].sort(),
    executable
  };
  const bundle = { item, files }; validateBundle(bundle); return bundle;
}
export class Library {
  manifest: Manifest = { version: 1, items: [] };
  constructor(readonly root: string, readonly backupRoot: string) {}
  folder(item: Item): string { return path.join(this.root, item.kind, item.id); }
  async load(): Promise<void> {
    await noLinks(this.root);
    const file = path.join(this.root, 'manifest.json');
    if (await exists(file)) { await noLinks(file); this.manifest = validateManifest(JSON.parse(await fs.readFile(file, 'utf8'))); }
    else { await fs.mkdir(this.root, { recursive: true }); await this.save(); }
  }
  async save(): Promise<void> { validateManifest(this.manifest); await atomicJson(path.join(this.root, 'manifest.json'), this.manifest); }
  async bundle(item: Item, acceptEdits = false): Promise<Bundle> {
    const content = await readFiles(this.folder(item));
    const files = content.files;
    const executable = process.platform === 'win32' ? item.executable.filter(f => files.has(f)) : content.executable;
    if (item.files.some(f => !files.has(f))) throw new Error(`Files missing from ${item.name}. Restore them or remove the item explicitly; deletions are not synchronized automatically.`);
    const hash = digest(files, executable);
    if (acceptEdits && hash !== item.hash) {
      const updated = { ...item, hash, modifiedAt: new Date().toISOString(), files: [...files.keys()].sort(), executable };
      validateBundle({ item: updated, files });
      Object.assign(item, updated);
    }
    const result = { item, files }; validateBundle(result); return result;
  }
  async refresh(): Promise<Bundle[]> {
    const bundles: Bundle[] = [];
    for (const item of this.manifest.items) bundles.push(await this.bundle(item, true));
    await this.save(); return bundles;
  }
  async import(bundle: Bundle, resolve: Resolve, syncMetadata = false): Promise<Item | undefined> {
    validateBundle(bundle);
    const incomingSig = contentSignature(bundle.files);
    let exact = this.manifest.items.find(i =>
      i.kind === bundle.item.kind && i.format === bundle.item.format && sameScope(i.scope, bundle.item.scope, i.kind)
      && i.hash === bundle.item.hash && (!syncMetadata || i.enabled === bundle.item.enabled)
    );
    if (!exact) {
      for (const candidate of this.manifest.items) {
        if (candidate.kind !== bundle.item.kind || candidate.format !== bundle.item.format || !sameScope(candidate.scope, bundle.item.scope, candidate.kind)) continue;
        if (syncMetadata && candidate.enabled !== bundle.item.enabled) continue;
        if (contentSignature((await this.bundle(candidate)).files) === incomingSig) { exact = candidate; break; }
      }
    }
    if (exact) {
      exact.accounts = [...new Set([...exact.accounts, ...bundle.item.accounts])];
      exact.compatible = [...new Set([...exact.compatible, ...bundle.item.compatible])];
      const nextExec = [...new Set([...exact.executable, ...bundle.item.executable])].filter(f => exact!.files.includes(f));
      if (nextExec.length !== exact.executable.length) {
        const existingBundle = await this.bundle(exact);
        exact.executable = nextExec;
        exact.hash = digest(existingBundle.files, nextExec);
      }
      if (exact.kind !== 'memories' && exact.scope === 'manual') exact.scope = 'global';
      await this.save();
      return exact;
    }

    let incoming = { ...bundle.item, accounts: [...bundle.item.accounts], compatible: [...bundle.item.compatible] };
    const existing = this.manifest.items.find(i =>
      sameScope(i.scope, incoming.scope, incoming.kind) && (i.id === incoming.id || (i.kind === incoming.kind && safeName(i.name) === safeName(incoming.name)))
    );
    let replaced: Item | undefined;
    if (existing) {
      const existingBundle = await this.bundle(existing);
      const existingText = existingBundle.item.files.length === 1 ? [...existingBundle.files.values()][0].toString('utf8') : undefined;
      const incomingText = bundle.item.files.length === 1 ? [...bundle.files.values()][0].toString('utf8') : undefined;
      const autoMergeRules = mergeableInstruction(existingBundle.item, existingText)
        && mergeableInstruction(bundle.item, incomingText)
        && (syncMetadata || existing.format === 'shared-instructions' || existing.format !== bundle.item.format);
      if (autoMergeRules) {
        const merged = mergeInstructions([existingBundle, bundle]);
        bundle = merged;
        incoming = { ...merged.item, accounts: [...new Set([...existing.accounts, ...incoming.accounts])] };
        replaced = existing;
      } else {
        const decision = await resolve(existingBundle, bundle);
        if (decision === 'cancel') return undefined;
        if (decision === 'existing') {
          existing.accounts = [...new Set([...existing.accounts, ...incoming.accounts])];
          existing.compatible = [...new Set([...existing.compatible, ...incoming.compatible])];
          await this.save();
          return existing;
        }
        incoming = { ...bundle.item, accounts: [...bundle.item.accounts], compatible: [...bundle.item.compatible] };
        if (decision === 'incoming') {
          replaced = existing;
          incoming.id = existing.id;
          incoming.importedAt = existing.importedAt;
          incoming.accounts = [...new Set([...existing.accounts, ...incoming.accounts])];
          incoming.compatible = [...new Set([...existing.compatible, ...incoming.compatible])];
        } else {
          incoming.id = `${safeName(incoming.id).slice(0, 50)}-${randomUUID().slice(0, 8)}`;
          incoming.name = incoming.id;
          if (incoming.format === 'skill') { bundle = { item: incoming, files: bundle.files }; renameSkill(bundle, incoming.id); incoming = bundle.item; }
        }
      }
    } else if (this.manifest.items.some(i => i.id === incoming.id)) {
      const suffix = incoming.scope === 'project' ? '-project' : `-${randomUUID().slice(0, 8)}`;
      const baseId = `${safeName(incoming.id).slice(0, 70)}${suffix}`;
      incoming.id = this.manifest.items.some(i => i.id === baseId) ? `${safeName(incoming.id).slice(0, 50)}-${randomUUID().slice(0, 8)}` : baseId;
    }

    const folder = this.folder(incoming);
    const stage = path.join(this.root, `.stage-${randomUUID()}`);
    await writeFiles(stage, bundle.files, incoming.executable);
    let backup: string | undefined;
    let placed = false;
    try {
      if (await exists(folder)) {
        backup = path.join(this.backupRoot, `${Date.now()}-${randomUUID()}`, incoming.kind, incoming.id);
        await noLinks(folder); await noLinks(backup);
        await fs.mkdir(path.dirname(backup), { recursive: true }); await fs.rename(folder, backup);
      }
      await fs.mkdir(path.dirname(folder), { recursive: true }); await fs.rename(stage, folder); placed = true;
      const previous = this.manifest.items;
      this.manifest.items = [...previous.filter(i => i !== replaced), incoming];
      try { await this.save(); } catch (e) { this.manifest.items = previous; throw e; }
    } catch (e) {
      if (placed) await fs.rename(folder, path.join(this.root, `.failed-${randomUUID()}`));
      if (backup) await fs.rename(backup, folder);
      throw e;
    }
    return incoming;
  }
  async remove(item: Item): Promise<void> {
    const backup = path.join(this.backupRoot, `${Date.now()}-${randomUUID()}`, item.kind, item.id);
    await noLinks(backup); await fs.mkdir(path.dirname(backup), { recursive: true });
    await noLinks(this.folder(item)); await fs.rename(this.folder(item), backup);
    const previous = this.manifest.items;
    this.manifest.items = previous.filter(i => i.id !== item.id);
    try { await this.save(); } catch (e) { this.manifest.items = previous; await fs.rename(backup, this.folder(item)); throw e; }
  }
  async consolidateInstructions(): Promise<{ merged: Item; removedIds: string[] }[]> {
    const results: { merged: Item; removedIds: string[] }[] = [];
    const order = (f: Item['format']): number => f === 'shared-instructions' ? 0 : f === 'gemini-md' ? 1 : f === 'agents-md' ? 2 : f === 'claude-md' ? 3 : 4;
    for (const scope of ['global', 'project'] as const) {
      const candidates = this.manifest.items
        .filter(i => mergeableInstruction(i) && (i.scope === 'project') === (scope === 'project'))
        .sort((a, b) => order(a.format) - order(b.format));
      const group: { item: Item; bundle: Bundle }[] = [];
      for (const item of candidates) {
        const b = await this.bundle(item, true);
        const text = [...b.files.values()][0].toString('utf8');
        if (mergeableInstruction(item, text)) group.push({ item, bundle: b });
      }
      if (group.length >= 2) {
        const mergedBundle = mergeInstructions(group.map(g => g.bundle));
        const imported = await this.import(mergedBundle, async () => 'incoming', true);
        if (!imported) continue;
        const removedIds: string[] = [];
        for (const { item: old } of group) {
          if (old.id !== imported.id && this.manifest.items.some(i => i.id === old.id)) {
            await this.remove(old);
            removedIds.push(old.id);
          }
        }
        results.push({ merged: imported, removedIds });
      } else if (group.length === 1 && group[0].item.format === 'shared-instructions' && (group[0].item.id !== canonicalInstructionId(group[0].item.scope) || !group[0].item.compatible.includes('chatgpt') || !group[0].item.compatible.includes('claude'))) {
        const old = group[0].item;
        const upgraded = upgradeSingleSharedInstruction(group[0].bundle);
        const imported = await this.import(upgraded, async () => 'incoming', true);
        if (!imported) continue;
        const removedIds: string[] = [];
        if (old.id !== imported.id && this.manifest.items.some(i => i.id === old.id)) {
          await this.remove(old);
          removedIds.push(old.id);
        }
        results.push({ merged: imported, removedIds });
      }
    }
    return results;
  }
  async deduplicateSkills(resolve?: Resolve): Promise<string[]> {
    const removedIds: string[] = [];
    const clones = this.manifest.items.filter(i => i.kind === 'skills' && /^(.+)-[0-9a-f]{8}$/.test(i.id));
    for (const clone of clones) {
      if (!this.manifest.items.some(i => i.id === clone.id)) continue;
      const baseId = /^(.+)-[0-9a-f]{8}$/.exec(clone.id)![1];
      const base = this.manifest.items.find(i => i.kind === 'skills' && i.id === baseId && sameScope(i.scope, clone.scope, 'skills'));
      if (!base) continue;
      const baseBundle = await this.bundle(base, true);
      const cloneBundle = await this.bundle(clone, true);
      const normalizedClone: Bundle = { item: { ...cloneBundle.item }, files: new Map(cloneBundle.files) };
      renameSkill(normalizedClone, base.name);

      if (contentSignature(baseBundle.files) === contentSignature(normalizedClone.files)) {
        base.accounts = [...new Set([...base.accounts, ...clone.accounts])];
        base.compatible = [...new Set([...base.compatible, ...clone.compatible])];
        await this.save();
        await this.remove(clone);
        removedIds.push(clone.id);
        continue;
      }

      const decision = resolve
        ? await resolve(baseBundle, normalizedClone)
        : (Date.parse(clone.modifiedAt) > Date.parse(base.modifiedAt) ? 'incoming' : 'existing');
      if (decision === 'cancel') continue;
      if (decision === 'incoming') {
        await this.import({
          item: {
            ...normalizedClone.item,
            id: base.id,
            name: base.name,
            accounts: [...new Set([...base.accounts, ...clone.accounts])],
            compatible: [...new Set([...base.compatible, ...clone.compatible])]
          },
          files: normalizedClone.files
        }, async () => 'incoming');
      } else {
        base.accounts = [...new Set([...base.accounts, ...clone.accounts])];
        base.compatible = [...new Set([...base.compatible, ...clone.compatible])];
        await this.save();
      }
      await this.remove(clone);
      removedIds.push(clone.id);
    }
    return removedIds;
  }
}
