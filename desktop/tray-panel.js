'use strict';

const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { BrowserWindow, ipcMain, screen } = require('electron');
const PAGE = path.join(__dirname, 'ui', 'tray.html');
const PAGE_URL = pathToFileURL(PAGE).href;
const WIDTH = 386;
const HEIGHT = 430;
const GAP = 10;
const CLICK_DELAY_MS = 250;

/** 坐标使用 Electron 的逻辑像素，多显示器可能有负坐标。 */
function panelBounds(area, icon) {
  const gap = Math.min(GAP, Math.floor(Math.min(area.width, area.height) / 4));
  const width = Math.min(WIDTH, area.width - 2 * gap);
  const height = Math.min(HEIGHT, area.height - 2 * gap);
  const left = area.x + gap, top = area.y + gap;
  const right = area.x + area.width - width - gap;
  const bottom = area.y + area.height - height - gap;
  if (!icon) return { x: right, y: bottom, width, height };
  const x = Math.round(icon.x + icon.width / 2 - width / 2);
  const above = icon.y - height - gap;
  const y = above >= top ? above : icon.y + icon.height + gap;
  return { x: Math.max(left, Math.min(x, right)), y: Math.max(top, Math.min(y, bottom)), width, height };
}

class TrayPanel {
  constructor({ snapshot, refresh, overview, report }) {
    this.snapshot = snapshot;
    this.overview = overview;
    this.report = report;
    this.window = null;
    this.clickTimer = null;
    ipcMain.handle('tray-panel:action', async (event, action) => {
      const contents = this.window?.webContents;
      if (!contents || event.sender !== contents || event.senderFrame !== contents.mainFrame ||
          event.senderFrame.url !== PAGE_URL) throw new Error('快捷面板请求来源无效。');
      if (action === 'dismiss') this.close();
      else if (action === 'overview') { this.close(); overview(); }
      else if (action === 'refresh') { await refresh(); }
      else throw new Error('不支持此快捷操作。');
    });
  }

  click(icon) {
    clearTimeout(this.clickTimer);
    this.clickTimer = setTimeout(() => this.toggle(icon), CLICK_DELAY_MS);
  }

  close() {
    clearTimeout(this.clickTimer);
    const win = this.window;
    this.window = null;
    if (win && !win.isDestroyed()) win.destroy();
  }

  update(panel) {
    const win = this.window;
    if (win && !win.isDestroyed() && !win.webContents.isLoadingMainFrame()) {
      win.webContents.send('tray-panel:snapshot', panel);
    }
  }

  async toggle(bounds) {
    clearTimeout(this.clickTimer);
    if (this.window) return this.close();
    let win;
    try {
      const icon = bounds?.width > 0 && bounds.height > 0 ? bounds : null;
      const point = icon ? { x: Math.round(icon.x + icon.width / 2), y: Math.round(icon.y + icon.height / 2) }
        : screen.getCursorScreenPoint();
      const area = screen.getDisplayNearestPoint(point).workArea;
      win = new BrowserWindow({
        ...panelBounds(area, icon), show: false, frame: false, resizable: false, skipTaskbar: true,
        alwaysOnTop: true, fullscreenable: false, backgroundColor: '#ffffff', title: 'Codex 额度速览',
        webPreferences: { preload: path.join(__dirname, 'tray-preload.js'), sandbox: true, contextIsolation: true, nodeIntegration: false },
      });
      this.window = win;
      win.setMenu(null);
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      win.webContents.on('will-navigate', (event) => event.preventDefault());
      win.on('blur', () => { if (this.window === win) this.close(); });
      win.on('closed', () => { if (this.window === win) this.window = null; });
      await win.loadFile(PAGE);
      if (this.window !== win || win.isDestroyed()) return;
      win.webContents.send('tray-panel:snapshot', this.snapshot());
      win.show();
      win.focus();
    } catch (error) {
      if (win && this.window !== win) return;
      this.close();
      this.overview();
      this.report('额度速览打开失败，已打开额度概览：' + error.message);
    }
  }
}

module.exports = { TrayPanel, panelBounds };
