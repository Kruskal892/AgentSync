const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');

async function main() {
  const root = path.resolve(__dirname, '..');
  const sandbox = path.join(root, '.test-host');
  const workspace = path.join(sandbox, 'workspace');
  const home = path.join(sandbox, 'home');
  await fs.mkdir(path.join(workspace, '.agents/skills/smoke'), { recursive: true });
  await fs.mkdir(home, { recursive: true });
  await fs.writeFile(path.join(workspace, '.agents/skills/smoke/SKILL.md'), '---\nname: smoke\ndescription: AgentSync smoke fixture\n---\nTest fixture only.\n');
  await fs.writeFile(path.join(workspace, 'AGENTS.md'), 'AgentSync extension-host test fixture.\n');
  const executable = process.env.VSCODE_EXECUTABLE || path.join(process.env.LOCALAPPDATA, 'Programs/Microsoft VS Code/Code.exe');
  const packaged = process.argv.includes('--packaged');
  const harness = path.join(sandbox, 'harness');
  if (packaged) {
    await fs.mkdir(harness, { recursive: true });
    await fs.writeFile(path.join(harness, 'package.json'), JSON.stringify({ name: 'agentsync-test-harness', publisher: 'agentsync-local', version: '0.0.0', engines: { vscode: '^1.100.0' }, main: './main.js', activationEvents: ['*'] }));
    await fs.writeFile(path.join(harness, 'main.js'), 'exports.activate = () => {};\n');
  }
  const env = { ...process.env, USERPROFILE: home, HOME: home, CODEX_HOME: path.join(home, '.codex') };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(executable, [
    '--new-window', ...(packaged ? [] : ['--disable-extensions']), '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes',
    '--user-data-dir', path.join(sandbox, 'user'), '--extensions-dir', path.join(sandbox, 'extensions'),
    '--extensionDevelopmentPath', packaged ? harness : root, '--extensionTestsPath', path.join(root, 'out/test/extensionHost.js'), workspace
  ], { env, stdio: 'inherit', windowsHide: true });
  const timeout = setTimeout(() => { child.kill(); console.error('Extension-host test timed out.'); process.exitCode = 1; }, 90_000);
  child.on('error', error => { clearTimeout(timeout); console.error(error.message); process.exitCode = 1; });
  child.on('exit', code => { clearTimeout(timeout); process.exitCode = code ?? 1; });
}
main().catch(error => { console.error(error); process.exitCode = 1; });
