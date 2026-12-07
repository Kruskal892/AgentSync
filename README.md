# AgentSync

A small, local-first VS Code extension for collecting AI skills, rules, instructions, and reviewed memory text, backing them up in a private GitHub repository, and installing compatible configurations into Codex and Google Antigravity. A theme-aware workspace and sidebar use plain HTML/CSS/JavaScript. No hosted backend, database, framework, runtime npm dependencies, or Git executable required. Identity sign-in temporarily listens on the local loopback interface for its OAuth callback.

## Install

Requires VS Code 1.100+ on a local desktop. In VS Code, run **Extensions: Install from VSIX…**, choose `agentsync-0.3.0.vsix`, and open the AgentSync Activity Bar icon. Click **Open workspace** for the full interface, or run **AgentSync: Open Workspace**. The native **File explorer** remains available below the dashboard. Use the same VSIX on your other computers. Private VSIX installation does not require a Marketplace publisher account. Keep the VSIX yourself; Settings Sync does not reliably distribute private extension packages.

Upgrade every computer to **0.3.0** before syncing shared instructions. Older versions cannot read the new `shared-instructions` format; version 0.1.0 also cannot read reviewed memory items. Existing skills/rules collections are kept as-is; no migration rewrites your original agent files.

## Workspace interface

- **Accounts:** accounts explicitly verified with ChatGPT/Google, manual nicknames, and local sources, grouped by provider. Connect accounts with **Continue with ChatGPT / Google**, or add a manual nickname. Verified identities show the returned email/name, verification time and expiry separately from import history. **More** offers source folders, provider-app handoff, identity unlinking, and source management.
- **Collection:** search/filter, open canonical files, merge `AGENTS.md` / `GEMINI.md`, enable/disable deployment, and install compatible items. File management and conflict decisions continue through native VS Code controls.
- **Local files:** see actual paths, select individual configurations, choose an account nickname for attribution, and import the selection. Search/filtering retains the selection; only the explicit selection is imported.
- **Sync & restore:** connect/switch GitHub accounts, choose a private repository, sync/push/pull, restore, install, export, and inspect local operation history. Creating a repository and uploading content still require their existing confirmations.
- **Preferences:** toggle change watching, open library/settings, and inspect detected integrations. Controls follow VS Code colors, keyboard focus, high contrast, and narrow sidebar layouts.

AgentSync runs on the UI/local machine, including when connected to a remote workspace. Remote/virtual workspace files are not scanned. Workspace Trust must be granted before activation.

## First import

1. Open your project and click **Scan Local Machine**. Scanning is read-only and never runs skill scripts.
2. Click **Import Local Configurations**, select the items, and confirm any name conflicts. Hover a discovered item to see its original path; click it to open its instructions.
3. Use **Import File / Folder** for a specific skill directory, a directory of skills, an agent configuration root, or a portable text file. Choose the file's actual format and global/project scope. **Add Scan Directory** remembers another discovery location.
4. Click a collection item to open/edit its canonical files, enable/disable it, or archive it. **Open Library** reveals the managed library folder.
5. Click **Install to Codex**, **Install to Antigravity**, or **Install to All Agents**. Project items ask for a destination workspace; cancelling that picker skips project items. If several instructions share a single `AGENTS.md`/`GEMINI.md` destination, choose which one to install or merge them first.

Full skill directories, assets, scripts, and provider metadata are copied. Byte-identical items of the same format and scope share a canonical copy. Different versions offer **Compare files**, **Keep existing**, **Use imported**, **Keep both**, and **Manually merge**. Keep both gives the second skill a unique directory and frontmatter name. Manual merges edit a separate saved copy before replacement.

Files with credential-like names, detected secret values, symlinks/junctions, unsafe Windows names, or excessive size are rejected as a whole configuration. Nothing is silently dropped from a skill. Review your selected content: heuristic secret detection cannot prove a file contains no sensitive information. Bundled/system/plugin caches, account databases, session history, and arbitrary agent home contents are not recursively imported.

## Merge AGENTS.md and GEMINI.md into one shared instruction file

1. Import both instruction files into the collection. Choose the same global/project scope, and combine only rules intended for the same project/environment.
2. In **Collection**, choose **Merge instructions** (or run **AgentSync: Merge AGENTS.md and GEMINI.md**). Select the two or more instruction items you want to combine.
3. Inspect the generated preview and choose **Merge & replace originals**. One canonical, **enabled** `shared-instructions` item is created, and the old separate `AGENTS.md` / `GEMINI.md` library items are archived/replaced. Identical documents and duplicate top-level sections are included once; differing sections retain their complete text, whitespace, Markdown/code blocks, and original rules.
4. Review/edit the canonical shared copy if needed. `AGENTS.override.md` and mixed scopes are excluded from merging.
5. Install the shared item. One canonical text deploys as **AGENTS.md for Codex / ChatGPT** and **GEMINI.md for Antigravity**, and redundant legacy `AGENTS.md` / `GEMINI.md` duplicates in the same scope are backed up and removed.

The merge operation itself never replaces either original. Original changes after a merge do not rewrite your reviewed shared copy automatically; merge again or edit it deliberately. Keep provider-only directives scoped appropriately during review. Existing additional instruction files (for example a separate Antigravity global `AGENTS.md`) may still be loaded by the provider; inspect those too when resolving behavioral contradictions.

## GitHub sync

1. Click **Connect GitHub** and authenticate using VS Code's built-in GitHub authentication. The `repo` scope is needed for private repositories; AgentSync never stores the token itself.
2. Click **Select / Create Repository**. Pick a private repository you can write to, enter `owner/repository`, or explicitly confirm creation of a new private repository. Use a dedicated repository. An existing empty repository needs a README commit first.
3. Click **Sync All**. AgentSync compares remembered source imports and edited managed installations, refreshes the canonical library, downloads the default branch, and asks you to resolve differing content or enabled states.
4. Review the item/file list in the **AgentSync** output channel and the canonical library, then explicitly approve **Upload collection**. Declining preserves local imports without uploading anything.

**Push Collection** also merges remote changes before upload, but does not rescan remembered sources. **Pull Collection** only downloads and merges. **Sync All** additionally updates previously configured installation destinations, including new compatible items. Initial deployment uses an Install command.

GitHub Git Database REST calls create blobs, a tree and a commit, then update the default branch with `force: false`. Concurrent remote changes reject the update; pull and retry. Unrelated remote files are preserved, not uploaded from your machine. Git history retains previous versions. Branch protection and organization authorization still apply. Offline errors preserve the local library; there is no background retry loop.

Only manifest-listed canonical files are uploaded. Original source paths, account nicknames, verified identity records, OAuth client configuration, origin mappings, installation records, tokens, backups, and conflict copies stay local. All enabled **and disabled** library files are backed up to GitHub; disabled only controls deployment.

### Edits and deletions

- Edit a canonical library file or an imported source, then Sync All. Differing content requires a choice; missing sources never delete canonical copies.
- Canonical files missing on disk stop synchronization. Restore the file or explicitly archive its collection item. Missing files are not treated as permission to delete remote data.
- **Remove from collection** archives the local copy and records an explicit removal for the next approved upload. Git history preserves remote versions. Other computers keep their local copies on pull; deliberately archive there too to avoid reintroducing a removed item.
- Disabling or archiving does **not** remove already installed agent files. Remove those manually when you want the agent to stop loading them. AgentSync never deletes original configurations.
- Backups are kept under the extension's global storage `backups/` directory. The canonical `agent-library/`, `backups/`, and `conflicts/` directories share a parent (visible through **Open Library**). No automatic pruning is performed.

## Accounts and ChatGPT

**Add account** creates a local nickname for ChatGPT, Codex, Antigravity, or another tool. Each nickname tracks its imported item count and last import. The **local** entries reflect discovered files and do not identify a signed-in account. Labelled accounts become **imported** after an import; removing a source requires confirmation and keeps the collection.

### Continue with ChatGPT

Use **Continue with ChatGPT** in the ChatGPT or Codex section, or verify an existing nickname through its button. The official local/open-source-client flow opens `auth.openai.com` in the system browser, registers AgentSync with a stable per-host ID on first use, and returns a code to a temporary `127.0.0.1` listener. Reverification of a saved identity reuses its issued client ID. AgentSync requests only `openid profile email`; it does not request offline access, plan usage, inference permissions, or cloud data.

The code exchange uses a fresh PKCE verifier; state and nonce are unique per attempt. Returned ID tokens are checked against the provider's published signing keys, expected issuer/client, expiry, and nonce before an identity is added to the list. Selecting another identity while reverifying an existing source is rejected; use the section's Continue button to add it separately. Provider availability or consent restrictions can still reject a registration; AgentSync reports failure rather than accepting an unverified profile.

### Continue with Google (Antigravity source identity)

Google requires a Desktop OAuth client registered **for AgentSync**. Since this private extension has no shared Google client, configure your own once per computer:

1. In [Google Cloud Console](https://console.cloud.google.com/apis/credentials), select/create a project.
2. Configure Google Auth Platform's branding and audience/consent screen. For an external app in testing, add the Google accounts you intend to use as test users; honor organization restrictions.
3. Create an OAuth client with application type **Desktop app**, named AgentSync. Download that client's JSON. Do not use a service account, web application client, or Antigravity's OAuth client.
4. In AgentSync **Preferences → Configure Google** (also offered on first Google sign-in), choose **Import Desktop client JSON** and select the downloaded file.
5. Click **Continue with Google**, choose the account in Google's own browser UI, and approve identity scopes. The verified email appears in AgentSync after token validation. Repeat to add other Google accounts.

The client ID and optional Desktop client secret are kept in **VS Code SecretStorage**, outside the library. The original downloaded JSON is left where you saved it; do not commit it. Google uses its documented installed-app loopback + PKCE flow and `prompt=select_account` with `openid profile email` only. Google identity verification does not sign in Antigravity or authorize its configuration APIs.

### Identity list, session boundaries, and privacy

The list contains accounts explicitly connected to AgentSync, plus saved/manual sources. It cannot enumerate every account in your browser or another extension. Identities are keyed by issuer, subject, OAuth client and source provider; matching email alone never links accounts. ChatGPT and Codex sources can intentionally reference the same underlying identity while maintaining separate import histories.

AgentSync retains the validated basic identity, issued client ID, verification timestamp and expiry locally. **Access tokens, refresh tokens, authorization codes, PKCE verifiers, and raw ID tokens are discarded** after the identity check; there is no silent refresh or background provider API access. Expired identity checks require **Verify again**. **More → Forget verified identity** removes only AgentSync's local link, retaining the import source and files; it does not sign out other apps or revoke provider consent. Manage/revoke authorized app access in the provider's own account settings when needed.

**More → Open provider app** still hands off to `chatgpt.openSidebar`, `antigravity.signIn`, or the official provider page. That handoff records only “sign-in opened”; it is separate from AgentSync identity verification. After switching the actual agent's account, return and **Scan & import** the desired local files. No passwords, cookies, or existing extension tokens are inspected.

Local configurations are often shared across signed-in accounts. AgentSync cannot infer which account created them. Use **More → Source folders** to assign separate local directories when you have copies from different accounts/machines; account imports then filter to those directories. Otherwise you explicitly select from shared local discovery. **Other tool** supports manual imports without pretending to have a login integration.

OpenAI does have a [Skills API](https://developers.openai.com/api/reference/resources/skills/methods/list) for skills in an **API project**. That is a separate store and authentication model; it does not establish access to your ChatGPT account's instructions or Codex's local files. API-project skill management is outside this extension's scope. Antigravity's documented sign-in authenticates its own clients; it does not document a third-party account-configuration export API used by this extension.

ChatGPT custom instructions can be copied into a `.md` or `.txt` file and imported as custom instructions. Whole ChatGPT export archives/JSON and conversations are deliberately not imported. **Export Portable Collection** produces complete skill directories and text in a new folder. For ChatGPT, use its official desktop import flow where supported, or package/distribute skills as official plugins; apply custom instructions manually in Personalization. This extension does not install anything into a ChatGPT cloud account. Provider-specific scripts and MCP dependencies may still require manual setup.

### Reviewed memory text

Use **Import memory text** on the Accounts page, or **More → Import reviewed memory text** for a specific account. Select one `.md` or `.txt` file. AgentSync opens it in the editor and waits for **Import reviewed text** after you inspect it. Unsaved edits or changed content require saving/reviewing again; credential screening still applies. Only that reviewed snapshot is copied.

Memory text is a new **memories** collection type, stored in `memories/<id>/<file>`. It is backed up/restored with the library after the usual upload confirmation, which explicitly counts memory items. It is **archive-only**: it is never installed into `~/.codex/memories`, `memories_v2`, Antigravity state, or a ChatGPT cloud memory store. Memory originals are not watched or automatically re-imported; changes require another explicit review/import. Account nicknames remain local.

Official OpenAI documentation distinguishes ChatGPT web memory from the Codex host's local generated memory store. AgentSync does not claim a provider sign-in grants a cloud-memory export API. You can manually save the specific memory text you wish to carry, review it, and archive it here. No conversations, subscriptions, tokens, session databases, or entire memory directories are swept into the collection.

## Restore another computer

1. Install the same VSIX and your preferred AI extensions.
2. Connect GitHub and select the same private repository.
3. Click **Restore All**: pull/validate the library, resolve any local conflicts, and confirm local installation. Select a workspace for project-scoped items.
4. Review the installed/skipped report in **AgentSync** output. Restart the agents if they do not detect new files. Account nicknames and local source mappings can be recreated on this computer; they are intentionally not shared.

Installed extension IDs/versions are shown in **Local Machine**. Compatible directories can be prepared even before a provider extension is installed. Unsupported formats remain available for portable export.

## Optional automatic sync

Enable `agentsync.autoSync` in **Open Settings**. AgentSync watches the canonical collection, remembered import sources, and managed installations, debounces changes, and offers **Sync All**. It still asks for upload approval and conflicts; it never uploads unattended. Missing/deleted source files retain their canonical copy. Watching is local to this VS Code profile while VS Code is running. Use a manual scan/import to discover entirely new, previously unimported skills.

## Supported locations and formats

Paths checked against official documentation on **2026-11-11**, and the installed `openai.chatgpt` **26.1021.22027** / `google.google-antigravity` **1.11.0** extension manifests (Antigravity README also documents `~/.gemini/config`). Other versions can use the path overrides below.

| Configuration | Discovery | Install |
| --- | --- | --- |
| Codex skills | `~/.agents/skills`, legacy `~/.codex/skills`, project `.agents/skills`, project `.codex/skills` | `~/.agents/skills` or chosen project `.agents/skills` (cleans legacy duplicates) |
| Codex MCP & settings | `$CODEX_HOME/config.toml` (`[mcp_servers.*]` & portable top-level/feature keys), project `.codex/config.toml` | Merged into `$CODEX_HOME/config.toml` or project `.codex/config.toml`, preserving `[projects.*]` and local secrets |
| Codex instructions | `$CODEX_HOME/AGENTS.md`, `AGENTS.override.md`, project `AGENTS.md` / override | Codex home or selected project root |
| Codex command rules | Codex home / project `.codex/rules/*.rules` | Same provider-specific location; no conversion to Markdown |
| Codex agents | Codex home / project `.codex/agents/*.toml` | Same provider-specific location |
| Antigravity skills | `~/.gemini/config/skills`, legacy `~/.gemini/antigravity/skills`, `~/.gemini/skills`, project `.agents/skills` / `.agent/skills` | `~/.gemini/config/skills` or selected project `.agents/skills` (skips skills already in active plugins) |
| Antigravity MCP & settings | `~/.gemini/config/mcp_config.json`, project `.agents/mcp_config.json`, `~/.gemini/config/config.json` | Merged into `mcp_config.json` / `config.json`, preserving local secrets |
| Antigravity instructions | `~/.gemini/{AGENTS,GEMINI}.md`, config equivalents, project root / `.agents` equivalents | `~/.gemini/GEMINI.md` or selected project root |
| Shared instructions | Created by **Merge instructions** from selected library items | One canonical text → Codex/ChatGPT `AGENTS.md`, Antigravity `GEMINI.md` (replaces old separate items) |
| Antigravity rules | config / project `.agents/rules/*.md` (legacy `.agent` discovered too) | config / project `.agents/rules`; original trigger frontmatter retained |
| Antigravity workflows | config / project `.agents/workflows/*.md` and legacy `.agent` | Same format/location; workflows are legacy in current docs |
| Antigravity agents | config / project `.agents/agents/*.md` | Same provider-specific location; directory-based agents require manual export |
| Other text / ChatGPT instructions | Explicit file selection only | Export/manual application |

Within a repository, workspace scanning also checks parents up to the nearest repository root. It does not recursively scan every project on the disk. Open each project or add its configuration directory. `.system` skills and downloaded plugin caches are intentionally excluded. Codex-specific command policies, Antigravity activation rules, agents and workflows are not converted between providers. Generic skill packages are marked portable, but their scripts/connectors may depend on a particular provider.

Settings (all machine/profile scoped):

| Setting | Default |
| --- | --- |
| `agentsync.codexHome` | `CODEX_HOME` or `~/.codex` |
| `agentsync.codexSkillsPath` | `~/.agents/skills` |
| `agentsync.antigravityHome` | `~/.gemini/config` (rules/skills/workflows/agents root; global instruction files use its parent) |
| `agentsync.extraDirectories` | `[]` |
| `agentsync.autoSync` | `false` |
| `agentsync.autoSyncDelay` | `10` seconds |
| `agentsync.installAfterSync` | `true` (previously chosen destinations) |

Limits: **5 MiB/file**, **1,500 files**, **25 MiB per library upload/download**, **1,000 manifest items**. Symlinked skills must be imported from their real directory instead. Literal credential values in MCP `env`/`headers` are redacted to `${VAR}` placeholders on import and preserved locally on install. The extension copies files, never runs scripts, and preserves executable metadata in the shared manifest; Windows does not have POSIX executable bits.

## Development and verification

```powershell
npm ci --ignore-scripts
npm test
npm run test:host
npm run package
```

`npm test` compiles strict TypeScript and runs permanent Node tests against isolated temporary fixtures. `npm run test:host` uses the locally installed VS Code (override `VSCODE_EXECUTABLE` if needed), isolated user data/extensions, and fixture home/workspace under `.test-host`. It checks real activation, command registration, scanning, account-source creation, sidebar construction, and the dashboard's JavaScript render acknowledgment. F5 starts a development extension host. No test writes to real provider configuration directories or GitHub. The VSIX excludes sources, tests, caches, and npm dependencies.

The permanent tests include loopback OAuth transactions with mocked provider responses and locally signed test JWTs, rejection of invalid signatures/state/nonce/client/claims, cancellation, account-linking boundaries, and instruction-content preservation/deployment backups. No test signs in a real provider account. Live provider consent/sign-in, GitHub OAuth/push/pull, and agent-side loading require your explicit actions; mocks do not establish those integrations work with your account. Review Output → AgentSync for failures. No lint step is configured. The webview has a restrictive content-security policy, local resources only, validated/allowlisted messages, and inserts names/paths as text rather than HTML. Account history and activity are local to the VS Code profile.

Official references:

- [Codex and ChatGPT skills](https://learn.chatgpt.com/docs/build-skills)
- [Codex instructions](https://learn.chatgpt.com/docs/agent-configuration/agents-md), [command rules](https://learn.chatgpt.com/docs/agent-configuration/rules), [custom agents](https://learn.chatgpt.com/docs/agent-configuration/subagents)
- [ChatGPT official import](https://learn.chatgpt.com/docs/import) and [skills/plugins](https://learn.chatgpt.com/docs/skills-and-plugins)
- [ChatGPT/Codex memory stores and controls](https://learn.chatgpt.com/docs/customization/memories) and [provider authentication](https://learn.chatgpt.com/docs/auth)
- [ChatGPT local/open-source client registration and sign-in](https://developers.openai.com/siwc/token-sharing-open-source/sign-in), [identity versus plan permissions](https://developers.openai.com/siwc/token-sharing-open-source), and [identity validation](https://developers.openai.com/siwc/website)
- [Google installed-app OAuth](https://developers.google.com/identity/protocols/oauth2/native-app) and [OpenID discovery](https://accounts.google.com/.well-known/openid-configuration)
- [Antigravity skills](https://antigravity.google/docs/skills), [rules](https://antigravity.google/docs/rules), [custom agents](https://antigravity.google/docs/subagents), [workflow migration](https://antigravity.google/docs/migration/workflows-to-skills)
- [VS Code authentication API](https://code.visualstudio.com/api/references/vscode-api#authentication) and [GitHub reference updates](https://docs.github.com/en/rest/git/refs#update-a-reference)
