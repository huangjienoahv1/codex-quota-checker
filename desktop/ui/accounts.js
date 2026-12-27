'use strict';

/** 页面只读取主进程提供的白名单快照，不接触凭据或任意文件。 */
(() => {
  const STALE_MS = 30 * 60 * 1000;
  const SOON_MS = 24 * 60 * 60 * 1000;
  const TICK_MS = 1000;
  const ERROR_STATE = 'error';
  const panel = document.getElementById('accounts-panel');
  const rows = document.getElementById('accounts-rows');
  const message = document.getElementById('accounts-message');
  const search = document.getElementById('accounts-search');
  const sort = document.getElementById('accounts-sort');
  const reload = document.getElementById('accounts-reload');
  let accounts = [];
  let generation = 0;

  function node(tag, content, className = '') {
    const item = document.createElement(tag);
    if (content !== undefined) item.textContent = content;
    if (className) item.className = className;
    return item;
  }

  function timeText(ms) {
    return Number.isFinite(ms) ? new Date(ms).toLocaleString('zh-CN', { hour12: false }) : '时间未提供';
  }

  function fetched(ms) {
    if (!Number.isFinite(ms)) return node('p', '尚无成功记录', 'hint account-warning');
    const item = node('p', '', 'hint');
    item.dataset.accountFetched = String(ms);
    return item;
  }

  function deadline(ms, card = false) {
    if (!Number.isFinite(ms)) return node('p', card ? '到期时间未提供' : '重置时间未提供', 'hint account-warning');
    const item = node('p', '', 'hint');
    item.dataset.accountDeadline = String(ms);
    item.dataset.kind = card ? 'card' : 'reset';
    return item;
  }

  /** 倒计时只更新提示，不修改快照中的剩余百分比和卡片数量。 */
  function tick() {
    if (panel.hidden) return;
    const now = Date.now();
    panel.querySelectorAll('[data-account-fetched]').forEach((item) => {
      const ms = Number(item.dataset.accountFetched);
      const stale = now - ms >= STALE_MS;
      item.textContent = '采集于 ' + timeText(ms) + (stale ? ' · 数据已过期' : ' · 非实时数据');
      item.classList.toggle('account-warning', stale);
    });
    panel.querySelectorAll('[data-account-deadline]').forEach((item) => {
      const ms = Number(item.dataset.accountDeadline);
      const remaining = ms - now;
      const card = item.dataset.kind === 'card';
      item.textContent = timeText(ms) + (card ? ' 到期' : ' 重置') + ' · ' +
        (remaining <= 0 ? (card ? '已到到期时间，请核对' : '已到重置时间，待刷新确认') :
          (card && remaining <= SOON_MS ? '即将到期 · ' : '') + duration(remaining));
      item.classList.toggle('account-warning', remaining <= 0 || (card && remaining <= SOON_MS));
    });
  }

  function windowView(win) {
    const root = node('div', undefined, 'account-window');
    if (!win) { root.append(node('p', '接口未提供该窗口', 'hint')); return root; }
    root.append(node('strong', win.remaining.toFixed(0) + '%', 'account-percent'));
    root.append(node('span', '采集时剩余 · ' + windowLabel({ limit_window_seconds: win.windowSeconds }, win.name), 'hint'));
    root.append(deadline(win.resetAt));
    return root;
  }

  function cardView(cards, availableCount = cards?.length) {
    const root = node('div', undefined, 'account-cards');
    if (cards === null) { root.append(node('p', '尚无成功的卡片记录', 'hint')); return root; }
    root.append(node('strong', '采集时可用 ' + availableCount + ' 张'));
    if (availableCount > cards.length) root.append(node('p', '接口只提供 ' + cards.length + ' 张明细。', 'hint'));
    for (const card of cards) {
      const item = node('div', undefined, 'account-card');
      item.append(node('p', card.title), deadline(card.expiresAt, true));
      root.append(item);
    }
    return root;
  }

  function snapshotView(sample) {
    const section = node('article', undefined, 'account-sample');
    section.append(node('h3', timeText(sample.fetchedAt)));
    if (sample.usageState === ERROR_STATE) section.append(node('p', '本次额度获取失败或数据异常，未覆盖上次成功记录。', 'account-warning'));
    else if (!sample.usage?.windows.length) section.append(node('p', '本次接口未提供百分比窗口。', 'hint'));
    const windows = node('div', undefined, 'account-sample-windows');
    for (const win of sample.usage?.windows || []) {
      const item = node('div');
      item.append(node('h4', [win.model, win.name].filter(Boolean).join(' · ')), windowView(win));
      windows.append(item);
    }
    section.append(windows);
    if (sample.cardsState === ERROR_STATE) section.append(node('p', '本次重置卡查询失败，未确认数量和到期时间。', 'account-warning'));
    else section.append(cardView(sample.cards, sample.cardsAvailableCount));
    return section;
  }

  function attachHistory(account, cell, button) {
    let before = null;
    let loaded = false;
    let busy = false;
    const list = node('div');
    const status = node('p', '', 'hint'); status.setAttribute('role', 'status');
    const more = node('button', '加载更多记录', 'small'); more.hidden = true;
    const heading = node('h3', '查询历史 · ' + (account.alias || account.label || account.key.slice(0, 12)));
    cell.append(heading, status, list, more);
    async function load() {
      if (busy) return;
      busy = true; more.disabled = true;
      status.textContent = '正在读取历史…';
      try {
        const response = await window.quotaApp.accountHistory(account.key, before);
        if (!response.ok) throw new Error(response.error);
        response.data.items.forEach((sample) => list.append(snapshotView(sample)));
        before = response.data.next; loaded = true;
        more.hidden = before === null;
        status.textContent = list.children.length ? '已显示 ' + list.children.length + ' 次查询，按采集顺序从新到旧排列。' : '该账号尚无查询记录。';
      } catch (error) {
        status.textContent = '历史读取失败：' + error.message;
        more.textContent = '重试读取'; more.hidden = false;
      } finally { busy = false; more.disabled = false; tick(); }
    }
    more.addEventListener('click', () => { more.textContent = '加载更多记录'; void load(); });
    button.addEventListener('click', () => {
      const expanded = button.getAttribute('aria-expanded') !== 'true';
      button.setAttribute('aria-expanded', String(expanded));
      button.textContent = expanded ? '收起记录' : '查询历史';
      cell.parentElement.hidden = !expanded;
      if (expanded && !loaded) void load();
    });
  }

  function sortTime(account) {
    const times = sort.value === 'reset' ? (account.usage?.windows || []).map((win) => win.resetAt) : (account.cards || []).map((card) => card.expiresAt);
    return Math.min(Infinity, ...times.filter(Number.isFinite));
  }

  function render() {
    rows.replaceChildren();
    const query = search.value.trim().toLowerCase();
    const visible = accounts.filter((account) => [account.alias, account.label, account.plan, PLAN_NAMES[account.plan], ...account.keys].filter(Boolean).join(' ').toLowerCase().includes(query));
    visible.sort((a, b) => sort.value === 'recent' ? b.lastAttemptAt - a.lastAttemptAt :
      (sortTime(a) - sortTime(b) || b.lastAttemptAt - a.lastAttemptAt));
    document.getElementById('accounts-count').textContent = '共 ' + accounts.length + ' 个账号，当前显示 ' + visible.length + ' 个。';
    document.getElementById('accounts-empty').hidden = visible.length > 0;
    document.getElementById('accounts-empty').textContent = accounts.length ? '没有匹配的账号，请调整搜索条件。' : '尚无账号记录。请先查询额度。';
    document.getElementById('accounts-table').hidden = !visible.length;
    visible.forEach((account) => {
      const row = node('tr');
      const identity = node('td');
      identity.append(node('strong', account.alias || account.label || '邮箱未提供'));
      if (account.alias) identity.append(node('p', account.label || '邮箱未提供', 'hint'));
      identity.append(node('p', (PLAN_NAMES[account.plan] || account.plan || '套餐未提供') + ' · 标识 ' + account.key.slice(0, 12), 'hint'));
      const edit = node('details'); edit.append(node('summary', '编辑别名'));
      const label = node('label', '账号别名（留空清除）');
      const input = node('input'); input.type = 'text'; input.maxLength = 160; input.value = account.alias || '';
      input.setAttribute('aria-label', '账号别名：' + (account.alias || account.label || account.key.slice(0, 12)));
      const save = node('button', '保存别名', 'small');
      label.append(input); edit.append(label, save); identity.append(edit);
      save.addEventListener('click', async () => {
        save.disabled = true; save.textContent = '保存中…';
        try {
          const response = await window.quotaApp.renameAccount(account.key, input.value);
          if (!response.ok) throw new Error(response.error);
          await loadAccounts(); message.textContent = '账号别名已保存，只影响本机展示。'; message.hidden = false;
        } catch (error) { message.textContent = error.message; message.hidden = false; message.classList.add('error'); }
        finally { save.disabled = false; save.textContent = '保存别名'; }
      });
      const windows = (account.usage?.windows || []).filter((win) => !win.model);
      const primary = node('td'); const secondary = node('td');
      for (const [cell, name] of [[primary, '短期窗口'], [secondary, '长期窗口']]) {
        cell.append(account.usage ? windowView(windows.find((win) => win.name === name)) : node('p', '尚无成功的额度记录', 'hint'));
        cell.append(fetched(account.usageFetchedAt));
        if (account.usageState === ERROR_STATE) cell.append(node('p', '最近额度获取失败或数据异常 · 保留上次成功快照', 'account-warning'));
      }
      const cards = node('td');
      cards.append(node('strong', account.cards === null ? '数量未知' : '采集时可用 ' + account.cardsAvailableCount + ' 张'));
      if (account.cardsAvailableCount > account.cards?.length) cards.append(node('p', '接口只提供部分明细', 'hint'));
      if (account.cards?.length) cards.append(deadline(account.cards[0].expiresAt, true));
      cards.append(fetched(account.cardsFetchedAt));
      if (account.cardsState === ERROR_STATE) cards.append(node('p', '最近卡片查询失败 · 保留上次成功快照', 'account-warning'));
      const attempt = node('td', timeText(account.lastAttemptAt));
      const action = node('td');
      const button = node('button', '查询历史', 'small');
      button.setAttribute('aria-expanded', 'false');
      button.setAttribute('aria-label', '查询历史：' + (account.label || account.key.slice(0, 12)));
      const detailRow = node('tr'); detailRow.hidden = true;
      const detail = node('td', undefined, 'account-detail'); detail.colSpan = 6;
      detail.id = 'account-detail-' + account.key;
      button.setAttribute('aria-controls', detail.id);
      detailRow.append(detail); action.append(button);
      row.append(identity, primary, secondary, cards, attempt, action);
      rows.append(row, detailRow);
      attachHistory(account, detail, button);
    });
    tick();
  }

  async function loadAccounts() {
    const request = ++generation;
    reload.disabled = true;
    try {
      const response = await window.quotaApp.accounts();
      if (request !== generation) return;
      if (!response.ok) throw new Error(response.error);
      accounts = response.data;
      message.textContent = [response.recordError, response.lastQueryFailed ? '最近一次额度查询失败。面板保留历史成功快照；无法确认身份的失败不会归入其他账号。' : ''].filter(Boolean).join('\n');
      message.hidden = !message.textContent;
      message.classList.remove('error');
      render();
    } catch (error) {
      if (request !== generation) return;
      message.textContent = '账号记录读取失败：' + error.message + (accounts.length ? '\n下方为本次窗口先前读取的记录，尚未确认是否已更新。' : '');
      message.hidden = false; message.classList.add('error');
    } finally { if (request === generation) reload.disabled = false; }
  }

  const chromePanel = document.getElementById('chrome-quota');
  const chromeList = document.getElementById('chrome-profiles');
  const chromeStatus = document.getElementById('chrome-status');
  const scan = document.getElementById('chrome-scan');
  const queryChrome = document.getElementById('chrome-query');
  const cancel = document.getElementById('chrome-cancel');
  const identify = document.getElementById('chrome-identify');
  let profiles = [];
  let running = false, stopped = false, scanning = false;

  function updateControls() {
    const count = profiles.filter((p) => p.input.checked).length;
    queryChrome.disabled = running || scanning || !count;
    queryChrome.textContent = running ? '查询中…' : count ? '查询所选额度（' + count + '）' : '查询所选额度';
    scan.disabled = running || scanning;
    identify.disabled = running;
    cancel.hidden = !running;
    cancel.disabled = stopped;
    for (const p of profiles) p.input.disabled = running || !!p.issue;
  }

  async function scanChrome() {
    if (running || scan.disabled) return;
    scanning = true;
    updateControls();
    chromeStatus.textContent = '正在读取 Chrome 个人资料…';
    try {
      const response = await window.quotaApp.chromeProfiles();
      if (!response.ok) throw new Error(response.error);
      if (!response.data) return;
      chromePanel.hidden = false;
      const { code, profiles: found } = response.data;
      document.getElementById('chrome-code').textContent = code ? '配对码 ' + code : '';
      const choices = new Map(profiles.filter((p) => !p.issue).map((p) => [p.id, p.input.checked]));
      chromeList.replaceChildren();
      profiles = found.map((p) => {
        const label = node('label');
        const input = node('input');
        input.type = 'checkbox';
        input.checked = !p.issue && (choices.get(p.id) ?? true);
        input.addEventListener('change', updateControls);
        const detail = node('small', p.issue || (p.local ? '当前本机登录 · 无需打开 Chrome' : p.known ? '通过 Chrome 查询' : '首次查询将识别账号'));
        label.append(input, node('strong', p.name), ' · ' + p.id, detail);
        chromeList.append(label);
        return { ...p, input, detail };
      });
      chromeStatus.textContent = code ? '查询成功后，额度和重置卡会写入下方账号记录。' : '请在目标个人资料中加载并启用本项目的 Chrome 插件。';
    } catch (error) {
      chromePanel.hidden = false;
      chromeStatus.textContent = error.message;
      profiles = [];
      chromeList.replaceChildren();
      document.getElementById('chrome-code').textContent = '';
    } finally { scanning = false; updateControls(); }
  }

  async function querySelected() {
    const selected = profiles.filter((p) => !p.issue && p.input.checked);
    if (running || scanning || !selected.length) return;
    running = true; stopped = false;
    updateControls();
    const batch = crypto.randomUUID();
    let success = 0, failed = 0, duplicates = 0, localCount = 0;
    for (const p of selected) {
      p.detail.textContent = '等待查询';
      p.detail.className = '';
    }
    try {
      for (const p of selected) {
        if (stopped) { p.detail.textContent = '已跳过'; continue; }
        chromeStatus.textContent = '正在查询 ' + p.name + '（' + (success + failed + duplicates + 1) + '/' + selected.length + '）';
        p.detail.textContent = '正在核对登录并查询…';
        try {
          const response = await window.quotaApp.queryChrome(p.id, batch, identify.checked);
          if (!response.ok) throw new Error(response.error);
          const { label, windows, cardsOk, local, duplicate } = response.data;
          if (duplicate) duplicates++;
          else { success++; if (local) localCount++; }
          const source = duplicate ? '已去重' : local ? '本机采集' : 'Chrome';
          const summary = windows.map((win) => windowLabel({ limit_window_seconds: win.windowSeconds }, win.name) +
            '剩余 ' + win.remaining.toFixed(0) + '%').join(' · ');
          p.detail.textContent = source + ' · ' + label + ' · ' + (summary || '接口未提供额度窗口') + (cardsOk ? '' : ' · 卡片查询失败');
          if (!cardsOk) p.detail.className = 'account-warning';
          await loadAccounts();
        } catch (error) {
          failed++;
          p.detail.textContent = error.message;
          p.detail.className = 'account-warning';
        }
      }
      chromeStatus.textContent = (stopped ? '已停止' : '查询完成') + '，更新 ' + success + ' 个账号（本机 ' + localCount +
        '，Chrome ' + (success - localCount) + '），去重 ' + duplicates + ' 份资料，失败 ' + failed + ' 份。';
    } finally { running = false; identify.checked = false; updateControls(); }
  }

  scan.addEventListener('click', scanChrome);
  queryChrome.addEventListener('click', querySelected);
  cancel.addEventListener('click', async () => {
    stopped = true;
    cancel.disabled = true;
    try { await window.quotaApp.cancelChrome(); }
    catch (error) { chromeStatus.textContent = '当前查询未能取消，后续资料将跳过。' + error.message; }
  });
  reload.addEventListener('click', () => { void loadAccounts(); });
  search.addEventListener('input', render);
  sort.addEventListener('change', render);
  document.getElementById('tab-accounts').addEventListener('click', () => {
    void loadAccounts();
    void scanChrome();
  });
  let lastLocalKey;
  window.quotaApp.onUpdate((result) => {
    const changed = result?.identityKey !== lastLocalKey;
    lastLocalKey = result?.identityKey;
    if (panel.hidden) return;
    void loadAccounts();
    if (changed && !running) void scanChrome();
  });
  setInterval(tick, TICK_MS);
})();
