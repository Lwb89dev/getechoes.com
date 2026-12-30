#!/usr/bin/env node
/**
 * Real Headless Browser Verification (Chromium/Brave via Chrome DevTools Protocol):
 * - Serves dist/{portal,calendar,tasks,notes} on independent localhost origins (4170..4173)
 *   with strict production Content-Security-Policy headers.
 * - Verifies zero console errors, zero uncaught exceptions, zero CSP violations,
 *   zero horizontal overflow across Desktop (1440x900), Tablet (768x1024), Mobile (390x844, 320x568).
 * - Exercises real interactive CRUD + IndexedDB persistence across reload + XSS Markdown defense.
 * - Captures desktop, tablet, and mobile screenshots into docs/screenshots/ and prints real timings.
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';

const ROOT = path.resolve(new URL('../..', import.meta.url).pathname);
const DIST = path.join(ROOT, 'dist');
const SHOTS_DIR = path.join(ROOT, 'docs', 'screenshots');
fs.mkdirSync(SHOTS_DIR, { recursive: true });

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

const STRICT_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob: data: https:; media-src 'self' blob:; connect-src 'self' wss: ws: https:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

function startStaticApp(appDir, port) {
  const server = http.createServer((req, res) => {
    const cleanUrl = (req.url || '/').split('?')[0];
    let filePath = path.join(appDir, cleanUrl === '/' ? 'index.html' : cleanUrl);
    if (!filePath.startsWith(appDir) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      filePath = path.join(appDir, 'index.html');
    }
    const ext = path.extname(filePath);
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Security-Policy': STRICT_CSP,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    });
    fs.createReadStream(filePath).pipe(res);
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.events = new Map();
  }

  async connect() {
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
    this.ws.addEventListener('message', (evt) => {
      const msg = JSON.parse(evt.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      } else if (msg.method) {
        for (const fn of this.events.get(msg.method) || []) fn(msg.params);
      }
    });
  }

  on(method, fn) {
    if (!this.events.has(method)) this.events.set(method, []);
    this.events.get(method).push(fn);
  }

  send(method, params = {}, timeoutMs = 15_000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout on ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`Browser eval exception: ${res.exceptionDetails.text || JSON.stringify(res.exceptionDetails)}`);
    }
    return res.result?.value;
  }

  close() {
    try { this.ws.close(); } catch { /* ignore */ }
  }
}

async function waitForCdp(port, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json`);
      if (res.ok) {
        const list = await res.json();
        const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
        if (page) return page.webSocketDebuggerUrl;
      }
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('Timed out waiting for headless browser CDP');
}

async function main() {
  const servers = await Promise.all([
    startStaticApp(path.join(DIST, 'portal'), 4170),
    startStaticApp(path.join(DIST, 'calendar'), 4171),
    startStaticApp(path.join(DIST, 'tasks'), 4172),
    startStaticApp(path.join(DIST, 'notes'), 4173),
  ]);

  const debugPort = 9229;
  const userDataDir = path.join(ROOT, '.tmp', `brave-profile-${Date.now()}`);
  fs.mkdirSync(userDataDir, { recursive: true });

  const browser = spawn(
    '/usr/bin/brave',
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ],
    { stdio: 'ignore' }
  );

  const report = { apps: {}, viewportsTested: ['1440x900', '768x1024', '390x844', '320x568'], screenshots: [] };

  try {
    await waitForCdp(debugPort);

    const apps = [
      { id: 'portal', url: 'http://127.0.0.1:4170/' },
      { id: 'calendar', url: 'http://127.0.0.1:4171/' },
      { id: 'tasks', url: 'http://127.0.0.1:4172/' },
      { id: 'notes', url: 'http://127.0.0.1:4173/' },
    ];

    for (const app of apps) {
      console.error(`[browser] testing ${app.id} (${app.url})...`);
      const targetRes = await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, { method: 'PUT' });
      const target = await targetRes.json();
      const cdp = new CdpClient(target.webSocketDebuggerUrl);
      await cdp.connect();
      await cdp.send('Page.enable');
      await cdp.send('Runtime.enable');
      await cdp.send('Log.enable');

      const pageErrors = [];
      const consoleErrors = [];
      cdp.on('Runtime.exceptionThrown', (p) => pageErrors.push(p.exceptionDetails?.text || 'exception'));
      cdp.on('Log.entryAdded', (p) => {
        if (p.entry?.level === 'error') consoleErrors.push(p.entry.text);
      });
      cdp.on('Runtime.consoleAPICalled', (p) => {
        if (p.type === 'error') consoleErrors.push(p.args?.map((a) => a.value || a.description).join(' '));
      });

      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
      const t0 = Date.now();
      await cdp.send('Page.navigate', { url: app.url });
      await new Promise((r) => setTimeout(r, 800));
      const loadMs = Date.now() - t0;

      // Verify accessibility landmarks & zero horizontal overflow at desktop
      const metricsDesktop = await cdp.eval(`(() => ({
        title: document.title,
        lang: document.documentElement.lang,
        hasMain: Boolean(document.querySelector('main')),
        hasSkipLink: Boolean(document.querySelector('.skip-link')),
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        unlabeledButtons: [...document.querySelectorAll('button')].filter(b => !b.textContent.trim() && !b.getAttribute('aria-label')).length,
      }))()`);
      assert.equal(metricsDesktop.hasMain, true, `${app.id} must have <main>`);
      assert.equal(metricsDesktop.hasSkipLink, true, `${app.id} must have skip-link`);
      assert.equal(metricsDesktop.unlabeledButtons, 0, `${app.id} has unlabeled buttons`);
      assert.ok(metricsDesktop.scrollWidth <= metricsDesktop.innerWidth, `${app.id} desktop overflow: ${metricsDesktop.scrollWidth} > ${metricsDesktop.innerWidth}`);

      // Interactive smoke tests per app
      if (app.id === 'tasks') {
        await cdp.eval(`(async () => {
          const inp = document.querySelector('input[aria-label="Quick add task title"]');
          inp.value = 'Verify Android sync parity';
          inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
          await new Promise(r => setTimeout(r, 300));
        })()`);
        await cdp.send('Page.reload', {});
        await new Promise((r) => setTimeout(r, 600));
        const persisted = await cdp.eval(`document.body.textContent.includes('Verify Android sync parity')`);
        assert.equal(persisted, true, 'Tasks must persist in IndexedDB across browser reload');
      } else if (app.id === 'notes') {
        await cdp.eval(`(async () => {
          const newBtn = [...document.querySelectorAll('button')].find(b => b.textContent.includes('+ New Note'));
          newBtn.click();
          await new Promise(r => setTimeout(r, 250));
          const title = document.querySelector('input[aria-label="Note title"]');
          const body = document.querySelector('textarea[aria-label="Note body Markdown"]');
          title.value = 'Architecture Notes';
          title.dispatchEvent(new Event('input', { bubbles: true }));
          body.value = '++Underlined++ and **bold** <script>window.__xss=1</script> [bad](javascript:alert(1))';
          body.dispatchEvent(new Event('input', { bubbles: true }));
          await new Promise(r => setTimeout(r, 650));
          const prevBtn = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Preview');
          prevBtn.click();
          await new Promise(r => setTimeout(r, 250));
        })()`);
        const xssCheck = await cdp.eval(`({ xss: Boolean(window.__xss), hasU: Boolean(document.querySelector('.md-preview u')), hasStrong: Boolean(document.querySelector('.md-preview strong')), badLinks: document.querySelectorAll('a[href^="javascript:"]').length })`);
        assert.equal(xssCheck.xss, false, 'XSS script must never execute in Markdown preview');
        assert.equal(xssCheck.badLinks, 0, 'javascript: links must be blocked');
        assert.equal(xssCheck.hasU, true, '++underline++ must render <u>');
        assert.equal(xssCheck.hasStrong, true, '**bold** must render <strong>');
      } else if (app.id === 'calendar') {
        await cdp.eval(`(async () => {
          const btn = [...document.querySelectorAll('button')].find(b => b.textContent.includes('+ New Event'));
          btn.click();
          await new Promise(r => setTimeout(r, 200));
          const title = document.querySelector('.modal-dialog input[type="text"]');
          title.value = 'Echoes Release Sync';
          const save = [...document.querySelectorAll('.modal-dialog button')].find(b => b.textContent.includes('Create event'));
          save.click();
          await new Promise(r => setTimeout(r, 300));
        })()`);
        await cdp.send('Page.reload', {});
        await new Promise((r) => setTimeout(r, 600));
        const persisted = await cdp.eval(`document.body.textContent.includes('Echoes Release Sync')`);
        assert.equal(persisted, true, 'Calendar event must persist in IndexedDB across reload');
      }

      // Desktop Dark screenshot
      const shotDesktop = await cdp.send('Page.captureScreenshot', { format: 'png' });
      const desktopPath = path.join(SHOTS_DIR, `${app.id}-desktop-dark.png`);
      fs.writeFileSync(desktopPath, Buffer.from(shotDesktop.data, 'base64'));
      report.screenshots.push(path.relative(ROOT, desktopPath));

      // Desktop Light screenshot
      await cdp.eval(`document.documentElement.dataset.theme = 'light'`);
      await new Promise((r) => setTimeout(r, 150));
      const shotLight = await cdp.send('Page.captureScreenshot', { format: 'png' });
      const lightPath = path.join(SHOTS_DIR, `${app.id}-desktop-light.png`);
      fs.writeFileSync(lightPath, Buffer.from(shotLight.data, 'base64'));
      report.screenshots.push(path.relative(ROOT, lightPath));
      await cdp.eval(`document.documentElement.dataset.theme = 'dark'`);

      // Tablet (768x1024) overflow check + screenshot
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 768, height: 1024, deviceScaleFactor: 1, mobile: true });
      await new Promise((r) => setTimeout(r, 200));
      const tabOv = await cdp.eval(`({ sw: document.documentElement.scrollWidth, iw: window.innerWidth })`);
      assert.ok(tabOv.sw <= tabOv.iw, `${app.id} tablet overflow: ${tabOv.sw} > ${tabOv.iw}`);
      const shotTab = await cdp.send('Page.captureScreenshot', { format: 'png' });
      const tabPath = path.join(SHOTS_DIR, `${app.id}-tablet.png`);
      fs.writeFileSync(tabPath, Buffer.from(shotTab.data, 'base64'));
      report.screenshots.push(path.relative(ROOT, tabPath));

      // Mobile (390x844) overflow check + screenshot
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
      await new Promise((r) => setTimeout(r, 200));
      const mobOv = await cdp.eval(`({ sw: document.documentElement.scrollWidth, iw: window.innerWidth })`);
      assert.ok(mobOv.sw <= mobOv.iw, `${app.id} mobile 390px overflow: ${mobOv.sw} > ${mobOv.iw}`);
      const shotMob = await cdp.send('Page.captureScreenshot', { format: 'png' });
      const mobPath = path.join(SHOTS_DIR, `${app.id}-mobile.png`);
      fs.writeFileSync(mobPath, Buffer.from(shotMob.data, 'base64'));
      report.screenshots.push(path.relative(ROOT, mobPath));

      // Small Mobile (320x568) overflow check
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 320, height: 568, deviceScaleFactor: 2, mobile: true });
      await new Promise((r) => setTimeout(r, 150));
      const smOv = await cdp.eval(`({ sw: document.documentElement.scrollWidth, iw: window.innerWidth })`);
      assert.ok(smOv.sw <= smOv.iw, `${app.id} mobile 320px overflow: ${smOv.sw} > ${smOv.iw}`);

      assert.equal(pageErrors.length, 0, `${app.id} uncaught page errors: ${pageErrors.join('; ')}`);
      assert.equal(consoleErrors.length, 0, `${app.id} console errors: ${consoleErrors.join('; ')}`);

      report.apps[app.id] = {
        loadMs,
        title: metricsDesktop.title,
        overflowDesktop: false,
        overflowTablet: false,
        overflowMobile390: false,
        overflowMobile320: false,
        consoleErrors: 0,
        pageErrors: 0,
      };

      cdp.close();
      await fetch(`http://127.0.0.1:${debugPort}/json/close/${target.id}`).catch(() => {});
    }

    console.log(JSON.stringify(report, null, 2));
  } finally {
    browser.kill('SIGTERM');
    for (const s of servers) {
      s.closeAllConnections?.();
      s.close();
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
