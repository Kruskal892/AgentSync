import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import { Bundle, Candidate, Item, Manifest, Resolve, kinds, providers } from './model';
import { MAX_BYTES, MAX_FILES, atomicJson, digest, exists, noLinks, readFiles, safeName, safeRelative, validateFile, writeFiles } from './files';

const formats = ['skill', 'agents-md', 'gemini-md', 'shared-instructions', 'codex-rule', 'antigravity-rule', 'workflow', 'codex-agent', 'antigravity-agent', 'memory-text', 'text'];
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
}
export function renameSkill(bundle: Bundle, name: string): void {
  const data = bundle.files.get('SKILL.md')!;
  bundle.files = new Map(bundle.files);
  bundle.files.set('SKILL.md', Buffer.from(data.toString('utf8').replace(/^name:[^\r\n]*/m, `name: ${name}`)));
  bundle.item.hash = digest(bundle.files, bundle.item.executable);
}
export async function fromCandidate(candidate: Candidate, account?: string): Promise<Bundle> {
  const { files, executable } = await readFiles(candidate.path);
  const now = new Date().toISOString();
  const item: Item = { id: safeName(candidate.name), name: candidate.name, kind: candidate.kind, format: candidate.format, provider: candidate.provider, accounts: account ? [account] : [], scope: candidate.scope, importedAt: now, modifiedAt: (await fs.stat(candidate.path)).mtime.toISOString(), hash: digest(files, executable), compatible: candidate.compatible, enabled: true, files: [...files.keys()].sort(), executable };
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
    const exact = this.manifest.items.find(i => i.kind === bundle.item.kind && i.format === bundle.item.format && i.scope === bundle.item.scope && i.hash === bundle.item.hash && (!syncMetadata || i.enabled === bundle.item.enabled));
    if (exact) { exact.accounts = [...new Set([...exact.accounts, ...bundle.item.accounts])]; exact.compatible = [...new Set([...exact.compatible, ...bundle.item.compatible])]; await this.save(); return exact; }
    let incoming = { ...bundle.item, accounts: [...bundle.item.accounts] };
    const existing = this.manifest.items.find(i => i.id === incoming.id || (i.kind === incoming.kind && i.name === incoming.name));
    let replaced: Item | undefined;
    if (existing) {
      const decision = await resolve(await this.bundle(existing), bundle);
      if (decision === 'cancel') return undefined;
      if (decision === 'existing') return existing;
      incoming = { ...bundle.item, accounts: [...bundle.item.accounts] };
      if (decision === 'incoming') { replaced = existing; incoming.id = existing.id; incoming.importedAt = existing.importedAt; incoming.accounts = [...new Set([...existing.accounts, ...incoming.accounts])]; }
      else {
        incoming.id = `${safeName(incoming.id).slice(0, 50)}-${randomUUID().slice(0, 8)}`;
        incoming.name = incoming.id;
        if (incoming.format === 'skill') { bundle = { item: incoming, files: bundle.files }; renameSkill(bundle, incoming.id); incoming = bundle.item; }
      }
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
}
