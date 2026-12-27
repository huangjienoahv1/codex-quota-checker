'use strict';

(() => {
  const api = window.quickQuota;
  const byId = (id) => document.getElementById(id);
  const MINUTE_MS = 60000;
  const HOUR_MS = 60 * MINUTE_MS;
  const DAY_MS = 24 * HOUR_MS;
  const STALE_MS = 30 * MINUTE_MS;
  const clock = new Intl.DateTimeFormat('zh-CN', {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  let snapshot;
  let rows = [];

  function duration(ms) {
    if (ms < MINUTE_MS) return '不到 1 分钟';
    const hours = Math.floor(ms / HOUR_MS);
    if (ms >= DAY_MS) return Math.floor(ms / DAY_MS) + ' 天 ' + hours % 24 + ' 小时';
    return (hours ? hours + ' 小时 ' : '') + Math.floor(ms % HOUR_MS / MINUTE_MS) + ' 分钟';
  }

  function tick() {
    if (!snapshot?.windows) return;
    const now = Date.now();
    const stale = now - snapshot.fetchedAt > STALE_MS;
    byId('updated').classList.toggle('stale', stale);
    byId('updated').textContent = clock.format(snapshot.fetchedAt) + ' 采集' + (stale ? ' · 数据已过期' : '');
    for (const { root, win } of rows) {
      if (!win.resetAt) continue;
      const left = win.resetAt - now;
      if (left <= 0) unavailable(root, '已到重置时间，请刷新');
      else root.querySelector('time').textContent = duration(left) + '后重置';
    }
    if (snapshot.expiry) {
      const left = snapshot.expiry - now;
      byId('credits').classList.toggle('soon', left <= DAY_MS);
      if (left <= 0) byId('credit-text').textContent = '有重置卡到期，请刷新核对张数';
      byId('expiry').textContent = left > 0 ? '距到期还有 ' + duration(left) : '';
    }
  }

  function unavailable(root, message) {
    root.classList.add('unavailable');
    root.querySelector('strong').textContent = message;
    for (const item of root.querySelectorAll('progress, .timing, .forecast')) item.hidden = true;
  }

  function renderWindow(win) {
    const root = byId('window').content.firstElementChild.cloneNode(true);
    root.querySelector('h2').textContent = win.label;
    if (win.message) unavailable(root, win.message);
    else {
      root.dataset.tone = win.tone;
      root.querySelector('strong').textContent = '剩余 ' + win.remaining.toFixed(0) + '%';
      const bar = root.querySelector('progress');
      bar.value = win.remaining;
      bar.setAttribute('aria-label', win.label + '剩余额度');
      root.querySelector('.timing span').textContent = win.resetAt ? clock.format(win.resetAt) : '重置时间未知';
      root.querySelector('.forecast').textContent = win.forecast || '';
      root.querySelector('.forecast').hidden = !win.forecast;
    }
    return { root, win };
  }

  function render(data) {
    snapshot = data;
    rows = (data.windows || []).map(renderWindow);
    byId('windows').replaceChildren(...rows.map((row) => row.root));
    byId('windows').hidden = !rows.length;
    byId('credits').hidden = !data.credits;
    byId('credits').classList.remove('soon');
    byId('credit-text').textContent = data.credits || '';
    byId('expiry').textContent = '';
    byId('message').hidden = !data.message;
    byId('message').textContent = data.message || '';
    byId('updated').textContent = '';
    tick();
  }

  const refresh = byId('refresh');
  refresh.addEventListener('click', async () => {
    refresh.disabled = true;
    refresh.querySelector('span').textContent = '刷新中…';
    try { await api.refresh(); }
    catch { render({ message: '刷新请求失败，请打开额度概览查看详情。' }); }
    finally { refresh.disabled = false; refresh.querySelector('span').textContent = '刷新'; }
  });
  byId('close').addEventListener('click', () => api.dismiss());
  byId('open').addEventListener('click', () => api.overview());
  document.addEventListener('keydown', (event) => { if (event.key === 'Escape') void api.dismiss(); });
  api.onSnapshot(render);
  setInterval(tick, 1000);
})();
