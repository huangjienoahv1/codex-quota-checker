'use strict';

/** 统一控制功能页签，切换页面本身不发起扫描。 */
(() => {
  const tabs = ['quota', 'accounts', 'history', 'speed', 'usage', 'storage'];
  tabs.forEach((name) => document.getElementById('tab-' + name).addEventListener('click', () => {
    tabs.forEach((target) => {
      document.getElementById(target + '-panel').hidden = target !== name;
      document.getElementById('tab-' + target).setAttribute('aria-pressed', String(target === name));
    });
    document.getElementById('refresh').hidden = name !== 'quota';
  }));
})();
