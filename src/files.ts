import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { isUtf8 } from 'node:buffer';

export const MAX_FILES = 1500;
export const MAX_BYTES = 25 * 1024 * 1024;
export const MAX_FILE_BYTES = 5 * 1024 * 1024;
const blocked = /^(?:\.git|node_modules|__pycache__|\.env(?:\..*)?|\.npmrc|\.pypirc|auth(?:\..*)?|credentials(?:\..*)?|secrets?(?:\..*)?|tokens?(?:\..*)?|sessions?|history|cache|logs?|id_rsa|id_ed25519)$/i;
export function safeRelative(value: string): boolean {
  return value.length > 0 && value.length < 240 && !value.includes('\\') && !value.split('/').some(p => !p || p === '.' || p === '..' || /[<>:"|?*\x00-\x1f]/.test(p) || /[. ]$/.test(p) || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(p));
}
export function safeName(value: string): string {
  const name = value.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 70) || 'configuration';
  return /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(name) ? `item-${name}` : name;
}
export const CREDENTIAL_PATTERN = /-----BEGIN (?:[A-Z ]*PRIVATE KEY)-----|\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{30,}|sk-(?:proj-)?[A-Za-z0-9_-]{25,}|AIza[A-Za-z0-9_-]{30,}|AKIA[A-Z0-9]{16})\b|["']?(?:access_token|refresh_token|client_secret|api_key|password)["']?\s*[:=]\s*["'][A-Za-z0-9_+\/-]{16,}["']/i;
export function validateFile(name: string, data: Buffer): void {
  if (!safeRelative(name) || name.split('/').some(p => blocked.test(p)) || /\.(?:pem|key|p12|pfx|sqlite|db)$/i.test(name)) throw new Error(`Excluded unsafe file: ${name}`);
  if (data.length > MAX_FILE_BYTES) throw new Error(`File exceeds 5 MiB: ${name}`);
  const text = data.toString('utf8');
  if (CREDENTIAL_PATTERN.test(text)) throw new Error(`Possible credential in ${name}; remove it before importing or syncing.`);
}
export async function exists(file: string): Promise<boolean> {
  try { await fs.lstat(file); return true; } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false; throw e; }
}
export async function noLinks(file: string): Promise<void> {
  let current = path.resolve(file);
  while (true) {
    try { if ((await fs.lstat(current)).isSymbolicLink()) throw new Error(`Symbolic links/junctions are not imported or overwritten: ${current}`); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
}
export async function readFiles(root: string): Promise<{ files: Map<string, Buffer>; executable: string[] }> {
  await noLinks(root);
  const files = new Map<string, Buffer>();
  const executable: string[] = [];
  let total = 0;
  let entries = 0;
  const walk = async (file: string, relative: string): Promise<void> => {
    if (++entries > MAX_FILES * 2 || (relative && !safeRelative(relative))) throw new Error('Configuration has too many entries or an unsafe path.');
    const stat = await fs.lstat(file);
    if (stat.isSymbolicLink()) throw new Error(`Skill contains a symbolic link: ${file}`);
    if (stat.isDirectory()) {
      if (relative && blocked.test(path.basename(file))) throw new Error(`Skill contains excluded directory: ${relative}`);
      for (const entry of (await fs.readdir(file)).sort()) await walk(path.join(file, entry), relative ? `${relative}/${entry}` : entry);
    } else if (stat.isFile()) {
      if (stat.size > MAX_FILE_BYTES) throw new Error(`File exceeds 5 MiB: ${relative}`);
      const data = await fs.readFile(file);
      validateFile(relative, data);
      files.set(relative, data);
      if (stat.mode & 0o111) executable.push(relative);
      total += data.length;
      if (files.size > MAX_FILES || total > MAX_BYTES) throw new Error('Configuration exceeds the 1,500 file / 25 MiB safety limit.');
    } else throw new Error(`Unsupported filesystem entry: ${file}`);
  };
  const stat = await fs.lstat(root);
  await walk(root, stat.isDirectory() ? '' : path.basename(root));
  return { files, executable };
}
export function digest(files: Map<string, Buffer>, executable: string[] = []): string {
  const hash = createHash('sha256');
  for (const [name, data] of [...files].sort(([a], [b]) => a.localeCompare(b, 'en'))) hash.update(`${name}\0${data.length}\0${executable.includes(name) ? 'x' : '-'}\0`).update(data);
  return hash.digest('hex');
}
export function contentSignature(files: Map<string, Buffer>, transform?: (name: string, text: string) => string): string {
  const hash = createHash('sha256');
  for (const [name, data] of [...files].sort(([a], [b]) => a.localeCompare(b, 'en'))) {
    let payload = data;
    if (isUtf8(data) && !data.includes(0)) {
      let text = data.toString('utf8').replace(/\r\n/g, '\n');
      if (transform) text = transform(name, text);
      payload = Buffer.from(text, 'utf8');
    }
    hash.update(`${name}\0${payload.length}\0`).update(payload);
  }
  return hash.digest('hex');
}
export async function removePath(target: string, backupRoot: string): Promise<string | undefined> {
  if (!await exists(target)) return undefined;
  await noLinks(target);
  const backup = path.join(backupRoot, `${Date.now()}-${randomUUID()}`, path.basename(target));
  await noLinks(backup);
  await fs.mkdir(path.dirname(backup), { recursive: true });
  try { await fs.rename(target, backup); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EXDEV') throw e;
    await fs.cp(target, backup, { recursive: true, errorOnExist: true, force: false });
    await fs.rm(target, { recursive: true, force: false });
  }
  return backup;
}
export async function atomicJson(file: string, value: unknown): Promise<void> {
  await noLinks(file);
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  await fs.writeFile(temp, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
  await fs.rename(temp, file);
}
export async function writeFiles(root: string, files: Map<string, Buffer>, executable: string[] = []): Promise<void> {
  await noLinks(root);
  for (const [name, data] of files) {
    validateFile(name, data);
    const target = path.join(root, ...name.split('/'));
    await noLinks(target);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, data, { flag: 'wx', mode: executable.includes(name) ? 0o755 : 0o644 });
  }
}
