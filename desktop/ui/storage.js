'use strict';

(() => {
  const el = (id) => document.getElementById('storage-' + id);
  const capacity = (bytes) => (bytes / (1024 * 1024 * 1024)).toLocaleString('zh-CN', { maximumFractionDigits: 3 }) + ' GiB';
  const list = (id, values) => {
    el(id).replaceChildren();
    values.forEach((text) => { const li = document.createElement('li'); li.textContent = text; el(id).append(li); });
  };
  let report = null;
  el('scan').addEventListener('click', async () => {
    el('scan').disabled = true; el('results').hidden = true; el('status').classList.remove('error'); el('status').textContent = '正在只读检查文件大小和磁盘空间…';
    try {
      const response = await window.historyApp.storage();
      if (!response.ok) throw new Error(response.error);
      report = response.data;
      el('summary').textContent = report.home + ' · ' + report.files + ' 个会话文件 · 合计 ' + capacity(report.bytes);
      el('growth').textContent = report.growthBytes === null ? '首次体检，尚无增长对比；对比检查点只保留在本次运行内存中。' :
        '自 ' + new Date(report.previousAt).toLocaleString('zh-CN') + ' 增长 ' + capacity(report.growthBytes);
      list('disks', report.disks.map((disk) => disk.root + ' · 剩余 ' + capacity(disk.freeBytes) + ' / ' + capacity(disk.totalBytes)));
      list('warnings', report.warnings.length ? report.warnings : ['当前未触发容量或增长警告。']);
      list('databases', report.databases.map((database) => database.file + ' · ' + capacity(database.bytes)));
      el('files').replaceChildren();
      for (const file of report.largest) {
        const row = document.createElement('tr');
        [file.file, capacity(file.bytes), new Date(file.modifiedAt).toLocaleString('zh-CN')].forEach((text) => {
          const td = document.createElement('td'); td.textContent = text; row.append(td);
        });
        el('files').append(row);
      }
      el('scope').textContent = report.scope;
      el('results').hidden = false; el('status').textContent = '体检完成，没有删除或改写任何原始文件。';
    } catch (error) { report = null; el('status').textContent = error.message; el('status').classList.add('error'); }
    finally { el('scan').disabled = false; }
  });
  document.getElementById('tab-storage').addEventListener('click', async () => {
    const response = await window.historyApp.info();
    if (!response.ok) { el('status').textContent = response.error; return; }
    if (report && report.home !== response.data.home) { report = null; el('results').hidden = true; el('status').textContent = '目录已更换，请重新体检。'; }
  });
})();
