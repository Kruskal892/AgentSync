(() => {
  'use strict';
  const vscode = acquireVsCodeApi();
  const previous = vscode.getState() || {};
  let state;
  let page = ['accounts', 'collection', 'local', 'sync', 'settings'].includes(previous.page) ? previous.page : 'accounts';
  let query = previous.query || '';
  let kind = 'all';
  let provider = 'all';
  let sourceAccount = '';
  let selected = new Set();
  let interfaceError = '';
  const root = document.getElementById('app');
  const dialog = document.getElementById('account-dialog');
  const form = document.getElementById('account-form');
  function node(tag, className, text) {
    const result = document.createElement(tag);
    if (className) result.className = className;
    if (text !== undefined) result.textContent = text;
    return result;
  }
  function add(parent, ...children) { parent.append(...children.filter(Boolean)); return parent; }
  function date(value) { return value ? new Date(value).toLocaleString() : 'Not yet'; }
  function providerName(id) { return state.providers.find(p => p.id === id)?.name || id; }
  function send(action, payload = {}) {
    if (state?.busy) return;
    interfaceError = '';
    vscode.postMessage({ action, ...payload });
  }
  function button(label, action, payload = {}, variant = '') {
    const result = node('button', variant, label);
    result.type = 'button';
    result.disabled = !!state?.busy;
    result.dataset.focus = `${action}:${payload.accountId || payload.itemId || payload.provider || label}`;
    result.addEventListener('click', () => send(action, payload));
    return result;
  }
  function localButton(label, handler, className = 'secondary') {
    const result = node('button', className, label); result.type = 'button'; result.addEventListener('click', handler); return result;
  }
  function openAccount(providerId) {
    if (state.busy) return;
    document.getElementById('form-error').textContent = '';
    document.getElementById('provider').value = providerId || 'chatgpt';
    dialog.showModal(); document.getElementById('nickname').focus();
  }
  function notice(title, text, error = false) {
    const result = node('div', `notice${error ? ' error' : ''}`); result.setAttribute('role', error ? 'alert' : 'note');
    return add(result, node('strong', '', title), node('p', '', text));
  }
  function heading(title, description, ...buttons) {
    return add(node('div', 'page-head'), add(node('div'), node('h1', '', title), node('p', 'description', description)), add(node('div', 'actions'), ...buttons));
  }
  function empty(title, text, ...buttons) { return add(node('div', 'empty'), node('h3', '', title), node('p', '', text), add(node('div', 'actions'), ...buttons)); }
  function selectControl(label, options, value, change) {
    const select = node('select'); select.setAttribute('aria-label', label); select.dataset.focus = label;
    for (const [id, title] of options) { const option = node('option', '', title); option.value = id; select.append(option); }
    select.value = value; select.addEventListener('change', () => change(select.value)); return select;
  }
  function tools() {
    const search = node('input'); search.type = 'search'; search.placeholder = 'Search by name or source…'; search.value = query; search.setAttribute('aria-label', 'Search configurations'); search.dataset.focus = 'search';
    search.addEventListener('input', () => { query = search.value; render(); });
    return add(node('div', 'tools'), search,
      selectControl('Configuration type', [['all', 'All types'], ...['skills', 'mcp', 'settings', 'rules', 'instructions', 'workflows', 'agents', 'memories', 'other'].map(k => [k, k === 'mcp' ? 'MCP' : k[0].toUpperCase() + k.slice(1)])], kind, value => { kind = value; render(); }),
      selectControl('Provider filter', [['all', 'All providers'], ...state.providers.map(p => [p.id, p.name])], provider, value => { provider = value; render(); }));
  }
  function matches(item) { return (kind === 'all' || kind === item.kind) && (provider === 'all' || provider === item.provider) && `${item.name} ${providerName(item.provider)} ${item.path || ''}`.toLowerCase().includes(query.toLowerCase()); }
  function accountsPage(main) {
    add(main, heading('Accounts & sources', 'Bring configurations from each account into one collection.', localButton('Add account', () => openAccount(), '')),
      notice('Verify identity, then import', 'Continue with ChatGPT or Google verifies the accounts you connect to AgentSync. Skills, rules, and reviewed memory text are imported separately; identity sign-in does not unlock cloud configuration data.'));
    for (const source of state.providers) {
      const accounts = state.accounts.filter(a => a.provider === source.id);
      if (source.id === 'manual' && !accounts.length) continue;
      const section = node('section', 'section');
      const title = add(node('div', 'provider-title'), node('span', 'provider-mark', source.initial), add(node('div'), node('h2', '', source.name), node('p', 'provider-note', source.id === 'manual' ? 'Manual import' : source.id === 'claude' ? 'Claude Code local imports' : source.id === 'antigravity' ? 'Google identity / Desktop OAuth setup required' : 'ChatGPT identity / local imports')));
      const canOAuth = ['chatgpt', 'codex', 'antigravity'].includes(source.id);
      const providerActions = add(node('div', 'actions'), canOAuth ? button(source.id === 'antigravity' ? 'Continue with Google' : 'Continue with ChatGPT', 'authenticate', { provider: source.id }, 'secondary') : null, localButton('Add nickname', () => openAccount(source.id), 'text'));
      add(section, add(node('div', 'section-heading'), title, providerActions), node('p', 'provider-description', source.description));
      if (!accounts.length) add(section, add(node('div', 'empty inline'), node('p', '', `No ${source.name} accounts saved yet.`), localButton(`Add ${source.name} account`, () => openAccount(source.id))));
      for (const account of accounts) {
        const current = account.identity && Date.parse(account.identity.expiresAt) > Date.now();
        const badge = account.identity ? current ? 'Identity verified' : 'Reverification needed' : account.status === 'local' ? 'Account unknown' : account.status === 'imported' ? 'Imported source' : 'Nickname only';
        const details = add(node('div'), add(node('div', 'account-name'), node('h3', '', account.label), node('span', 'badge', badge)), node('p', 'account-detail', `${account.count} imported items. Last import: ${date(account.lastImportedAt)}.`));
        if (account.identity) details.append(node('p', 'account-detail', `${account.identity.email || account.identity.name || 'Provider identity'}${account.identity.email && !account.identity.emailVerified ? ' (email unverified)' : ''}. Identity checked: ${date(account.identity.verifiedAt)}. Valid until: ${date(account.identity.expiresAt)}.`));
        if (account.loginOpenedAt) details.append(node('p', 'account-detail', `Sign-in opened ${date(account.loginOpenedAt)}. Login status is managed by ${source.name}.`));
        for (const directory of account.directories) details.append(node('p', 'account-detail path', directory));
        const actions = add(node('div', 'actions'), canOAuth ? button(account.identity ? 'Verify again' : source.id === 'antigravity' ? 'Continue with Google' : 'Continue with ChatGPT', 'signIn', { accountId: account.id }, 'secondary') : null,
          button('Scan & import', 'syncAccount', { accountId: account.id }), button('Import files', 'importFiles', { accountId: account.id }, 'secondary'), button('More', 'accountFolders', { accountId: account.id }, 'text'));
        add(section, add(node('div', 'account-row'), details, actions));
      }
      main.append(section);
    }
    add(main, add(node('section', 'section'), add(node('div', 'section-heading'), node('h2', '', 'Reviewed memories'), button('Import memory text', 'importMemories', {}, 'secondary')),
      node('p', 'provider-description', 'Import only the memory text you choose and review. It stays in your portable collection and can be backed up to GitHub. Provider memory databases are left unchanged.')));
  }
  function collectionPage(main) {
    add(main, heading('Your collection', 'The canonical files you choose to carry between accounts and computers.', button('Merge instructions', 'mergeInstructions', {}, 'secondary'), button('Import files', 'importFiles', {}, 'secondary'), button('Install to agents', 'install')),
      tools());
    if (!state.items.length) { add(main, empty('Start with the skills you already use', 'Scan your machine or import a complete skill folder. Original files stay in place.', button('Scan local files', 'scan'), button('Import files', 'importFiles', {}, 'secondary'))); return; }
    const items = state.items.filter(matches);
    main.append(node('p', 'count-label', `${items.length} of ${state.items.length} items`));
    for (const item of items) {
      const title = add(node('div'), node('strong', 'item-title', item.name), node('small', '', `${providerName(item.provider)} · ${item.fileCount} ${item.fileCount === 1 ? 'file' : 'files'}${item.kind === 'memories' ? ' · Archive only' : item.enabled ? '' : ' · Disabled'}`));
      add(main, add(node('div', 'item-row'), title, node('span', 'muted item-kind', item.kind), node('span', 'muted item-scope', item.scope), add(node('div', 'item-actions'), button('Open', 'manageItem', { itemId: item.id }, 'text'), button(item.enabled ? 'Disable' : 'Enable', 'toggleItem', { itemId: item.id }, 'text'))));
    }
    if (!items.length) main.append(empty('No matching items', 'Try a different search or filter.'));
    add(main, add(node('section', 'section'), notice('Keep an original copy', 'Disabling or archiving an item prevents future deployment. Files already installed in an agent stay in place until you remove them manually.')));
  }
  function localPage(main) {
    add(main, heading('Local files', 'Discover supported configurations without changing the originals.', button('Add folder', 'addDirectory', {}, 'secondary'), button('Scan again', 'scan')), tools());
    const files = state.discovered.filter(matches);
    const source = selectControl('Import under account', [['', 'No account label'], ...state.accounts.map(a => [a.id, `${providerName(a.provider)} / ${a.label}`])], sourceAccount, value => { sourceAccount = value; render(); });
    const selectAll = node('input'); selectAll.type = 'checkbox'; selectAll.dataset.focus = 'selectAll'; selectAll.checked = files.length > 0 && files.every(f => selected.has(f.id)); selectAll.indeterminate = files.some(f => selected.has(f.id)) && !selectAll.checked;
    selectAll.setAttribute('aria-label', 'Select all visible files'); selectAll.addEventListener('change', () => { for (const file of files) { if (selectAll.checked) selected.add(file.id); else selected.delete(file.id); } render(); });
    const importButton = button(`Import selected (${selected.size})`, 'importSelection', { ids: [...selected], accountId: sourceAccount || undefined }); importButton.disabled = state.busy || !selected.size;
    add(main, source, add(node('div', 'selection-bar'), add(node('label'), selectAll, node('span', '', `${files.length} discovered items`)), importButton));
    for (const file of files) {
      const check = node('input'); check.type = 'checkbox'; check.dataset.focus = `file:${file.id}`; check.checked = selected.has(file.id); check.setAttribute('aria-label', `Select ${file.name}`); check.disabled = state.busy;
      check.addEventListener('change', () => { if (check.checked) selected.add(file.id); else selected.delete(file.id); render(); });
      add(main, add(node('div', 'file-row'), check, add(node('div'), node('strong', '', file.name), node('small', '', `${providerName(file.provider)} · ${file.kind} · ${file.scope}`), node('small', 'path', file.path)), node('span', 'badge', file.kind)));
    }
    if (!files.length) main.append(empty('No local files match', 'Open a project, scan again, or add the folder where your skills are stored.', button('Add scan folder', 'addDirectory', {}, 'secondary')));
  }
  function operation(title, description, label, action) { return add(node('div', 'operation'), add(node('div'), node('h3', '', title), node('p', '', description)), button(label, action, {}, 'secondary')); }
  function syncPage(main) {
    add(main, heading('Sync & restore', 'Back up the collection to your private repository, then deploy compatible files.', button('Sync all', 'sync')));
    const connection = add(node('div', 'connection'), node('h3', '', state.github ? `GitHub / ${state.github}` : 'Connect your GitHub account'), node('p', '', state.github ? 'Authenticated through VS Code. Your token stays with VS Code.' : 'Sign in and select a private repository to carry this collection to your other computers.'), add(node('div', 'actions'), button(state.github ? 'Switch account' : 'Connect GitHub', state.github ? 'switchGithub' : 'connect'), button(state.repository ? 'Change repository' : 'Select repository', 'repository', {}, 'secondary')));
    const details = node('dl', 'details');
    for (const [label, value] of [['Repository', state.repository || 'Not selected'], ['Last sync', date(state.lastSync)], ['Status', state.status]]) add(details, node('dt', '', label), node('dd', '', value));
    const operations = add(node('div'), connection, details,
      operation('Pull collection', 'Download and merge remote changes. Resolve differing content before replacing anything.', 'Pull', 'pull'),
      operation('Push collection', 'Review the canonical collection, merge remote changes, and approve the upload.', 'Push', 'push'),
      operation('Restore this computer', 'Pull the library and install compatible configurations into your agents.', 'Restore all', 'restore'),
      operation('Install local collection', 'Deploy compatible skills and rules without needing a GitHub connection.', 'Install', 'install'),
      operation('Export portable files', 'Make a separate copy of skill folders, instructions, and reviewed memory text.', 'Export', 'export'));
    const history = add(node('aside'), node('h2', '', 'Recent activity'));
    if (!state.activity.length) history.append(node('p', 'provider-description', 'Your scans, imports, and sync operations will appear here.'));
    for (const event of state.activity.slice(0, 10)) add(history, add(node('div', 'activity-row'), node('strong', '', `${event.failed ? 'Failed: ' : ''}${event.action}`), node('p', 'muted', event.detail), node('small', '', date(event.at))));
    add(main, add(node('div', 'sync-layout'), operations, history));
  }
  function settingsPage(main) {
    add(main, heading('Preferences', 'Control local discovery and when AgentSync offers to synchronize.', button('Open VS Code settings', 'settings', {}, 'secondary')));
    const checkbox = node('input'); checkbox.type = 'checkbox'; checkbox.checked = state.autoSync; checkbox.disabled = state.busy; checkbox.setAttribute('aria-label', 'Watch for configuration changes'); checkbox.addEventListener('change', () => send('autoSync', { enabled: checkbox.checked }));
    add(main, add(node('label', 'setting'), checkbox, add(node('div'), node('strong', '', 'Watch for configuration changes'), node('p', '', 'Watch the library, remembered sources, and managed installations. Every upload still needs your approval.'))),
      operation('Canonical library', 'Open the folder containing the portable collection. Backups are stored alongside it.', 'Open folder', 'openLibrary'),
      operation('Extra scan locations', 'Add another local skill root or supported agent configuration directory.', 'Add folder', 'addDirectory'),
      operation('Google sign-in setup', 'Import the OAuth client JSON for your own Google Desktop app. Its client secret stays in VS Code SecretStorage.', 'Configure Google', 'configureGoogle'),
      notice('Private by default', 'Account nicknames, original paths, and sign-in history stay on this computer. Reviewed memory text is collection content and is included when you approve an upload.'));
    const extensions = add(node('section', 'section'), node('h2', '', 'Installed integrations'));
    for (const extension of state.extensions) extensions.append(node('p', 'provider-description', extension));
    main.append(extensions);
  }
  function render() {
    if (!state) return;
    const focused = document.activeElement;
    const focusKey = focused?.dataset?.focus;
    const caret = focused instanceof HTMLInputElement && ['text', 'search'].includes(focused.type) ? focused.selectionStart : null;
    root.replaceChildren();
    const header = add(node('header', 'app-header'), add(node('div', 'brand'), node('span', 'brand-mark', '⇄'), add(node('div'), node('div', 'brand-name', 'AgentSync'), node('span', 'brand-note', 'Your portable AI workspace'))),
      add(node('div', 'actions header-actions'), button('Open workspace', 'openDashboard', {}, 'secondary sidebar-open'), button('Scan local', 'scan', {}, 'secondary'), button(state.busy ? 'Working…' : 'Sync all', 'sync')));
    const rail = node('nav', 'rail'); rail.setAttribute('aria-label', 'AgentSync sections');
    for (const [id, label, count] of [['accounts', 'Accounts', state.accounts.length], ['collection', 'Collection', state.items.length], ['local', 'Local files', state.discovered.length], ['sync', 'Sync & restore', state.github ? '✓' : ''], ['settings', 'Preferences', '']]) {
      const link = localButton('', () => { page = id; query = ''; kind = provider = 'all'; render(); }, 'nav-button');
      link.setAttribute('aria-current', page === id ? 'page' : 'false'); link.dataset.focus = `nav:${id}`; add(link, node('span', '', label), node('span', 'nav-count', String(count))); rail.append(link);
    }
    add(rail, add(node('div', 'rail-bottom'), button('Open library', 'openLibrary', {}, 'text'), node('p', '', 'Files stay local until you approve an upload.')));
    const main = node('main', 'main');
    const flow = node('div', 'flow');
    for (const [index, label] of [`${state.accounts.length} account sources`, `${state.items.length} collected items`, state.repository || 'GitHub not configured', 'Local agents'].entries()) { if (index) flow.append(node('span', 'flow-separator', '›')); flow.append(node(index === 1 ? 'strong' : 'span', '', label)); }
    main.append(flow);
    if (interfaceError || state.error) main.append(notice('Action needs attention', interfaceError || state.error, true));
    ({ accounts: accountsPage, collection: collectionPage, local: localPage, sync: syncPage, settings: settingsPage })[page](main);
    const status = node('div', 'status-bar'); status.setAttribute('role', 'status'); status.setAttribute('aria-live', 'polite'); if (state.busy) status.append(node('span', 'busy-dot')); status.append(document.createTextNode(state.busy ? 'Finishing the current operation…' : state.status)); main.append(status);
    add(root, header, add(node('div', 'shell'), rail, main));
    for (const control of form.querySelectorAll('button, input, select')) control.disabled = state.busy;
    if (focusKey && !dialog.open) {
      const next = [...root.querySelectorAll('[data-focus]')].find(element => element.dataset.focus === focusKey);
      if (next) { next.focus({ preventScroll: true }); if (caret !== null && next instanceof HTMLInputElement) next.setSelectionRange(caret, caret); }
    }
    vscode.setState({ page, query });
  }
  form.addEventListener('submit', event => { event.preventDefault(); send('addAccount', { provider: document.getElementById('provider').value, label: document.getElementById('nickname').value }); });
  document.getElementById('cancel-account').addEventListener('click', () => dialog.close());
  window.addEventListener('message', event => {
    const message = event.data;
    if (message?.type === 'state') {
      state = message.state;
      selected = new Set([...selected].filter(id => state.discovered.some(file => file.id === id)));
      if (sourceAccount && !state.accounts.some(a => a.id === sourceAccount)) sourceAccount = '';
      const providerSelect = document.getElementById('provider');
      if (!providerSelect.options.length) for (const source of state.providers) { const option = node('option', '', source.name); option.value = source.id; providerSelect.append(option); }
      render();
      vscode.postMessage({ action: 'rendered' });
    }
    if (message?.type === 'error') { interfaceError = message.message; document.getElementById('form-error').textContent = message.message; render(); }
    if (message?.type === 'result' && message.action === 'addAccount') { if (message.ok) { dialog.close(); form.reset(); } else document.getElementById('form-error').textContent = state?.error || 'Could not save this account.'; }
  });
  vscode.postMessage({ action: 'ready' });
})();
