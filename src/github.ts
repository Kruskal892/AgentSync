import { Bundle, Manifest } from './model';
import { createHash } from 'node:crypto';
import { MAX_BYTES, MAX_FILES, validateFile } from './files';
import { portable, validateBundle, validateManifest } from './library';

export interface Repository { full_name: string; private: boolean; default_branch: string; permissions?: { push?: boolean } }
interface Entry { path: string; type: string; mode: string; sha: string; size?: number }
export interface Snapshot { sha: string; tree: string; manifest: Manifest; bundles: Bundle[]; entries: Entry[] }
export class GitHubError extends Error { constructor(readonly status: number, message: string) { super(message); } }
export type Request = <T>(method: string, endpoint: string, body?: unknown) => Promise<T>;
export function githubRequest(token: string): Request {
  return async <T>(method: string, endpoint: string, body?: unknown): Promise<T> => {
    const response = await fetch(`https://api.github.com${endpoint}`, {
      method, redirect: 'error', signal: AbortSignal.timeout(30_000),
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'AgentSync', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    if (!response.ok) throw new GitHubError(response.status, `GitHub ${response.status}: ${response.status === 401 ? 'sign in again' : response.status === 403 ? 'permission denied or API rate limit; check repository access' : response.status === 422 ? 'remote changed or branch protection prevented the update; pull and retry' : response.statusText}.`);
    return await response.json() as T;
  };
}
export class GitHub {
  constructor(readonly request: Request) {}
  async repositories(): Promise<Repository[]> {
    const result: Repository[] = [];
    for (let page = 1; page <= 10; page++) {
      const batch = await this.request<Repository[]>('GET', `/user/repos?per_page=100&page=${page}&sort=updated&visibility=private`);
      result.push(...batch.filter(r => r.private && r.permissions?.push));
      if (batch.length < 100) break;
    }
    return result;
  }
  async create(name: string): Promise<Repository> {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(name)) throw new Error('Use a simple GitHub repository name.');
    return this.request<Repository>('POST', '/user/repos', { name, private: true, auto_init: true, description: 'Portable AgentSync configuration library' });
  }
  private async repository(name: string): Promise<{ repository: Repository; base: string }> {
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(name)) throw new Error('Invalid repository name.');
    const base = `/repos/${name}`;
    const repository = await this.request<Repository>('GET', base);
    if (!repository.private) throw new Error('AgentSync only synchronizes private repositories.');
    return { repository, base };
  }
  async read(name: string): Promise<Snapshot> {
    const { repository, base } = await this.repository(name);
    let sha: string;
    try { sha = (await this.request<{ object: { sha: string } }>('GET', `${base}/git/ref/heads/${encodeURIComponent(repository.default_branch)}`)).object.sha; }
    catch (e) { if (e instanceof GitHubError && e.status === 409) throw new Error('Initialize this empty repository with a README on GitHub, then retry.'); throw e; }
    const commit = await this.request<{ tree: { sha: string } }>('GET', `${base}/git/commits/${sha}`);
    const tree = await this.request<{ tree: Entry[]; truncated: boolean }>('GET', `${base}/git/trees/${commit.tree.sha}?recursive=1`);
    if (tree.truncated || tree.tree.length > MAX_FILES * 2) throw new Error('Repository tree is too large. Use a dedicated AgentSync repository.');
    const manifestEntry = tree.tree.find(e => e.path === 'manifest.json');
    if (!manifestEntry) {
      if (tree.tree.some(e => e.type === 'blob' && !/^(README(?:\.md)?|LICENSE|\.gitignore)$/i.test(e.path))) throw new Error('Repository has unrelated content and no AgentSync manifest. Choose a dedicated repository.');
      return { sha, tree: commit.tree.sha, entries: tree.tree, manifest: { version: 1, items: [] }, bundles: [] };
    }
    const blob = async (entry: Entry): Promise<Buffer> => {
      if (entry.type !== 'blob' || !['100644', '100755'].includes(entry.mode) || (entry.size || 0) > 5 * 1024 * 1024) throw new Error(`Unsafe remote entry: ${entry.path}`);
      const value = await this.request<{ content: string; encoding: string; size: number }>('GET', `${base}/git/blobs/${entry.sha}`);
      if (value.encoding !== 'base64' || value.size > 5 * 1024 * 1024) throw new Error('Unsupported remote blob.');
      return Buffer.from(value.content.replace(/\s/g, ''), 'base64');
    };
    const manifest = validateManifest(JSON.parse((await blob(manifestEntry)).toString('utf8')));
    const bundles: Bundle[] = [];
    let count = 0; let bytes = 0;
    for (const item of manifest.items) {
      const files = new Map<string, Buffer>();
      for (const file of item.files) {
        const entry = tree.tree.find(e => e.path === `${item.kind}/${item.id}/${file}`);
        if (!entry || (entry.mode === '100755') !== item.executable.includes(file)) throw new Error(`Missing file or mode mismatch: ${item.name}/${file}`);
        const data = await blob(entry); validateFile(file, data); files.set(file, data);
        count++; bytes += data.length;
        if (count > MAX_FILES || bytes > MAX_BYTES) throw new Error('Remote library exceeds the 1,500 file / 25 MiB safety limit.');
      }
      const bundle = { item, files }; validateBundle(bundle); bundles.push(bundle);
    }
    return { sha, tree: commit.tree.sha, manifest, bundles, entries: tree.tree };
  }
  async push(name: string, previous: Snapshot, bundles: Bundle[]): Promise<string> {
    const { repository, base } = await this.repository(name);
    const endpoint = `${base}/git/refs/heads/${encodeURIComponent(repository.default_branch)}`;
    const current = await this.request<{ object: { sha: string } }>('GET', `${base}/git/ref/heads/${encodeURIComponent(repository.default_branch)}`);
    if (current.object.sha !== previous.sha) throw new Error('Remote changed during review. Pull and retry; nothing was overwritten.');
    const manifest = portable({ version: 1, items: bundles.map(b => b.item) }); validateManifest(manifest);
    const files = new Map<string, { data: Buffer; mode: string }>();
    files.set('manifest.json', { data: Buffer.from(JSON.stringify(manifest, null, 2) + '\n'), mode: '100644' });
    let size = 0;
    for (const bundle of bundles) {
      validateBundle(bundle);
      for (const [file, data] of bundle.files) {
        files.set(`${bundle.item.kind}/${bundle.item.id}/${file}`, { data, mode: bundle.item.executable.includes(file) ? '100755' : '100644' }); size += data.length;
      }
    }
    if (files.size > MAX_FILES || size > MAX_BYTES) throw new Error('Library exceeds the 1,500 file / 25 MiB safety limit.');
    const entries: { path: string; mode: string; type: string; sha: string | null }[] = [];
    for (const [file, { data, mode }] of files) {
      const hash = createHash('sha1').update(`blob ${data.length}\0`).update(data).digest('hex');
      const previousEntry = previous.entries.find(e => e.path === file);
      if (previousEntry?.sha === hash && previousEntry.mode === mode) continue;
      const sha = previousEntry?.sha === hash ? hash : (await this.request<{ sha: string }>('POST', `${base}/git/blobs`, { content: data.toString('base64'), encoding: 'base64' })).sha;
      entries.push({ path: file, mode, type: 'blob', sha });
    }
    for (const item of previous.manifest.items) for (const file of item.files) {
      const remotePath = `${item.kind}/${item.id}/${file}`;
      if (!files.has(remotePath)) entries.push({ path: remotePath, mode: '100644', type: 'blob', sha: null });
    }
    if (!entries.length) return previous.sha;
    const tree = await this.request<{ sha: string }>('POST', `${base}/git/trees`, { base_tree: previous.tree, tree: entries });
    if (tree.sha === previous.tree) return previous.sha;
    const commit = await this.request<{ sha: string }>('POST', `${base}/git/commits`, { message: 'Sync AgentSync library', tree: tree.sha, parents: [previous.sha] });
    await this.request('PATCH', endpoint, { sha: commit.sha, force: false });
    return commit.sha;
  }
}
