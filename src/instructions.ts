import { randomUUID } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import { Bundle, Item } from './model';
import { digest } from './files';
import { validateBundle } from './library';

export function mergeableInstruction(item: Item): boolean {
  return item.kind === 'instructions' && ['agents-md', 'gemini-md'].includes(item.format) && item.files.length === 1 && item.files[0] !== 'AGENTS.override.md';
}
export function mergeInstructions(bundles: Bundle[]): Bundle {
  if (bundles.length < 2 || bundles.some(b => !mergeableInstruction(b.item))) throw new Error('Choose at least two AGENTS.md or GEMINI.md instruction items. Override files are kept separate.');
  if (bundles.some(b => b.item.scope !== bundles[0].item.scope)) throw new Error('Merge instructions with the same scope; global and project rules must stay separate.');
  const contents: Buffer[] = [];
  const sections: Buffer[] = [Buffer.from('# Shared instructions\n\nBoth source documents are preserved below. Review contradictory instructions before enabling this copy.\n')];
  for (const bundle of bundles) {
    validateBundle(bundle);
    const data = [...bundle.files.values()][0];
    if (!isUtf8(data) || data.includes(0)) throw new Error('Instruction merging requires UTF-8 text.');
    if (contents.some(existing => existing.equals(data))) continue;
    contents.push(data);
    const label = `${bundle.item.files[0]} (${bundle.item.name})`.replace(/[\r\n<>]/g, ' ');
    sections.push(Buffer.from(`\n<!-- Source: ${label} -->\n\n`), data, Buffer.from('\n'));
  }
  const files = new Map([['AGENTS.md', Buffer.concat(sections)]]);
  const now = new Date().toISOString();
  const item: Item = { ...bundles[0].item, id: `shared-instructions-${randomUUID().slice(0, 8)}`, name: 'Shared AGENTS.md + GEMINI.md', format: 'shared-instructions', provider: 'manual', accounts: [...new Set(bundles.flatMap(b => b.item.accounts))], compatible: ['codex', 'antigravity'], files: ['AGENTS.md'], executable: [], hash: digest(files), importedAt: now, modifiedAt: now, enabled: false };
  const merged = { item, files }; validateBundle(merged); return merged;
}
