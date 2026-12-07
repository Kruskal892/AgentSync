import * as path from 'node:path';
import { CREDENTIAL_PATTERN } from './files';

export interface McpServer {
  name: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  envHttpHeaders?: Record<string, string>;
  bearerTokenEnvVar?: string;
  disabled?: boolean;
  variables?: unknown[];
  startupTimeoutSec?: number;
  toolTimeoutSec?: number;
  required?: boolean;
  enabledTools?: string[];
  disabledTools?: string[];
  defaultToolsApprovalMode?: string;
}

const PORTABLE_CODEX_KEYS = new Set([
  'model', 'model_provider', 'model_reasoning_effort', 'model_reasoning_summary', 'model_verbosity',
  'approval_policy', 'sandbox_mode', 'web_search', 'personality', 'preferred_auth_method',
  'file_opener', 'hide_agent_reasoning', 'show_raw_agent_reasoning',
  'check_for_update_on_startup', 'disable_paste_burst'
]);
const SENSITIVE_KEY = /(?:token|secret|password|api[_-]?key|client_secret|private_key)/i;
const SENSITIVE_HEADER = /^(?:authorization|x-api-key|api-key)$/i;
const SECRET_SETTING_KEY = /(?:token|secret|password|api_key|auth|oauth)/i;
const ENV_PLACEHOLDER = /^(?:\$\{[A-Za-z0-9_]+\}|\$[A-Za-z0-9_]+)$/;

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) sorted[key] = sortValue(entry);
    }
    return sorted;
  }
  return value;
}

export function stableJson(value: unknown): string {
  return JSON.stringify(sortValue(value), null, 2) + '\n';
}

export function toPortablePath(value: string, home?: string): string {
  if (!home || !value) return value;
  const resolvedHome = path.resolve(home);
  const sep = resolvedHome.endsWith(path.sep) ? '' : path.sep;
  if (value === resolvedHome) return '~';
  if (value.startsWith(resolvedHome + sep) || value.startsWith(resolvedHome + '/')) {
    return '~/' + value.slice(resolvedHome.length + 1).replace(/\\/g, '/');
  }
  return value;
}

export function fromPortablePath(value: string, home: string): string {
  if (value === '~') return home;
  if (value.startsWith('~/')) return path.join(home, ...value.slice(2).split('/'));
  return value;
}

function stringMap(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === 'string') out[k] = v;
    else if (typeof v === 'number' || typeof v === 'boolean') out[k] = String(v);
  }
  return Object.keys(out).length ? out : undefined;
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out = value.filter((x): x is string => typeof x === 'string');
  return out.length ? out : undefined;
}

export function normalizeMcpServer(name: string, raw: Record<string, unknown>, home?: string): { server: McpServer; redacted: string[] } {
  const redacted: string[] = [];
  const server: McpServer = { name };

  if (typeof raw.command === 'string' && raw.command.trim()) {
    server.command = toPortablePath(raw.command.trim(), home);
  }
  const args = stringArray(raw.args)?.map(a => toPortablePath(a, home));
  if (args?.length) server.args = args;
  if (typeof raw.cwd === 'string' && raw.cwd.trim()) {
    server.cwd = toPortablePath(raw.cwd.trim(), home);
  }

  const rawEnv = stringMap(raw.env);
  if (rawEnv) {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawEnv)) {
      if (!ENV_PLACEHOLDER.test(v) && (CREDENTIAL_PATTERN.test(`${k}="${v}"`) || (SENSITIVE_KEY.test(k) && v.length >= 8))) {
        env[k] = `\${${k}}`;
        redacted.push(`${name}.env.${k}`);
      } else {
        env[k] = v;
      }
    }
    if (Object.keys(env).length) server.env = env;
  }

  const rawUrl = typeof raw.url === 'string' ? raw.url : typeof raw.serverUrl === 'string' ? raw.serverUrl : undefined;
  if (rawUrl && rawUrl.trim()) server.url = rawUrl.trim();

  const rawHeaders = stringMap(raw.headers) || stringMap(raw.http_headers);
  if (rawHeaders) {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawHeaders)) {
      if (!v.includes('${') && (CREDENTIAL_PATTERN.test(`${k}="${v}"`) || SENSITIVE_HEADER.test(k))) {
        const envVar = `${name}_${k}`.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
        headers[k] = /^bearer\s+/i.test(v) ? `Bearer \${${envVar}}` : `\${${envVar}}`;
        redacted.push(`${name}.headers.${k}`);
      } else {
        headers[k] = v;
      }
    }
    if (Object.keys(headers).length) server.headers = headers;
  }

  const envHttpHeaders = stringMap(raw.envHttpHeaders ?? raw.env_http_headers);
  if (envHttpHeaders) server.envHttpHeaders = envHttpHeaders;

  const bearer = typeof raw.bearerTokenEnvVar === 'string' ? raw.bearerTokenEnvVar : typeof raw.bearer_token_env_var === 'string' ? raw.bearer_token_env_var : undefined;
  if (bearer) server.bearerTokenEnvVar = bearer;

  if (raw.disabled === true || raw.enabled === false) server.disabled = true;

  if (Array.isArray(raw.variables) && raw.variables.length) server.variables = raw.variables;

  const startup = typeof raw.startupTimeoutSec === 'number' ? raw.startupTimeoutSec : typeof raw.startup_timeout_sec === 'number' ? raw.startup_timeout_sec : undefined;
  if (startup !== undefined) server.startupTimeoutSec = startup;

  const toolTimeout = typeof raw.toolTimeoutSec === 'number' ? raw.toolTimeoutSec : typeof raw.tool_timeout_sec === 'number' ? raw.tool_timeout_sec : undefined;
  if (toolTimeout !== undefined) server.toolTimeoutSec = toolTimeout;

  if (typeof raw.required === 'boolean') server.required = raw.required;

  const enabledTools = stringArray(raw.enabledTools ?? raw.enabled_tools);
  if (enabledTools?.length) server.enabledTools = enabledTools;

  const disabledTools = stringArray(raw.disabledTools ?? raw.disabled_tools);
  if (disabledTools?.length) server.disabledTools = disabledTools;

  const approval = typeof raw.defaultToolsApprovalMode === 'string' ? raw.defaultToolsApprovalMode : typeof raw.default_tools_approval_mode === 'string' ? raw.default_tools_approval_mode : undefined;
  if (approval) server.defaultToolsApprovalMode = approval;

  if (!server.command && !server.url) {
    throw new Error(`MCP server "${name}" must define either command or url.`);
  }
  return { server, redacted };
}

export function parseAntigravityMcp(text: string): Record<string, Record<string, unknown>> {
  const parsed = JSON.parse(text) as { mcpServers?: unknown };
  const servers = parsed?.mcpServers;
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return {};
  const result: Record<string, Record<string, unknown>> = {};
  for (const [name, entry] of Object.entries(servers as Record<string, unknown>)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const obj = entry as Record<string, unknown>;
    if ((typeof obj.command === 'string' && obj.command.trim()) || (typeof obj.url === 'string' && obj.url.trim()) || (typeof obj.serverUrl === 'string' && obj.serverUrl.trim())) {
      result[name] = obj;
    }
  }
  return result;
}

export function parseAntigravitySettings(text: string): Record<string, unknown> {
  const parsed = JSON.parse(text) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (SECRET_SETTING_KEY.test(key)) continue;
    out[key] = value;
  }
  return out;
}

// --- Minimal spec-compliant TOML reader ---

function stripTomlComment(line: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote === '"') {
      if (ch === '\\') { i++; continue; }
      if (ch === '"') quote = null;
    } else if (quote === "'") {
      if (ch === "'") quote = null;
    } else {
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '#') return line.slice(0, i);
    }
  }
  return line;
}

function unescapeBasicString(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] !== '\\') { out += raw[i]; continue; }
    const next = raw[++i];
    if (next === 'n') out += '\n';
    else if (next === 'r') out += '\r';
    else if (next === 't') out += '\t';
    else if (next === '\\') out += '\\';
    else if (next === '"') out += '"';
    else if (next === 'b') out += '\b';
    else if (next === 'f') out += '\f';
    else if (next === 'u') { out += String.fromCharCode(parseInt(raw.slice(i + 1, i + 5), 16)); i += 4; }
    else if (next === 'U') { out += String.fromCodePoint(parseInt(raw.slice(i + 1, i + 9), 16)); i += 8; }
    else out += next ?? '';
  }
  return out;
}

function splitDottedKeys(raw: string): string[] {
  const keys: string[] = [];
  let i = 0;
  while (i < raw.length) {
    while (i < raw.length && /\s/.test(raw[i])) i++;
    if (i >= raw.length) break;
    if (raw[i] === '"') {
      i++;
      let buf = '';
      while (i < raw.length && raw[i] !== '"') {
        if (raw[i] === '\\') { buf += raw[i] + (raw[i + 1] ?? ''); i += 2; }
        else { buf += raw[i++]; }
      }
      i++;
      keys.push(unescapeBasicString(buf));
    } else if (raw[i] === "'") {
      i++;
      const start = i;
      while (i < raw.length && raw[i] !== "'") i++;
      keys.push(raw.slice(start, i));
      i++;
    } else {
      const start = i;
      while (i < raw.length && raw[i] !== '.' && !/\s/.test(raw[i])) i++;
      keys.push(raw.slice(start, i));
    }
    while (i < raw.length && /\s/.test(raw[i])) i++;
    if (raw[i] === '.') i++;
  }
  return keys;
}

function findTopLevelEquals(line: string): number {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote === '"') {
      if (ch === '\\') { i++; continue; }
      if (ch === '"') quote = null;
    } else if (quote === "'") {
      if (ch === "'") quote = null;
    } else {
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '=') return i;
    }
  }
  return -1;
}

function bracketBalance(text: string): number {
  let depth = 0;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote === '"') {
      if (ch === '\\') { i++; continue; }
      if (ch === '"') quote = null;
    } else if (quote === "'") {
      if (ch === "'") quote = null;
    } else {
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '[' || ch === '{') depth++;
      else if (ch === ']' || ch === '}') depth--;
    }
  }
  return depth;
}

function parseTomlValue(raw: string): unknown {
  const s = raw.trim();
  if (!s) return '';
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s.startsWith('"') && s.endsWith('"')) return unescapeBasicString(s.slice(1, -1));
  if (s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1);
  if (s.startsWith('[')) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    const items: unknown[] = [];
    let cur = '';
    let depth = 0;
    let quote: '"' | "'" | null = null;
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i];
      if (quote === '"') {
        cur += ch;
        if (ch === '\\' && i + 1 < inner.length) { cur += inner[++i]; continue; }
        if (ch === '"') quote = null;
      } else if (quote === "'") {
        cur += ch;
        if (ch === "'") quote = null;
      } else {
        if (ch === '"' || ch === "'") { quote = ch; cur += ch; }
        else if (ch === '[' || ch === '{') { depth++; cur += ch; }
        else if (ch === ']' || ch === '}') { depth--; cur += ch; }
        else if (ch === ',' && depth === 0) {
          if (cur.trim()) items.push(parseTomlValue(cur));
          cur = '';
        } else cur += ch;
      }
    }
    if (cur.trim()) items.push(parseTomlValue(cur));
    return items;
  }
  if (s.startsWith('{')) {
    const inner = s.slice(1, -1).trim();
    const obj: Record<string, unknown> = {};
    if (!inner) return obj;
    const parts: string[] = [];
    let cur = '';
    let depth = 0;
    let quote: '"' | "'" | null = null;
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i];
      if (quote === '"') {
        cur += ch;
        if (ch === '\\' && i + 1 < inner.length) { cur += inner[++i]; continue; }
        if (ch === '"') quote = null;
      } else if (quote === "'") {
        cur += ch;
        if (ch === "'") quote = null;
      } else {
        if (ch === '"' || ch === "'") { quote = ch; cur += ch; }
        else if (ch === '[' || ch === '{') { depth++; cur += ch; }
        else if (ch === ']' || ch === '}') { depth--; cur += ch; }
        else if (ch === ',' && depth === 0) {
          if (cur.trim()) parts.push(cur);
          cur = '';
        } else cur += ch;
      }
    }
    if (cur.trim()) parts.push(cur);
    for (const part of parts) {
      const eq = findTopLevelEquals(part);
      if (eq < 0) continue;
      const keys = splitDottedKeys(part.slice(0, eq));
      if (!keys.length) continue;
      let target = obj;
      for (let i = 0; i < keys.length - 1; i++) {
        if (!target[keys[i]] || typeof target[keys[i]] !== 'object') target[keys[i]] = {};
        target = target[keys[i]] as Record<string, unknown>;
      }
      target[keys[keys.length - 1]] = parseTomlValue(part.slice(eq + 1));
    }
    return obj;
  }
  if (/^[+-]?\d+(?:_\d+)*$/.test(s)) return Number(s.replace(/_/g, ''));
  if (/^[+-]?\d+(?:_\d+)*(?:\.\d+(?:_\d+)*)?(?:[eE][+-]?\d+)?$/.test(s)) return Number(s.replace(/_/g, ''));
  return s;
}

function parseTomlDocument(text: string): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  let current: Record<string, unknown> | null = root;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const cleaned = stripTomlComment(lines[i]).trim();
    if (!cleaned) continue;
    if (cleaned.startsWith('[[')) {
      current = null;
      continue;
    }
    if (cleaned.startsWith('[') && cleaned.endsWith(']')) {
      const keys = splitDottedKeys(cleaned.slice(1, -1));
      let target = root;
      for (const key of keys) {
        if (!target[key] || typeof target[key] !== 'object' || Array.isArray(target[key])) target[key] = {};
        target = target[key] as Record<string, unknown>;
      }
      current = target;
      continue;
    }
    if (!current) continue;
    const eq = findTopLevelEquals(cleaned);
    if (eq < 0) continue;
    const keys = splitDottedKeys(cleaned.slice(0, eq));
    let rawVal = cleaned.slice(eq + 1).trim();
    while (bracketBalance(rawVal) > 0 && i + 1 < lines.length) {
      i++;
      rawVal += ' ' + stripTomlComment(lines[i]).trim();
    }
    if (!keys.length) continue;
    let target = current;
    for (let k = 0; k < keys.length - 1; k++) {
      if (!target[keys[k]] || typeof target[keys[k]] !== 'object' || Array.isArray(target[keys[k]])) target[keys[k]] = {};
      target = target[keys[k]] as Record<string, unknown>;
    }
    target[keys[keys.length - 1]] = parseTomlValue(rawVal);
  }
  return root;
}

export function parseCodexConfig(text: string): { mcpServers: Record<string, Record<string, unknown>>; settings: Record<string, unknown> } {
  const doc = parseTomlDocument(text);
  const mcpServers: Record<string, Record<string, unknown>> = {};
  const rawMcp = doc.mcp_servers;
  if (rawMcp && typeof rawMcp === 'object' && !Array.isArray(rawMcp)) {
    for (const [name, entry] of Object.entries(rawMcp as Record<string, unknown>)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const obj = entry as Record<string, unknown>;
      if ((typeof obj.command === 'string' && obj.command.trim()) || (typeof obj.url === 'string' && obj.url.trim())) {
        mcpServers[name] = obj;
      }
    }
  }
  const settings: Record<string, unknown> = {};
  for (const key of PORTABLE_CODEX_KEYS) {
    if (doc[key] !== undefined && !SECRET_SETTING_KEY.test(key)) settings[key] = doc[key];
  }
  if (doc.features && typeof doc.features === 'object' && !Array.isArray(doc.features) && Object.keys(doc.features).length) {
    settings.features = doc.features;
  }
  return { mcpServers, settings };
}

// --- Writers ---

function preserveSecrets(incoming: Record<string, string> | undefined, existing: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!incoming) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(incoming)) {
    if (v.includes('${') && existing?.[k] && !existing[k].includes('${')) out[k] = existing[k];
    else out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

export function writeAntigravityMcp(existingText: string | undefined, servers: McpServer[], managedNames: string[], home: string): string {
  const root: Record<string, unknown> = existingText ? (JSON.parse(existingText) as Record<string, unknown>) : {};
  const existingMcp = (root.mcpServers && typeof root.mcpServers === 'object' && !Array.isArray(root.mcpServers))
    ? (root.mcpServers as Record<string, Record<string, unknown>>)
    : {};
  const nextMcp: Record<string, unknown> = {};
  const incomingNames = new Set(servers.map(s => s.name));
  const managedSet = new Set(managedNames);

  for (const [name, entry] of Object.entries(existingMcp)) {
    if (!managedSet.has(name) && !incomingNames.has(name)) nextMcp[name] = entry;
  }

  for (const server of servers) {
    const prev = existingMcp[server.name];
    const entry: Record<string, unknown> = {};
    if (server.command) entry.command = fromPortablePath(server.command, home);
    if (server.args?.length) entry.args = server.args.map(a => fromPortablePath(a, home));
    const env = preserveSecrets(server.env, stringMap(prev?.env));
    if (env) entry.env = env;
    if (server.cwd) entry.cwd = fromPortablePath(server.cwd, home);
    if (server.url) entry.url = server.url;

    const prevHeaders = stringMap(prev?.headers);
    const headers: Record<string, string> = { ...(preserveSecrets(server.headers, prevHeaders) || {}) };
    const variables: unknown[] = Array.isArray(server.variables) ? [...server.variables] : [];
    const declaredVars = new Set(variables.map(v => (v && typeof v === 'object' ? (v as { name?: string }).name : undefined)).filter(Boolean));

    if (server.bearerTokenEnvVar && !headers.Authorization) {
      const existingAuth = prevHeaders?.Authorization;
      headers.Authorization = existingAuth && !existingAuth.includes('${') ? existingAuth : `Bearer \${${server.bearerTokenEnvVar}}`;
      if (!declaredVars.has(server.bearerTokenEnvVar)) {
        declaredVars.add(server.bearerTokenEnvVar);
        variables.push({ name: server.bearerTokenEnvVar, title: server.bearerTokenEnvVar, description: `Bearer token for ${server.name}` });
      }
    }
    if (server.envHttpHeaders) {
      for (const [hdr, envVar] of Object.entries(server.envHttpHeaders)) {
        if (!headers[hdr]) {
          const existingVal = prevHeaders?.[hdr];
          headers[hdr] = existingVal && !existingVal.includes('${') ? existingVal : `\${${envVar}}`;
        }
        if (!declaredVars.has(envVar)) {
          declaredVars.add(envVar);
          variables.push({ name: envVar, title: envVar, description: `Header ${hdr} for ${server.name}` });
        }
      }
    }
    if (Object.keys(headers).length) entry.headers = headers;
    if (variables.length) entry.variables = variables;
    if (server.disabled) entry.disabled = true;
    nextMcp[server.name] = entry;
  }

  root.mcpServers = nextMcp;
  return JSON.stringify(root, null, 2) + '\n';
}

function tomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
}

function tomlValue(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  if (Array.isArray(value)) return `[${value.map(tomlValue).join(', ')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined);
    return `{ ${entries.map(([k, v]) => `${tomlKey(k)} = ${tomlValue(v)}`).join(', ')} }`;
  }
  return JSON.stringify(String(value));
}

function formatCodexServerBlock(server: McpServer, existing: Record<string, unknown> | undefined, home: string): string {
  const lines: string[] = [`[mcp_servers.${tomlKey(server.name)}]`];
  if (server.command) lines.push(`command = ${tomlValue(fromPortablePath(server.command, home))}`);
  if (server.args?.length) lines.push(`args = ${tomlValue(server.args.map(a => fromPortablePath(a, home)))}`);
  if (server.cwd) lines.push(`cwd = ${tomlValue(fromPortablePath(server.cwd, home))}`);
  if (server.url) lines.push(`url = ${tomlValue(server.url)}`);
  if (server.bearerTokenEnvVar) lines.push(`bearer_token_env_var = ${tomlValue(server.bearerTokenEnvVar)}`);
  if (server.disabled) lines.push('enabled = false');
  if (server.required !== undefined) lines.push(`required = ${tomlValue(server.required)}`);
  if (server.startupTimeoutSec !== undefined) lines.push(`startup_timeout_sec = ${tomlValue(server.startupTimeoutSec)}`);
  if (server.toolTimeoutSec !== undefined) lines.push(`tool_timeout_sec = ${tomlValue(server.toolTimeoutSec)}`);
  if (server.enabledTools?.length) lines.push(`enabled_tools = ${tomlValue(server.enabledTools)}`);
  if (server.disabledTools?.length) lines.push(`disabled_tools = ${tomlValue(server.disabledTools)}`);
  if (server.defaultToolsApprovalMode) lines.push(`default_tools_approval_mode = ${tomlValue(server.defaultToolsApprovalMode)}`);

  const env = preserveSecrets(server.env, stringMap(existing?.env));
  if (env) lines.push(`env = ${tomlValue(env)}`);

  const headers = preserveSecrets(server.headers, stringMap(existing?.http_headers) || stringMap(existing?.headers));
  if (headers) lines.push(`http_headers = ${tomlValue(headers)}`);

  if (server.envHttpHeaders) lines.push(`env_http_headers = ${tomlValue(server.envHttpHeaders)}`);
  return lines.join('\n') + '\n';
}

export function writeCodexConfig(
  existingText: string | undefined,
  options: { servers?: McpServer[]; managedServers?: string[]; settings?: Record<string, unknown>; home: string }
): string {
  const source = existingText ?? '';
  const existingParsed = source ? parseCodexConfig(source) : { mcpServers: {}, settings: {} };
  const dropServers = new Set<string>([
    ...(options.managedServers || []),
    ...(options.servers ? options.servers.map(s => s.name) : [])
  ]);

  const lines = source ? source.split(/\r?\n/) : [];
  // Remove trailing empty string from trailing newline split so we re-emit cleanly
  if (lines.length && lines[lines.length - 1] === '') lines.pop();

  const out: string[] = [];
  let skippingMcp = false;
  let inFeatures = false;
  let seenFirstTable = false;
  let featuresFound = false;

  const settings = options.settings;
  const topSettings = settings ? Object.entries(settings).filter(([k]) => k !== 'features' && PORTABLE_CODEX_KEYS.has(k)) : [];
  const featureSettings = settings?.features && typeof settings.features === 'object' && !Array.isArray(settings.features)
    ? Object.entries(settings.features as Record<string, unknown>)
    : [];
  const writtenTop = new Set<string>();
  const writtenFeatures = new Set<string>();

  const flushRemainingTop = () => {
    for (const [k, v] of topSettings) {
      if (!writtenTop.has(k)) { out.push(`${tomlKey(k)} = ${tomlValue(v)}`); writtenTop.add(k); }
    }
  };
  const flushRemainingFeatures = () => {
    for (const [k, v] of featureSettings) {
      if (!writtenFeatures.has(k)) { out.push(`${tomlKey(k)} = ${tomlValue(v)}`); writtenFeatures.add(k); }
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = stripTomlComment(line).trim();

    if (trimmed.startsWith('[')) {
      if (!seenFirstTable) {
        if (settings) flushRemainingTop();
        seenFirstTable = true;
      }
      if (inFeatures && settings) {
        flushRemainingFeatures();
        inFeatures = false;
      }
      if (trimmed.startsWith('[[')) {
        skippingMcp = false;
        out.push(line);
        continue;
      }
      const keys = splitDottedKeys(trimmed.slice(1, -1));
      if (options.servers && keys[0] === 'mcp_servers' && keys[1] && dropServers.has(keys[1])) {
        skippingMcp = true;
        continue;
      }
      skippingMcp = false;
      if (keys.length === 1 && keys[0] === 'features') {
        inFeatures = true;
        featuresFound = true;
      }
      out.push(line);
      continue;
    }

    if (skippingMcp) continue;

    if (!seenFirstTable && settings && trimmed) {
      const eq = findTopLevelEquals(trimmed);
      if (eq > 0) {
        const key = splitDottedKeys(trimmed.slice(0, eq))[0];
        const match = topSettings.find(([k]) => k === key);
        if (match) {
          if (!writtenTop.has(key)) {
            out.push(`${tomlKey(key)} = ${tomlValue(match[1])}`);
            writtenTop.add(key);
          }
          while (bracketBalance(trimmed.slice(eq + 1)) > 0 && i + 1 < lines.length) {
            i++;
          }
          continue;
        }
      }
    }

    if (inFeatures && settings && trimmed) {
      const eq = findTopLevelEquals(trimmed);
      if (eq > 0) {
        const key = splitDottedKeys(trimmed.slice(0, eq))[0];
        const match = featureSettings.find(([k]) => k === key);
        if (match) {
          if (!writtenFeatures.has(key)) {
            out.push(`${tomlKey(key)} = ${tomlValue(match[1])}`);
            writtenFeatures.add(key);
          }
          continue;
        }
      }
    }

    out.push(line);
  }

  if (!seenFirstTable && settings) flushRemainingTop();
  if (inFeatures && settings) flushRemainingFeatures();
  if (settings && featureSettings.length && !featuresFound) {
    if (out.length && out[out.length - 1] !== '') out.push('');
    out.push('[features]');
    flushRemainingFeatures();
  }

  if (options.servers?.length) {
    for (const server of options.servers) {
      if (out.length && out[out.length - 1] !== '') out.push('');
      out.push(formatCodexServerBlock(server, existingParsed.mcpServers[server.name], options.home).trimEnd());
    }
  }

  return out.length ? out.join('\n').replace(/\n{3,}/g, '\n\n') + '\n' : '';
}

export function writeAntigravitySettings(existingText: string | undefined, settings: Record<string, unknown>): string {
  const root: Record<string, unknown> = existingText ? (JSON.parse(existingText) as Record<string, unknown>) : {};
  for (const [key, value] of Object.entries(settings)) {
    if (SECRET_SETTING_KEY.test(key)) continue;
    if (key === 'plugins' && value && typeof value === 'object' && !Array.isArray(value)) {
      const existingPlugins = (root.plugins && typeof root.plugins === 'object' && !Array.isArray(root.plugins))
        ? (root.plugins as Record<string, unknown>)
        : {};
      root.plugins = { ...existingPlugins, ...(value as Record<string, unknown>) };
    } else {
      root[key] = value;
    }
  }
  return JSON.stringify(root, null, 2) + '\n';
}
