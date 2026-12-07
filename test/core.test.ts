import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { createHash } from 'node:crypto';
import { scan } from '../src/scanner';
import { Library, fromCandidate, portable, validateManifest } from '../src/library';
import { Candidate, Bundle } from '../src/model';
import { digest, exists, safeRelative, validateFile } from '../src/files';
import { GitHub, Request, Snapshot } from '../src/github';
import { synchronize } from '../src/sync';
import { installBundle, installMergedConfig, activeAntigravityPluginSkills, cleanupInstructionDuplicates, cleanupSkillDuplicates, readInstallation, targetPath } from '../src/installer';
import { accountInput, candidatesForAccount, providerDetails } from '../src/providers';
import { discoveryId, parseDashboardMessage } from '../src/dashboard-model';
import { mergeableInstruction, mergeInstructions } from '../src/instructions';
import { parseCodexConfig } from '../src/mcp';

async function fixture(t: { after(fn: () => Promise<void>): void }): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agentsync-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true })); return root;
}
async function write(root: string, file: string, content = 'instructions'): Promise<string> {
  const target = path.join(root, file); await fs.mkdir(path.dirname(target), { recursive: true }); await fs.writeFile(target, content); return target;
}
async function skill(root: string, name = 'review', content = 'Review carefully.'): Promise<Candidate> {
  const folder = path.join(root, name);
  await write(folder, 'SKILL.md', `---\nname: ${name}\ndescription: Review code\n---\n${content}\n`);
  await write(folder, 'scripts/check.js', 'console.log("example only");');
  await write(folder, 'assets/template.md', '# Template');
  return { name, path: folder, kind: 'skills', format: 'skill', provider: 'codex', compatible: ['codex', 'antigravity', 'chatgpt'], scope: 'global' };
}
test('scanner finds documented global/project paths and never scans account sessions', async t => {
  const root = await fixture(t); const home = path.join(root, 'home'); const workspace = path.join(root, 'repo');
  await skill(path.join(home, '.agents/skills'));
  await skill(path.join(home, '.codex/skills'), 'legacy');
  await skill(path.join(home, '.gemini/config/skills'), 'gemini');
  await skill(path.join(workspace, '.agents/skills'), 'project');
  await write(workspace, 'AGENTS.md'); await write(workspace, '.git/HEAD', 'ref: refs/heads/main');
  await write(home, '.codex/rules/default.rules', 'prefix_rule(pattern=["echo"], decision="prompt")');
  await write(home, '.gemini/config/rules/style.md', '---\ntrigger: always_on\n---\nUse clear names');
  await write(home, '.gemini/config/workflows/review.md');
  await write(home, '.codex/agents/helper.toml', 'name="helper"');
  const secret = await write(home, '.codex/auth.json', '{"never":"import"}');
  await write(home, '.codex/sessions/private/SKILL.md', 'never import this');
  const before = await fs.readFile(secret);
  const result = await scan({ home, workspaces: [workspace] });
  assert.equal(result.warnings.length, 0);
  assert.equal(result.items.length, 9);
  assert.ok(result.items.some(c => c.name === 'project' && c.scope === 'project'));
  assert.ok(!result.items.some(c => /auth|sessions/.test(c.path)));
  assert.deepEqual(await fs.readFile(secret), before);
});
test('scanner deduplicates overlapping roots and supports manually added skill folders', async t => {
  const root = await fixture(t); const candidate = await skill(root);
  const result = await scan({ home: path.join(root, 'home'), workspaces: [], extra: [root, candidate.path, root] });
  assert.equal(result.items.length, 1);
});
test('library persists complete skills, deduplicates account imports, and strips local metadata remotely', async t => {
  const root = await fixture(t); const candidate = await skill(path.join(root, 'source'));
  const library = new Library(path.join(root, 'library'), path.join(root, 'backups')); await library.load();
  const first = await library.import(await fromCandidate(candidate, 'Account A'), async () => assert.fail('no conflict expected'));
  await library.import(await fromCandidate(candidate, 'Account B'), async () => assert.fail('identical content'));
  assert.equal(library.manifest.items.length, 1); assert.deepEqual(first?.accounts, ['Account A', 'Account B']);
  assert.equal((await library.bundle(first!)).files.size, 3);
  const reloaded = new Library(library.root, library.backupRoot); await reloaded.load();
  assert.equal(reloaded.manifest.items[0].hash, first!.hash);
  assert.deepEqual(portable(reloaded.manifest).items[0].accounts, []);
  assert.ok(!JSON.stringify(portable(reloaded.manifest)).includes(candidate.path));
});
test('name conflicts preserve existing, support both, and back up approved replacements', async t => {
  const root = await fixture(t); const library = new Library(path.join(root, 'library'), path.join(root, 'backups')); await library.load();
  const a = await fromCandidate(await skill(path.join(root, 'a')));
  const b = await fromCandidate(await skill(path.join(root, 'b'), 'review', 'Different instructions.'));
  await library.import(a, async () => 'cancel');
  await library.import(b, async () => 'existing'); assert.equal(library.manifest.items[0].hash, a.item.hash);
  await library.import(b, async () => 'both'); assert.equal(library.manifest.items.length, 2);
  assert.notEqual(library.manifest.items[0].id, library.manifest.items[1].id);
  const renamed = library.manifest.items[1];
  assert.match((await library.bundle(renamed)).files.get('SKILL.md')!.toString(), new RegExp(`name: ${renamed.id}\\n`));
  await library.import({ ...b, item: { ...b.item, hash: a.item.hash }, files: a.files }, async () => 'cancel');
  const c = await fromCandidate(await skill(path.join(root, 'c'), 'review', 'Third version.'));
  await library.import(c, async () => 'incoming');
  assert.ok((await fs.readdir(library.backupRoot)).length > 0);
  assert.equal(library.manifest.items.find(i => i.id === a.item.id)?.hash, c.item.hash);
});
test('missing source files never delete library items; missing canonical files stop synchronization', async t => {
  const root = await fixture(t); const candidate = await skill(path.join(root, 'source')); const bundle = await fromCandidate(candidate);
  const library = new Library(path.join(root, 'library'), path.join(root, 'backup')); await library.load();
  await library.import(bundle, async () => 'incoming');
  await fs.rm(candidate.path, { recursive: true }); assert.equal((await library.refresh()).length, 1);
  await fs.unlink(path.join(library.folder(library.manifest.items[0]), 'SKILL.md'));
  await assert.rejects(() => library.refresh(), /Files missing/);
});
test('path traversal, Windows aliases, links, credentials and hash tampering are rejected', async t => {
  for (const name of ['../auth.json', '/root', 'a\\b', 'a/../b', 'a:stream', 'con', 'NUL.txt', 'a./x']) assert.equal(safeRelative(name), false, name);
  assert.throws(() => validateFile('.env', Buffer.from('secret')), /unsafe/);
  assert.throws(() => validateFile('safe.md', Buffer.from('ghp_' + 'a'.repeat(36))), /credential/);
  const root = await fixture(t); const candidate = await skill(root); const bundle = await fromCandidate(candidate);
  const library = new Library(path.join(root, 'library'), path.join(root, 'backup')); await library.load();
  await assert.rejects(() => library.import({ ...bundle, item: { ...bundle.item, hash: '0'.repeat(64) } }, async () => 'incoming'), /hash/);
  assert.throws(() => validateManifest({ version: 1, items: [{ ...bundle.item, id: '..' }] }), /unsafe/);
  const linked = path.join(root, 'link');
  await fs.symlink(candidate.path, linked, 'junction');
  await assert.rejects(() => fromCandidate({ ...candidate, path: linked }), /links/);
  await write(candidate.path, '.env', 'secret');
  await assert.rejects(() => fromCandidate(candidate), /unsafe/);
});
test('installer copies skill assets, asks before unmanaged/edited replacements, and preserves backups', async t => {
  const root = await fixture(t); const bundle = await fromCandidate(await skill(path.join(root, 'source')));
  const target = path.join(root, 'installed/review'); const backupRoot = path.join(root, 'backups');
  const record = await installBundle({ bundle, target, backupRoot, approve: async () => assert.fail('new install') });
  assert.ok(record); assert.ok(await exists(path.join(target, 'assets/template.md')));
  await write(target, 'SKILL.md', 'Local edit');
  let prompts = 0;
  const denied = await installBundle({ bundle, target, backupRoot, record, approve: async () => { prompts++; return false; } });
  assert.equal(denied, undefined); assert.equal(prompts, 1); assert.equal(await fs.readFile(path.join(target, 'SKILL.md'), 'utf8'), 'Local edit');
  await installBundle({ bundle, target, backupRoot, record, approve: async () => true });
  assert.equal(await fs.readFile(path.join(target, 'SKILL.md'), 'utf8'), bundle.files.get('SKILL.md')!.toString());
  assert.ok((await fs.readdir(backupRoot)).length);
});
test('managed updates do not prompt unless local content changed', async t => {
  const root = await fixture(t); const candidate = await skill(path.join(root, 'source'));
  const first = await fromCandidate(candidate); const target = path.join(root, 'target'); const backupRoot = path.join(root, 'backups');
  const record = await installBundle({ bundle: first, target, backupRoot, approve: async () => false });
  await write(candidate.path, 'assets/new.md', 'New asset'); const next = await fromCandidate(candidate);
  await installBundle({ bundle: next, target, backupRoot, record, approve: async () => assert.fail('managed update should not prompt') });
  assert.equal(await fs.readFile(path.join(target, 'assets/new.md'), 'utf8'), 'New asset');
});
test('install mapping preserves project scope and provider compatibility', async t => {
  const root = await fixture(t); const bundle = await fromCandidate(await skill(root));
  const paths = { home: root, codexHome: path.join(root, '.codex'), codexSkills: path.join(root, '.agents/skills'), antigravityHome: path.join(root, '.gemini/config') };
  assert.equal(targetPath(bundle, 'codex', paths), path.join(paths.codexSkills, bundle.item.id));
  assert.equal(targetPath(bundle, 'chatgpt', paths), undefined);
  bundle.item.scope = 'project'; assert.equal(targetPath(bundle, 'codex', paths), undefined);
  assert.equal(targetPath(bundle, 'codex', { ...paths, workspace: path.join(root, 'repo') }), path.join(root, 'repo/.agents/skills/review'));
});

function mockGitHub(bundle: Bundle): { github: GitHub; calls: { method: string; endpoint: string; body: unknown }[]; setHead: (sha: string) => void } {
  let head = 'original'; const calls: { method: string; endpoint: string; body: unknown }[] = [];
  const manifest = { version: 1, items: [bundle.item] };
  const blobs = new Map<string, Buffer>([['manifest', Buffer.from(JSON.stringify(manifest))]]);
  const entries = [{ path: 'manifest.json', type: 'blob', mode: '100644', sha: 'manifest', size: blobs.get('manifest')!.length }];
  let i = 0;
  for (const [file, data] of bundle.files) { const sha = `file-${i++}`; blobs.set(sha, data); entries.push({ path: `${bundle.item.kind}/${bundle.item.id}/${file}`, type: 'blob', mode: bundle.item.executable.includes(file) ? '100755' : '100644', sha, size: data.length }); }
  const request: Request = async <T>(method: string, endpoint: string, body?: unknown): Promise<T> => {
    calls.push({ method, endpoint, body }); let value: unknown;
    if (method === 'GET' && endpoint === '/repos/me/library') value = { full_name: 'me/library', private: true, default_branch: 'main' };
    else if (method === 'GET' && endpoint.includes('/git/ref/')) value = { object: { sha: head } };
    else if (method === 'GET' && endpoint.includes('/git/commits/')) value = { tree: { sha: 'tree-old' } };
    else if (method === 'GET' && endpoint.includes('/git/trees/')) value = { tree: entries, truncated: false };
    else if (method === 'GET' && endpoint.includes('/git/blobs/')) { const data = blobs.get(endpoint.split('/').pop()!)!; value = { content: data.toString('base64'), encoding: 'base64', size: data.length }; }
    else if (method === 'POST' && endpoint.endsWith('/git/blobs')) value = { sha: `new-${calls.length}` };
    else if (method === 'POST' && endpoint.endsWith('/git/trees')) value = { sha: 'tree-new' };
    else if (method === 'POST' && endpoint.endsWith('/git/commits')) value = { sha: 'commit-new' };
    else if (method === 'PATCH') value = {};
    else throw new Error(`Unexpected mock API request: ${method} ${endpoint}`);
    return value as T;
  };
  return { github: new GitHub(request), calls, setHead: value => { head = value; } };
}
test('GitHub downloads validated full bundles and commits without force pushing', async t => {
  const root = await fixture(t); const bundle = await fromCandidate(await skill(root)); const mock = mockGitHub(bundle);
  const snapshot = await mock.github.read('me/library');
  assert.equal(snapshot.bundles[0].item.hash, bundle.item.hash); assert.equal(snapshot.bundles[0].files.size, 3);
  await mock.github.push('me/library', snapshot, [bundle]);
  assert.deepEqual(mock.calls.find(c => c.method === 'PATCH')?.body, { sha: 'commit-new', force: false });
  assert.deepEqual((mock.calls.find(c => c.endpoint.endsWith('/git/commits') && c.method === 'POST')?.body as { parents: string[] }).parents, ['original']);
});
test('GitHub refuses to write when remote changed since download', async t => {
  const root = await fixture(t); const bundle = await fromCandidate(await skill(root)); const mock = mockGitHub(bundle);
  const snapshot = await mock.github.read('me/library'); mock.setHead('changed');
  await assert.rejects(() => mock.github.push('me/library', snapshot, [bundle]), /Remote changed/);
  assert.ok(!mock.calls.some(c => c.method === 'POST' || c.method === 'PATCH'));
});
test('sync merges remote content locally, asks approval, and never uploads when cancelled', async t => {
  const root = await fixture(t); const bundle = await fromCandidate(await skill(path.join(root, 'source'))); const mock = mockGitHub(bundle);
  const library = new Library(path.join(root, 'library'), path.join(root, 'backups')); await library.load();
  const result = await synchronize({ library, github: mock.github, repository: 'me/library', resolve: async () => 'incoming', approve: async bundles => { assert.equal(bundles.length, 1); return false; } });
  assert.equal(result.uploaded, false); assert.equal(library.manifest.items.length, 1);
  assert.ok(!mock.calls.some(c => c.method === 'POST' || c.method === 'PATCH'));
});
test('offline synchronization leaves the canonical collection intact', async t => {
  const root = await fixture(t); const library = new Library(path.join(root, 'library'), path.join(root, 'backup')); await library.load();
  const bundle = await fromCandidate(await skill(path.join(root, 'source'))); await library.import(bundle, async () => 'incoming');
  const offline = new GitHub(async () => { throw new Error('offline'); });
  await assert.rejects(() => synchronize({ library, github: offline, repository: 'me/library', resolve: async () => 'incoming', approve: async () => true }), /offline/);
  assert.equal((await library.bundle(library.manifest.items[0])).item.hash, bundle.item.hash);
});
test('explicit library removal is backed up and generates remote deletions only for previously managed files', async t => {
  const root = await fixture(t); const bundle = await fromCandidate(await skill(path.join(root, 'source'))); const mock = mockGitHub(bundle);
  const snapshot: Snapshot = await mock.github.read('me/library');
  await mock.github.push('me/library', snapshot, []);
  const tree = mock.calls.find(c => c.endpoint.endsWith('/git/trees') && c.method === 'POST')?.body as { tree: { path: string; sha: string | null }[] };
  assert.equal(tree.tree.filter(e => e.sha === null).length, 3);
  assert.ok(tree.tree.every(e => e.path.startsWith('skills/') || e.path === 'manifest.json'));
  assert.notEqual(digest(bundle.files), '');
  const library = new Library(path.join(root, 'library'), path.join(root, 'backups')); await library.load();
  const item = await library.import(bundle, async () => 'incoming'); await library.remove(item!);
  assert.equal(library.manifest.items.length, 0);
  assert.ok((await fs.readdir(library.backupRoot)).length > 0);
});
test('remote enabled-state changes require a choice even when bytes are identical', async t => {
  const root = await fixture(t); const bundle = await fromCandidate(await skill(path.join(root, 'source')));
  const library = new Library(path.join(root, 'library'), path.join(root, 'backups')); await library.load();
  await library.import(bundle, async () => 'incoming');
  const disabled = { ...bundle, item: { ...bundle.item, enabled: false } };
  let prompts = 0;
  await library.import(disabled, async () => { prompts++; return 'incoming'; }, true);
  assert.equal(prompts, 1); assert.equal(library.manifest.items[0].enabled, false);
});
test('manual merge uses the edited bundle metadata and files', async t => {
  const root = await fixture(t); const library = new Library(path.join(root, 'library'), path.join(root, 'backups')); await library.load();
  const bundle = await fromCandidate(await skill(path.join(root, 'a'))); await library.import(bundle, async () => 'incoming');
  const incoming = await fromCandidate(await skill(path.join(root, 'b'), 'review', 'Incoming changes'));
  const merged = await fromCandidate(await skill(path.join(root, 'merged'), 'review', 'Merged changes'));
  await library.import(incoming, async (_existing, editable) => { editable.files = merged.files; editable.item = merged.item; return 'incoming'; });
  assert.equal(library.manifest.items[0].hash, merged.item.hash);
  assert.equal((await library.bundle(library.manifest.items[0])).files.get('SKILL.md')!.toString(), merged.files.get('SKILL.md')!.toString());
});
test('library manifest write failure restores the original configuration', async t => {
  const root = await fixture(t); const library = new Library(path.join(root, 'library'), path.join(root, 'backup')); await library.load();
  const a = await fromCandidate(await skill(path.join(root, 'a'))); const b = await fromCandidate(await skill(path.join(root, 'b'), 'review', 'Updated'));
  await library.import(a, async () => 'incoming');
  library.save = async () => { throw new Error('simulated disk failure'); };
  await assert.rejects(() => library.import(b, async () => 'incoming'), /disk failure/);
  assert.equal((await library.bundle(library.manifest.items[0])).item.hash, a.item.hash);
});
test('Windows restore preserves remote executable metadata without requiring POSIX bits', async t => {
  if (process.platform !== 'win32') return;
  const root = await fixture(t); const bundle = await fromCandidate(await skill(path.join(root, 'source')));
  bundle.item.executable = ['scripts/check.js']; bundle.item.hash = digest(bundle.files, bundle.item.executable);
  const library = new Library(path.join(root, 'library'), path.join(root, 'backup')); await library.load();
  await library.import(bundle, async () => 'incoming');
  assert.equal((await library.refresh())[0].item.hash, bundle.item.hash);
  const record = await installBundle({ bundle, target: path.join(root, 'installed'), backupRoot: path.join(root, 'install-backups'), approve: async () => assert.fail('new file') });
  assert.ok(record);
  await installBundle({ bundle, target: record.target, backupRoot: path.join(root, 'install-backups'), record, approve: async () => assert.fail('same content') });
});
test('unchanged uploads perform no blob writes or ref updates', async t => {
  const root = await fixture(t); const bundle = await fromCandidate(await skill(root)); const mock = mockGitHub(bundle);
  const snapshot = await mock.github.read('me/library');
  const manifestData = Buffer.from(JSON.stringify(portable({ version: 1, items: [bundle.item] }), null, 2) + '\n');
  for (const entry of snapshot.entries) {
    const data = entry.path === 'manifest.json' ? manifestData : bundle.files.get(entry.path.split('/').slice(2).join('/'))!;
    entry.sha = createHash('sha1').update(`blob ${data.length}\0`).update(data).digest('hex');
  }
  assert.equal(await mock.github.push('me/library', snapshot, [bundle]), snapshot.sha);
  assert.ok(!mock.calls.some(c => c.method === 'POST' || c.method === 'PATCH'));
});
test('public repositories and truncated remote snapshots are rejected before importing', async t => {
  const root = await fixture(t); const bundle = await fromCandidate(await skill(root)); const mock = mockGitHub(bundle);
  const publicRepository = new GitHub(async <T>() => ({ private: false, full_name: 'me/library', default_branch: 'main' }) as T);
  await assert.rejects(() => publicRepository.read('me/library'), /private repositories/);
  const truncated = new GitHub(async <T>(method: string, endpoint: string, body?: unknown): Promise<T> => endpoint.includes('/git/trees/') ? { truncated: true, tree: [] } as T : mock.github.request<T>(method, endpoint, body));
  await assert.rejects(() => truncated.read('me/library'), /too large/);
});
test('remote credentials and symbolic links are rejected', async t => {
  const root = await fixture(t); const bundle = await fromCandidate(await skill(root));
  bundle.files.set('assets/template.md', Buffer.from('API_KEY="' + 'a'.repeat(30) + '"'));
  bundle.item.hash = digest(bundle.files, bundle.item.executable);
  await assert.rejects(() => mockGitHub(bundle).github.read('me/library'), /credential/);
  const clean = await fromCandidate(await skill(path.join(root, 'clean'))); const mock = mockGitHub(clean);
  const linked = new GitHub(async <T>(method: string, endpoint: string, body?: unknown): Promise<T> => {
    const result = await mock.github.request<T>(method, endpoint, body);
    if (endpoint.includes('/git/trees/')) { const tree = result as { tree: { mode: string; path: string }[] }; tree.tree.find(e => e.path.endsWith('SKILL.md'))!.mode = '120000'; }
    return result;
  });
  await assert.rejects(() => linked.read('me/library'), /Unsafe remote entry|mode mismatch/);
});
test('an explicitly archived item is not resurrected while preparing an approved upload', async t => {
  const root = await fixture(t); const bundle = await fromCandidate(await skill(path.join(root, 'source'))); const mock = mockGitHub(bundle);
  const library = new Library(path.join(root, 'library'), path.join(root, 'backup')); await library.load();
  const result = await synchronize({ library, github: mock.github, repository: 'me/library', removed: [bundle.item.id], resolve: async () => assert.fail('archived items are skipped'), approve: async items => { assert.equal(items.length, 0); return true; } });
  assert.equal(result.uploaded, true); assert.equal(library.manifest.items.length, 0);
});
test('managed installation edits can be imported on a restored machine without source mappings', async t => {
  const root = await fixture(t); const bundle = await fromCandidate(await skill(path.join(root, 'source')));
  const target = path.join(root, 'installed');
  const record = await installBundle({ bundle, target, backupRoot: path.join(root, 'backups'), approve: async () => true });
  assert.equal((await readInstallation(bundle.item, record!))?.changed, false);
  await write(target, 'assets/template.md', 'Edited on another machine');
  const changed = await readInstallation(bundle.item, record!);
  assert.equal(changed?.changed, true); assert.notEqual(changed?.bundle.item.hash, bundle.item.hash);
  assert.equal(changed?.bundle.files.get('assets/template.md')!.toString(), 'Edited on another machine');
  await fs.unlink(path.join(target, 'assets/template.md'));
  await assert.rejects(() => readInstallation(bundle.item, record!), /missing files/);
});
test('managed single-file edits preserve the canonical filename after provider deployment', async t => {
  const root = await fixture(t); const file = await write(root, 'original.rules', 'prefix_rule(pattern=["echo"], decision="prompt")');
  const bundle = await fromCandidate({ name: 'policy', path: file, provider: 'codex', kind: 'rules', format: 'codex-rule', compatible: ['codex'], scope: 'global' });
  const target = path.join(root, 'installed/policy.rules');
  const record = await installBundle({ bundle, target, backupRoot: path.join(root, 'backups'), approve: async () => true });
  assert.equal((await readInstallation(bundle.item, record!))?.changed, false);
  await fs.writeFile(target, 'prefix_rule(pattern=["echo"], decision="forbidden")');
  const changed = await readInstallation(bundle.item, record!);
  assert.equal(changed?.changed, true); assert.deepEqual(changed?.bundle.item.files, ['original.rules']);
});
test('dashboard permits only known actions and validated source/item selections', () => {
  assert.equal(parseDashboardMessage({ action: 'sync' }).action, 'sync');
  assert.equal(parseDashboardMessage({ action: 'addAccount', provider: 'codex', label: 'Personal' }).label, 'Personal');
  const id = discoveryId('C:/skills/review');
  assert.equal(id, discoveryId('C:/skills/review')); assert.notEqual(id, discoveryId('C:/skills/other'));
  assert.deepEqual(parseDashboardMessage({ action: 'importSelection', ids: [id] }).ids, [id]);
  for (const value of [null, [], { action: 'workbench.action.terminal.new' }, { action: 'signIn', accountId: '../auth.json' }, { action: 'importSelection', ids: ['C:/auth.json'] }, { action: 'autoSync', enabled: 'yes' }, { action: 'addAccount', provider: 'github', label: 'Account' }]) assert.throws(() => parseDashboardMessage(value));
});
test('account nicknames validate at the boundary and never imply authentication', () => {
  assert.deepEqual(accountInput({ provider: 'chatgpt', label: ' Work ' }), { provider: 'chatgpt', label: 'Work' });
  for (const value of [{ provider: 'codex', label: '' }, { provider: 'codex', label: 'a'.repeat(101) }, { provider: 'codex', label: 'bad\nlabel' }, { provider: 'unknown', label: 'Name' }]) assert.throws(() => accountInput(value));
  assert.equal(providerDetails.codex.signInCommand, 'chatgpt.openSidebar');
  assert.equal(providerDetails.antigravity.signInCommand, 'antigravity.signIn');
  assert.equal(providerDetails.chatgpt.signInCommand, undefined);
});
test('account source folders include their descendants but not similar sibling paths', async t => {
  const root = await fixture(t); const own = await skill(path.join(root, 'work')); const sibling = await skill(path.join(root, 'work-other'));
  const account = { id: 'work', provider: 'codex' as const, label: 'Work', status: 'manual' as const, itemIds: [], directories: [path.join(root, 'work')] };
  assert.deepEqual(candidatesForAccount([own, sibling], account).map(c => c.path), [own.path]);
  assert.equal(candidatesForAccount([own, sibling], { ...account, directories: [] }).length, 2);
});
test('reviewed memory text is portable and restored as archive-only content', async t => {
  const root = await fixture(t); const file = await write(root, 'reviewed-memory.md', 'I prefer concise explanations.');
  const bundle = await fromCandidate({ name: 'Reviewed preferences', path: file, kind: 'memories', format: 'memory-text', provider: 'chatgpt', compatible: [], scope: 'manual' }, 'personal');
  const library = new Library(path.join(root, 'library'), path.join(root, 'backups')); await library.load();
  await library.import(bundle, async () => 'incoming');
  const mock = mockGitHub(bundle); const snapshot = await mock.github.read('me/library');
  assert.equal(snapshot.bundles[0].item.kind, 'memories');
  const restored = new Library(path.join(root, 'restored'), path.join(root, 'restored-backups')); await restored.load();
  await restored.import(snapshot.bundles[0], async () => 'incoming');
  assert.equal((await restored.bundle(restored.manifest.items[0])).files.get('reviewed-memory.md')!.toString(), 'I prefer concise explanations.');
  const paths = { home: root, codexHome: path.join(root, '.codex'), codexSkills: path.join(root, '.agents/skills'), antigravityHome: path.join(root, '.gemini/config') };
  assert.equal(targetPath(bundle, 'codex', paths), undefined); assert.equal(targetPath(bundle, 'antigravity', paths), undefined);
  assert.throws(() => validateManifest({ version: 1, items: [{ ...bundle.item, compatible: ['codex'] }] }), /archive-only/);
  assert.throws(() => validateManifest({ version: 1, items: [{ ...bundle.item, kind: 'instructions' }] }), /archive-only/);
  assert.deepEqual(portable(library.manifest).items[0].accounts, []);
  const binary = Buffer.from([0xff, 0xfe, 0x00]);
  const files = new Map([['reviewed-memory.md', binary]]);
  await assert.rejects(() => library.import({ item: { ...bundle.item, hash: digest(files) }, files }, async () => 'incoming'), /UTF-8 text/);
});
async function instruction(root: string, filename: string, content: string, scope: Candidate['scope'] = 'project'): Promise<Bundle> {
  return fromCandidate({ name: path.basename(filename, '.md'), kind: 'instructions', format: filename === 'GEMINI.md' ? 'gemini-md' : 'agents-md', provider: filename === 'GEMINI.md' ? 'antigravity' : 'codex', compatible: filename === 'GEMINI.md' ? ['antigravity'] : ['codex', 'antigravity'], scope, path: await write(root, filename, content) });
}
test('instruction merging preserves differing documents, deduplicates shared sections, and replaces old items', async t => {
  const root = await fixture(t);
  const agentsText = '# Rules\r\n\r\n- Keep this common rule\r\n- Use npm\r\n```ts\r\nconst value = 1;\r\n```';
  const geminiText = '# Rules\n\n- Keep this common rule\n- Use yarn\n\n## Another section\nPreserve my spacing.\n';
  const agents = await instruction(path.join(root, 'a'), 'AGENTS.md', agentsText);
  const gemini = await instruction(path.join(root, 'g'), 'GEMINI.md', geminiText);
  const merged = mergeInstructions([agents, gemini]); const text = merged.files.get('AGENTS.md')!.toString();
  assert.ok(text.includes(agentsText)); assert.ok(text.includes(geminiText));
  assert.ok(!/<!-- Source:/.test(text));
  assert.equal(merged.item.enabled, true); assert.equal(merged.item.id, 'shared-instructions-project');
  assert.equal(merged.item.format, 'shared-instructions');
  assert.deepEqual(merged.item.compatible, ['codex', 'antigravity', 'claude', 'chatgpt']);
  assert.equal(agents.files.get('AGENTS.md')!.toString(), agentsText); assert.equal(gemini.files.get('GEMINI.md')!.toString(), geminiText);
  assert.equal(await fs.readFile(path.join(root, 'a/AGENTS.md'), 'utf8'), agentsText);
  assert.equal(await fs.readFile(path.join(root, 'g/GEMINI.md'), 'utf8'), geminiText);
  const library = new Library(path.join(root, 'library'), path.join(root, 'backups')); await library.load();
  await library.import(agents, async () => 'incoming'); await library.import(gemini, async () => 'incoming');
  const consolidated = await library.consolidateInstructions();
  assert.equal(consolidated.length, 1);
  assert.equal(library.manifest.items.length, 1);
  assert.equal(library.manifest.items[0].id, 'shared-instructions-project');
  assert.equal(library.manifest.items[0].enabled, true);
});
test('instruction merging rejects mixed scopes, override files, non-instruction formats and invalid text', async t => {
  const root = await fixture(t); const agents = await instruction(root, 'AGENTS.md', 'Original rules');
  const global = await instruction(root, 'GEMINI.md', 'Global rules', 'global');
  assert.throws(() => mergeInstructions([agents, global]), /same scope/);
  assert.throws(() => mergeInstructions([agents]), /at least two/);
  const override = await instruction(root, 'AGENTS.override.md', 'Override');
  assert.equal(mergeableInstruction(override.item), false);
  assert.throws(() => mergeInstructions([agents, override]), /Override/);
  const binary = await instruction(path.join(root, 'binary'), 'GEMINI.md', 'placeholder');
  binary.files.set('GEMINI.md', Buffer.from([0xff, 0])); binary.item.hash = digest(binary.files);
  assert.throws(() => mergeInstructions([agents, binary]), /UTF-8/);
});
test('identical whole instruction documents and identical sections occur once', async t => {
  const root = await fixture(t); const text = '# Rules\nKeep everything.\n';
  const a = await instruction(root, 'AGENTS.md', text); const b = await instruction(root, 'GEMINI.md', text);
  const merged = mergeInstructions([a, b]); assert.equal(merged.files.get('AGENTS.md')!.toString().split(text.trim()).length - 1, 1);
  const a2 = await instruction(path.join(root, 's1'), 'AGENTS.md', '# Shared\nSame rule.\n\n# Codex Only\nUse npm.\n');
  const b2 = await instruction(path.join(root, 's2'), 'GEMINI.md', '# Shared\nSame rule.\n\n# Gemini Only\nUse yarn.\n');
  const merged2 = mergeInstructions([a2, b2]);
  const text2 = merged2.files.get('AGENTS.md')!.toString();
  assert.equal(text2.split('# Shared').length - 1, 1);
  assert.ok(text2.includes('# Codex Only')); assert.ok(text2.includes('# Gemini Only'));
});
test('shared instruction content installs under both provider filenames and cleans redundant global AGENTS.md', async t => {
  const root = await fixture(t); const agentsText = '# Original AGENTS\nKeep this.'; const geminiText = '# Original GEMINI\nKeep that.';
  const agents = await instruction(path.join(root, 'source'), 'AGENTS.md', agentsText, 'global'); const gemini = await instruction(path.join(root, 'source'), 'GEMINI.md', geminiText, 'global');
  const bundle = mergeInstructions([agents, gemini]);
  assert.equal(bundle.item.id, 'shared-instructions'); assert.equal(bundle.item.enabled, true);
  const paths = { home: root, codexHome: path.join(root, '.codex'), codexSkills: path.join(root, '.agents/skills'), antigravityHome: path.join(root, '.gemini/config') };
  const a = targetPath(bundle, 'codex', paths)!; const g = targetPath(bundle, 'antigravity', paths)!;
  assert.equal(a, path.join(paths.codexHome, 'AGENTS.md')); assert.equal(g, path.join(root, '.gemini/GEMINI.md'));
  await write(paths.codexHome, 'AGENTS.md', agentsText);
  await write(path.join(root, '.gemini'), 'GEMINI.md', geminiText);
  await write(path.join(root, '.gemini'), 'AGENTS.md', agentsText);
  const backupRoot = path.join(root, 'backups'); let approvals = 0;
  await installBundle({ bundle, target: a, backupRoot, approve: async () => false }); assert.equal(await fs.readFile(a, 'utf8'), agentsText);
  for (const target of [a, g]) await installBundle({ bundle, target, backupRoot, approve: async () => { approvals++; return true; } });
  await cleanupInstructionDuplicates(bundle, 'antigravity', paths, g, backupRoot);
  assert.equal(approvals, 2); assert.equal(await fs.readFile(a, 'utf8'), await fs.readFile(g, 'utf8'));
  assert.equal(await exists(path.join(root, '.gemini/AGENTS.md')), false);
  assert.ok((await fs.readdir(backupRoot)).length >= 3);
});
test('skills deduplicate across CRLF/LF, executable bits, manual/global scopes, and collapse -8hex clones', async t => {
  const root = await fixture(t);
  const library = new Library(path.join(root, 'library'), path.join(root, 'backups')); await library.load();
  const c1 = await skill(path.join(root, 'win'), 'review', 'Line one.\nLine two.');
  const b1 = await fromCandidate(c1, 'Account A');
  await library.import(b1, async () => assert.fail('first import'));

  const c2 = await skill(path.join(root, 'posix'), 'review', 'Line one.\r\nLine two.');
  c2.provider = 'antigravity'; c2.scope = 'manual';
  const b2 = await fromCandidate(c2, 'Account B');
  b2.item.executable = ['scripts/check.js']; b2.item.hash = digest(b2.files, b2.item.executable);
  await library.import(b2, async () => assert.fail('CRLF/executable/manual should deduplicate'));
  assert.equal(library.manifest.items.length, 1);
  assert.deepEqual(library.manifest.items[0].accounts, ['Account A', 'Account B']);
  assert.equal(library.manifest.items[0].scope, 'global');

  const c3 = await skill(path.join(root, 'diff'), 'review', 'Slightly different.');
  const b3 = await fromCandidate(c3, 'Account C');
  await library.import(b3, async () => 'existing');
  assert.equal(library.manifest.items.length, 1);
  assert.ok(library.manifest.items[0].accounts.includes('Account C'));

  // Simulate legacy -8hex clone created by Keep both and collapse it.
  await library.import(b3, async () => 'both');
  assert.equal(library.manifest.items.length, 2);
  const removed = await library.deduplicateSkills(async () => 'existing');
  assert.equal(removed.length, 1);
  assert.equal(library.manifest.items.length, 1);
});
test('active Antigravity plugin skills are detected and legacy duplicate skill folders are cleaned', async t => {
  const root = await fixture(t);
  const paths = { home: root, codexHome: path.join(root, '.codex'), codexSkills: path.join(root, '.agents/skills'), antigravityHome: path.join(root, '.gemini/config') };
  await write(path.join(paths.antigravityHome, 'plugins/ponytail/skills/ponytail'), 'SKILL.md', '---\nname: ponytail\ndescription: Minimalism\n---\nBody\n');
  await write(path.join(paths.antigravityHome, 'plugins/disabled-plugin/skills/disabled-skill'), 'SKILL.md', '---\nname: disabled-skill\ndescription: Off\n---\nBody\n');
  await write(paths.antigravityHome, 'config.json', JSON.stringify({ plugins: { 'disabled-plugin': { enabled: false } } }));
  const pluginSkills = await activeAntigravityPluginSkills(paths, false);
  assert.ok(pluginSkills.has('ponytail'));
  assert.ok(!pluginSkills.has('disabled-skill'));

  const legacyDir = path.join(paths.codexHome, 'skills/review');
  await write(legacyDir, 'SKILL.md', 'legacy');
  const backupRoot = path.join(root, 'backups');
  await cleanupSkillDuplicates('review', 'codex', false, paths, path.join(paths.codexSkills, 'review'), backupRoot);
  assert.equal(await exists(legacyDir), false);
  assert.ok((await fs.readdir(backupRoot)).length > 0);
});
test('MCP servers and portable settings scan, deduplicate across Codex/Antigravity, redact secrets, and preserve projects', async t => {
  const root = await fixture(t);
  const home = path.join(root, 'home');
  const agyMcp = path.join(home, '.gemini/config/mcp_config.json');
  const codexToml = path.join(home, '.codex/config.toml');
  await write(path.dirname(agyMcp), 'mcp_config.json', JSON.stringify({
    mcpServers: {
      context7: { command: 'npx', args: ['-y', '@upstash/context7-mcp'], env: { API_KEY: 'sk-proj-' + 'a'.repeat(30) } }
    }
  }));
  await write(path.dirname(codexToml), 'config.toml', [
    'model = "gpt-5.3-codex"',
    'sandbox_mode = "workspace-write"',
    '',
    '[features]',
    'web_search = true',
    '',
    '[projects."D:\\\\Work\\\\app"]',
    'trust_level = "trusted"',
    '',
    '[mcp_servers.context7]',
    'command = "npx"',
    'args = ["-y", "@upstash/context7-mcp"]',
    'env = { API_KEY = "sk-proj-' + 'a'.repeat(30) + '" }'
  ].join('\n'));

  const scanned = await scan({ home, workspaces: [] });
  const mcpItems = scanned.items.filter(i => i.kind === 'mcp');
  const settingsItems = scanned.items.filter(i => i.kind === 'settings');
  assert.equal(mcpItems.length, 1);
  assert.equal(mcpItems[0].name, 'context7');
  assert.equal(settingsItems.length, 1);

  const library = new Library(path.join(root, 'library'), path.join(root, 'backups')); await library.load();
  const mcpBundle = await fromCandidate(mcpItems[0], 'acc-1', home);
  assert.ok(mcpBundle.files.get('mcp.json')!.toString().includes('${API_KEY}'));
  assert.ok(!mcpBundle.files.get('mcp.json')!.toString().includes('sk-proj-'));
  await library.import(mcpBundle, async () => assert.fail('no conflict'));
  const settingsBundle = await fromCandidate(settingsItems[0], 'acc-1', home);
  await library.import(settingsBundle, async () => assert.fail('no conflict'));

  const installHome = path.join(root, 'machine2');
  const targetToml = path.join(installHome, '.codex/config.toml');
  await write(path.dirname(targetToml), 'config.toml', '[projects."D:\\\\Other"]\ntrust_level = "trusted"\n');
  const records = await installMergedConfig({
    bundles: [mcpBundle, settingsBundle],
    provider: 'codex',
    target: targetToml,
    home: installHome,
    backupRoot: path.join(root, 'install-backups'),
    records: [],
    approve: async () => true
  });
  assert.equal(records?.length, 2);
  const writtenToml = await fs.readFile(targetToml, 'utf8');
  assert.ok(writtenToml.includes('[projects."D:\\\\Other"]'));
  assert.ok(writtenToml.includes('[mcp_servers.context7]'));
  assert.equal(parseCodexConfig(writtenToml).settings.model, 'gpt-5.3-codex');

  const targetJson = path.join(installHome, '.gemini/config/mcp_config.json');
  await installMergedConfig({
    bundles: [mcpBundle],
    provider: 'antigravity',
    target: targetJson,
    home: installHome,
    backupRoot: path.join(root, 'install-backups'),
    records: [],
    approve: async () => true
  });
  const writtenJson = JSON.parse(await fs.readFile(targetJson, 'utf8')) as { mcpServers: Record<string, { command: string }> };
  assert.equal(writtenJson.mcpServers.context7.command, 'npx');

  // Detect local edit via readInstallation
  await fs.writeFile(targetJson, JSON.stringify({ mcpServers: { context7: { command: 'node', args: ['local.js'] } } }));
  const check = await readInstallation(mcpBundle.item, { itemId: mcpBundle.item.id, target: targetJson, hash: mcpBundle.item.hash, provider: 'antigravity', subkey: 'context7' }, installHome);
  assert.equal(check?.changed, true);
});
test('Claude CLAUDE.md, skills, and .claude.json mcpServers scan and install without overwriting unrelated keys', async t => {
  const root = await fixture(t);
  const home = path.join(root, 'home');
  await skill(path.join(home, '.claude/skills'), 'claude-skill');
  await write(path.join(home, '.claude'), 'CLAUDE.md', '# Claude Rules\nBe concise.\n');
  await write(home, '.claude.json', JSON.stringify({ theme: 'dark', mcpServers: { github: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'] } } }));

  const scanned = await scan({ home, workspaces: [] });
  assert.ok(scanned.items.some(i => i.provider === 'claude' && i.kind === 'skills' && i.name === 'claude-skill'));
  assert.ok(scanned.items.some(i => i.provider === 'claude' && i.format === 'claude-md'));
  const mcpCand = scanned.items.find(i => i.provider === 'claude' && i.kind === 'mcp' && i.name === 'github')!;
  assert.ok(mcpCand);

  const mcpBundle = await fromCandidate(mcpCand, undefined, home);
  const installHome = path.join(root, 'm2');
  const targetClaudeJson = path.join(installHome, '.claude.json');
  await write(installHome, '.claude.json', JSON.stringify({ numStartups: 42, mcpServers: {} }));
  const records = await installMergedConfig({
    bundles: [mcpBundle],
    provider: 'claude',
    target: targetClaudeJson,
    home: installHome,
    backupRoot: path.join(root, 'backups'),
    records: [],
    approve: async () => true
  });
  assert.equal(records?.length, 1);
  const updated = JSON.parse(await fs.readFile(targetClaudeJson, 'utf8')) as { numStartups: number; mcpServers: Record<string, { command: string }> };
  assert.equal(updated.numStartups, 42);
  assert.equal(updated.mcpServers.github.command, 'npx');
});
test('agy-fast and non-always_on rules are excluded from merging and cleanup while GEMINI/AGENTS/CLAUDE/always_on rules merge into one', async t => {
  const root = await fixture(t);
  const library = new Library(path.join(root, 'library'), path.join(root, 'backups')); await library.load();
  const agents = await instruction(path.join(root, 'a'), 'AGENTS.md', '# Lint & Build\n- Never run lint.\n\n## Test File Cleanup\n- Remove temp tests.\n', 'global');
  const gemini = await instruction(path.join(root, 'g'), 'GEMINI.md', '# 1. Lint & Build\n- Never run lint.\n- Do not claim unrun builds.\n', 'global');
  const claude = await fromCandidate({ name: 'CLAUDE', kind: 'instructions', format: 'claude-md', provider: 'claude', compatible: ['claude'], scope: 'global', path: await write(path.join(root, 'c'), 'CLAUDE.md', '# Claude Note\nAlways verify.\n') });
  const alwaysOn = await fromCandidate({ name: 'extra', kind: 'rules', format: 'antigravity-rule', provider: 'antigravity', compatible: ['antigravity'], scope: 'global', path: await write(path.join(root, 'r'), 'extra.md', '---\ntrigger: always_on\n---\n# Extra Rule\nStay focused.\n') });
  const agyFast = await fromCandidate({ name: 'agy-fast-agents', kind: 'rules', format: 'antigravity-rule', provider: 'antigravity', compatible: ['antigravity'], scope: 'global', path: await write(path.join(root, 'af'), 'AGENTS.md', '# agy-fast Tool Routing\nKeep fast.\n') });
  const globRule = await fromCandidate({ name: 'ts-only', kind: 'rules', format: 'antigravity-rule', provider: 'antigravity', compatible: ['antigravity'], scope: 'global', path: await write(path.join(root, 'gr'), 'ts-only.md', '---\ntrigger: glob\nglobs: **/*.ts\n---\nUse strict TS.\n') });

  for (const b of [agents, gemini, claude, alwaysOn, agyFast, globRule]) await library.import(b, async () => 'incoming');
  await library.consolidateInstructions();
  assert.ok(library.manifest.items.some(i => i.id === 'shared-instructions'));
  assert.ok(library.manifest.items.some(i => i.id === 'agy-fast-agents'), 'agy-fast must remain separate');
  assert.ok(library.manifest.items.some(i => i.id === 'ts-only'), 'glob rule must remain separate');

  const mergedText = (await library.bundle(library.manifest.items.find(i => i.id === 'shared-instructions')!)).files.get('AGENTS.md')!.toString('utf8');
  assert.ok(mergedText.includes('Test File Cleanup'));
  assert.ok(mergedText.includes('Claude Note'));
  assert.ok(mergedText.includes('Extra Rule'));
  assert.ok(!mergedText.includes('agy-fast Tool Routing'));

  // Cleanup on disk preserves agy-fast and glob rule while removing redundant AGENTS.md / always_on rule
  const paths = { home: root, codexHome: path.join(root, '.codex'), codexSkills: path.join(root, '.agents/skills'), antigravityHome: path.join(root, '.gemini/config'), claudeHome: path.join(root, '.claude') };
  await write(path.join(root, '.gemini'), 'AGENTS.md', 'old');
  await write(path.join(paths.antigravityHome, 'rules'), 'extra.md', '---\ntrigger: always_on\n---\nold');
  const agyFastDisk = await write(path.join(paths.antigravityHome, 'plugins/agy-fast/rules'), 'AGENTS.md', '# agy-fast Tool Routing\nKeep fast.');
  const globDisk = await write(path.join(paths.antigravityHome, 'rules'), 'ts-only.md', '---\ntrigger: glob\nglobs: **/*.ts\n---\nUse strict TS.');
  await cleanupInstructionDuplicates(await library.bundle(library.manifest.items.find(i => i.id === 'shared-instructions')!), 'antigravity', paths, path.join(root, '.gemini/GEMINI.md'), path.join(root, 'backups'));
  assert.equal(await exists(path.join(root, '.gemini/AGENTS.md')), false);
  assert.equal(await exists(path.join(paths.antigravityHome, 'rules/extra.md')), false);
  assert.equal(await exists(agyFastDisk), true);
  assert.equal(await exists(globDisk), true);
});
test('remote sync automatically compares and merges differing shared-instructions without conflict prompt', async t => {
  const root = await fixture(t);
  const library = new Library(path.join(root, 'library'), path.join(root, 'backups')); await library.load();
  const localShared = mergeInstructions([
    await instruction(path.join(root, 'l1'), 'AGENTS.md', '# Local Rule\nKeep local.', 'global'),
    await instruction(path.join(root, 'l2'), 'GEMINI.md', '# Gemini Rule\nKeep gemini.', 'global')
  ]);
  await library.import(localShared, async () => 'incoming');
  const remoteShared = mergeInstructions([
    await instruction(path.join(root, 'r1'), 'AGENTS.md', '# Remote Rule\nKeep remote.', 'global'),
    await instruction(path.join(root, 'r2'), 'GEMINI.md', '# Gemini Rule\nKeep gemini.', 'global')
  ]);
  await library.import(remoteShared, async () => assert.fail('should auto-merge without prompting'), true);
  assert.equal(library.manifest.items.length, 1);
  const mergedText = (await library.bundle(library.manifest.items[0])).files.get('AGENTS.md')!.toString('utf8');
  assert.ok(mergedText.includes('Local Rule'));
  assert.ok(mergedText.includes('Remote Rule'));
  assert.equal(mergedText.split('# Gemini Rule').length - 1, 1);
});
