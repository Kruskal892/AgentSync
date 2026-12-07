import { isUtf8 } from 'node:buffer';
import { Bundle, Item } from './model';
import { digest } from './files';
import { validateBundle } from './library';

const LEGACY_HEADER = /^# Shared instructions\r?\n\r?\nBoth source documents are preserved below\. Review contradictory instructions before enabling this copy\.\r?\n*/;
const SOURCE_MARKER = /\r?\n*<!-- Source: [^\r\n]* -->\r?\n*/g;
const ALWAYS_ON_FRONTMATTER = /^---\r?\ntrigger:\s*always_on\r?\n---\r?\n*/i;
const EXCLUDED_NAME_OR_PATH = /(?:[\\/]plugins[\\/]|(?:^|[\\/])AGENTS\.override\.md$|(?:^|[\\/])CLAUDE\.local\.md$|\bagy[-_ ]?fast\b)/i;

export function isExcludedRule(nameOrPath: string, text?: string): boolean {
  if (EXCLUDED_NAME_OR_PATH.test(nameOrPath)) return true;
  if (text !== undefined) {
    const fm = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1];
    if (fm) {
      if (/\bagy[-_ ]?fast\b/i.test(fm)) return true;
      if (/^(?:globs|paths):/im.test(fm)) return true;
      const trigger = /^trigger:[ \t]*([^\r\n]+)$/im.exec(fm)?.[1]?.trim().toLowerCase();
      if (trigger && trigger !== 'always_on') return true;
    }
    const firstHeading = /^#\s+([^\r\n]+)/m.exec(text)?.[1];
    if (firstHeading && /\bagy[-_ ]?fast\b/i.test(firstHeading)) return true;
  }
  return false;
}

export function mergeableInstruction(item: Item, text?: string): boolean {
  if (isExcludedRule(item.id, text) || isExcludedRule(item.name, text) || isExcludedRule(item.files[0] || '', text)) return false;
  if (item.files.length !== 1) return false;
  if (item.kind === 'instructions') return ['agents-md', 'gemini-md', 'claude-md', 'shared-instructions', 'text'].includes(item.format);
  if (item.kind === 'rules') return ['antigravity-rule', 'claude-rule'].includes(item.format);
  return false;
}

export function canonicalInstructionId(scope: Item['scope']): string {
  return scope === 'project' ? 'shared-instructions-project' : 'shared-instructions';
}

export function unwrapInstructionBlocks(text: string): string[] {
  const stripped = text.replace(LEGACY_HEADER, '');
  const parts = SOURCE_MARKER.test(stripped) ? stripped.split(SOURCE_MARKER) : [stripped];
  SOURCE_MARKER.lastIndex = 0;
  return parts
    .map(p => p.replace(ALWAYS_ON_FRONTMATTER, '').replace(/^\r?\n+|\r?\n+$/g, ''))
    .filter(Boolean);
}

function normalizeSectionKey(text: string): string {
  return text.replace(/\r\n/g, '\n').trim();
}

function splitSectionsByLevel(block: string, level: 1 | 2): string[] {
  const lines = block.split(/\r?\n/);
  const sections: string[] = [];
  let current: string[] = [];
  let inFence = false;
  const re = level === 1 ? /^# [^#]/ : /^## [^#]/;
  for (const line of lines) {
    if (/^\s*```/.test(line)) inFence = !inFence;
    if (!inFence && re.test(line) && current.length) {
      sections.push(current.join('\n'));
      current = [line];
    } else {
      current.push(line);
    }
  }
  if (current.length) sections.push(current.join('\n'));
  return sections;
}

function headingTopic(text: string): string | undefined {
  const m = /^#{1,3}\s+(.+)$/m.exec(text);
  if (!m) return undefined;
  return m[1]
    .replace(/^(?:\d+(?:\.\d+)*\.?\s+|fallback\s+)/i, '')
    .replace(/[`*_~]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function contentTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim().toLowerCase().replace(/^[*-]\s+/, '').replace(/^\d+\.\s+/, '');
    if (line.length >= 12 && !line.startsWith('#') && line !== '---' && !line.startsWith('```')) {
      tokens.add(line);
    }
  }
  return tokens;
}

export function mergeInstructions(bundles: Bundle[]): Bundle {
  if (bundles.length < 2) throw new Error('Choose at least two AGENTS.md or GEMINI.md instruction items. Override files are kept separate.');
  const firstIsProject = bundles[0].item.scope === 'project';
  if (bundles.some(b => (b.item.scope === 'project') !== firstIsProject)) throw new Error('Merge instructions with the same scope; global and project rules must stay separate.');

  const allBlocks: string[] = [];
  for (const bundle of bundles) {
    validateBundle(bundle);
    const data = [...bundle.files.values()][0];
    if (!isUtf8(data) || data.includes(0)) throw new Error('Instruction merging requires UTF-8 text.');
    const raw = data.toString('utf8');
    if (!mergeableInstruction(bundle.item, raw)) {
      throw new Error('Choose at least two AGENTS.md or GEMINI.md instruction items. Override files are kept separate.');
    }
    allBlocks.push(...unwrapInstructionBlocks(raw));
  }

  // Process richer/numbered blocks first so older shorter blocks drop redundant sections cleanly.
  const ordered = [...allBlocks].sort((a, b) => {
    const aNum = /^# \d+\./m.test(a) ? 1 : 0;
    const bNum = /^# \d+\./m.test(b) ? 1 : 0;
    if (aNum !== bNum) return bNum - aNum;
    return b.length - a.length;
  });

  const seenBlocks = new Set<string>();
  const seenSections = new Set<string>();
  const seenTopics = new Set<string>();
  const seenLines = new Set<string>();
  const resultBlocks: string[] = [];

  const recordCoverage = (text: string): void => {
    for (const sec of splitSectionsByLevel(text, 1)) {
      const k = normalizeSectionKey(sec);
      if (k) seenSections.add(k);
      const t1 = headingTopic(sec);
      if (t1) seenTopics.add(t1);
      for (const sub of splitSectionsByLevel(sec, 2)) {
        const t2 = headingTopic(sub);
        if (t2) seenTopics.add(t2);
      }
    }
    for (const tok of contentTokens(text)) seenLines.add(tok);
  };

  const isRedundantSub = (sub: string): boolean => {
    const key = normalizeSectionKey(sub);
    if (!key) return true;
    if (seenSections.has(key)) return true;
    const topic = headingTopic(sub);
    if (!topic || !seenTopics.has(topic)) return false;
    const toks = contentTokens(sub);
    if (!toks.size) return true;
    let covered = 0;
    for (const t of toks) if (seenLines.has(t)) covered++;
    return covered / toks.size >= 0.75;
  };

  for (const block of ordered) {
    const key = normalizeSectionKey(block);
    if (!key || seenBlocks.has(key)) continue;
    seenBlocks.add(key);

    if (resultBlocks.length === 0) {
      recordCoverage(block);
      resultBlocks.push(block);
      continue;
    }

    const topSections = splitSectionsByLevel(block, 1);
    const keptTop: string[] = [];
    let omitted = false;

    for (const sec of topSections) {
      const secKey = normalizeSectionKey(sec);
      if (!secKey) continue;
      if (/^# [^#]/.test(sec) && seenSections.has(secKey)) {
        omitted = true;
        continue;
      }
      const subs = splitSectionsByLevel(sec, 2);
      if (subs.length > 1) {
        const intro = /^## /.test(subs[0]) ? undefined : subs[0];
        const subList = intro !== undefined ? subs.slice(1) : subs;
        const keptSubs = subList.filter(s => !isRedundantSub(s));
        const keepIntro = intro && !isRedundantSub(intro);
        if (keptSubs.length < subList.length || (intro && !keepIntro)) {
          omitted = true;
          if (keptSubs.length || keepIntro) {
            keptTop.push([...(keepIntro ? [intro!] : []), ...keptSubs].join('\n\n').trim());
          }
        } else {
          keptTop.push(sec);
        }
        continue;
      }
      if (isRedundantSub(sec)) {
        omitted = true;
        continue;
      }
      keptTop.push(sec);
    }

    if (!omitted) {
      recordCoverage(block);
      resultBlocks.push(block);
    } else if (keptTop.length) {
      const joined = keptTop.join('\n\n').trim();
      recordCoverage(joined);
      resultBlocks.push(joined);
    }
  }

  const combined = resultBlocks.join('\n\n---\n\n') + '\n';
  const files = new Map([['AGENTS.md', Buffer.from(combined, 'utf8')]]);
  const now = new Date().toISOString();
  const scope: Item['scope'] = firstIsProject ? 'project' : 'global';
  const item: Item = {
    ...bundles[0].item,
    id: canonicalInstructionId(scope),
    name: 'Shared AGENTS.md + GEMINI.md',
    scope,
    format: 'shared-instructions',
    provider: 'manual',
    accounts: [...new Set(bundles.flatMap(b => b.item.accounts))],
    compatible: ['codex', 'antigravity', 'claude', 'chatgpt'],
    files: ['AGENTS.md'],
    executable: [],
    hash: digest(files),
    importedAt: now,
    modifiedAt: now,
    enabled: true
  };
  const merged = { item, files };
  validateBundle(merged);
  return merged;
}

export function upgradeSingleSharedInstruction(bundle: Bundle): Bundle {
  validateBundle(bundle);
  const raw = [...bundle.files.values()][0].toString('utf8');
  const blocks = unwrapInstructionBlocks(raw);
  const text = (blocks.length ? blocks.join('\n\n---\n\n') : raw.trim()) + '\n';
  const files = new Map([['AGENTS.md', Buffer.from(text, 'utf8')]]);
  const scope: Item['scope'] = bundle.item.scope === 'project' ? 'project' : 'global';
  const item: Item = {
    ...bundle.item,
    id: canonicalInstructionId(scope),
    name: 'Shared AGENTS.md + GEMINI.md',
    scope,
    format: 'shared-instructions',
    provider: 'manual',
    compatible: ['codex', 'antigravity', 'claude', 'chatgpt'],
    files: ['AGENTS.md'],
    executable: [],
    hash: digest(files),
    enabled: true
  };
  const upgraded = { item, files };
  validateBundle(upgraded);
  return upgraded;
}
