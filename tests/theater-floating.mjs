import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const chrome = process.env.TAC_TEST_CHROME || [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].find(existsSync);
assert.ok(chrome, 'Set TAC_TEST_CHROME to a Chromium executable.');
const root = new URL('../', import.meta.url);
const source = (await readFile(new URL('index.js', root), 'utf8')).replace(/\r\n/g, '\n');
const styles = await readFile(new URL('style.css', root), 'utf8');
const functions = [
  'ensureFloatingHostStyles', 'theaterHtmlEscape', 'theaterHostDocuments',
  'closeTheaterExplorer', 'theaterOverlayHtml', 'theaterCardsHtml', 'theaterMainHtml',
  'sortTheaterEntries', 'openTheaterExplorer',
  'makeTheaterFloatingDraggable', 'removeTheaterFloatingLauncher', 'mountTheaterLaunchers',
].map(name => {
  const match = source.match(new RegExp('function ' + name + '\\([^]*?\\n\\}'));
  assert.ok(match, 'Missing function: ' + name);
  return match[0];
}).join('\n');
const fixture = `
const state = {theaterFloatingCleanups:new Map()};
${source.slice(source.indexOf('const THEATER_SORT_OPTIONS'), source.indexOf('const DEFAULT_THEATER_SETTINGS'))}
const settings = {mode:'floating',sortOrder:'floor-asc',favorites:[],deleted:[],rules:[],autoExpand:true,plainText:true,fontSize:18};
const getTheaterSettings = () => settings;
const collectTheaters = () => [];
const openTheaterSettingsModal = () => {};
const saveSettings = () => {};
${functions}
window.parent.__fixture = {state,settings,mountTheaterLaunchers};
mountTheaterLaunchers();
window.parent.__ready = true;
`;

// No icon font or extension stylesheet is preloaded in either document.
// A clipped, transformed body and a high host layer reproduce mobile themes.
const page = child => `<!doctype html><html><head>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{margin:0;width:180px;height:120px;transform:translate(35px,40px);overflow:hidden}
button{display:none;position:static}iframe{width:140px;height:90px}</style>
</head><body>${child ? '<iframe src="/child"></iframe>' : '<script type="module" src="/fixture.js"></script>'}</body>
<div id="host-layer" style="position:fixed;inset:0;z-index:99999;background:#222"></div></html>`;
const server = createServer((request, response) => {
  const path = new URL(request.url, 'http://localhost').pathname;
  response.setHeader('Cache-Control', 'no-store');
  if (path === '/fixture.js') {
    response.setHeader('Content-Type', 'text/javascript;charset=utf-8');
    response.end(fixture);
  } else if (path === '/style.css') {
    response.setHeader('Content-Type', 'text/css;charset=utf-8');
    response.end(styles);
  } else {
    response.setHeader('Content-Type', 'text/html;charset=utf-8');
    response.end(page(path === '/iframe'));
  }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const baseUrl = 'http://127.0.0.1:' + server.address().port;
const profile = await mkdtemp(join(tmpdir(), 'tac-theater-floating-'));
const browser = spawn(chrome, [
  '--headless=new', '--no-first-run', '--disable-background-networking',
  '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank',
], { windowsHide: true, stdio: 'ignore' });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let socket;

try {
  let port;
  for (let i = 0; i < 120; i++) {
    try { port = Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]); break; }
    catch { await sleep(50); }
  }
  assert.ok(port, 'Chromium did not start');
  const tabs = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
  socket = new WebSocket(tabs.find(tab => tab.type === 'page').webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  const pending = new Map();
  let nextId = 0;
  socket.onmessage = event => {
    const message = JSON.parse(event.data), request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    if (message.error) request.reject(new Error(JSON.stringify(message.error)));
    else request.resolve(message.result);
  };
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async expression => {
    const result = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, timeout: 5000 });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result.value;
  };
  const waitFor = async expression => {
    for (let i = 0; i < 160; i++) {
      if (await evaluate(expression)) return;
      await sleep(25);
    }
    throw new Error('Timed out: ' + expression);
  };
  const setViewport = (width, height) => call('Emulation.setDeviceMetricsOverride', {
    width, height, deviceScaleFactor: 1, mobile: width < 1000,
  });
  const visibleBall = `(() => {
    const button = document.querySelector('#tac-theater-floating-launcher');
    if (!button) return false;
    const r = button.getBoundingClientRect(), v = visualViewport;
    const center = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    return r.width >= 40 && r.height >= 40 && r.left >= v.offsetLeft - .5 && r.top >= v.offsetTop - .5
      && r.right <= v.offsetLeft + v.width + .5 && r.bottom <= v.offsetTop + v.height + .5
      && center?.closest('#tac-theater-floating-launcher') === button;
  })()`;
  const touch = (type, x, y) => call('Input.dispatchTouchEvent', {
    type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }],
  });
  await call('Page.enable');
  await call('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });

  for (const path of ['/', '/iframe']) {
    await setViewport(390, 844);
    await call('Page.navigate', { url: baseUrl + path });
    await waitFor('window.__ready === true');
    await waitFor(visibleBall);
    assert.equal(await evaluate(`(() => {
      const button = document.querySelector('#tac-theater-floating-launcher');
      return button.parentNode === document.documentElement && !!button.querySelector('svg path') && button.textContent === '';
    })()`), true, 'The book icon is visible without an icon font or text');

    // A real touch must open the explorer, and the explorer covers the ball.
    let center = await evaluate(`(() => {const r=document.querySelector('#tac-theater-floating-launcher').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
    await touch('touchStart', center.x, center.y);
    await touch('touchEnd');
    await waitFor(`!!document.querySelector('#tac-theater-overlay')`);
    assert.equal(await evaluate(`document.elementFromPoint(${center.x},${center.y})?.closest('#tac-theater-overlay') !== null`), true);
    await evaluate(`document.querySelector('[data-theater-close]').click()`);
    await waitFor(visibleBall);

    // Dragging stays interactive and does not accidentally open the explorer.
    await touch('touchStart', center.x, center.y);
    await touch('touchMove', center.x - 60, center.y - 50);
    await touch('touchEnd');
    assert.equal(await evaluate(`document.querySelector('#tac-theater-overlay') === null`), true);
    await waitFor(visibleBall);
    const saved = await evaluate(`JSON.parse(localStorage.getItem('tac-theater-floating-position'))`);
    assert.ok(Number.isFinite(saved?.left) && Number.isFinite(saved?.top), 'Touch dragging saves the position');

    // Shrinking, rotating and zooming must recover a ball at the old edge.
    for (const [width, height] of [[320, 480], [844, 390]]) {
      await setViewport(width, height);
      await waitFor(visibleBall);
    }
    await call('Emulation.setPageScaleFactor', { pageScaleFactor: 1.75 });
    await waitFor(visibleBall);
    await call('Emulation.setPageScaleFactor', { pageScaleFactor: 1 });

    // A saved desktop position must not place the mobile ball off screen.
    await evaluate(`localStorage.setItem('tac-theater-floating-position',JSON.stringify({left:1800,top:1200}))`);
    await setViewport(390, 844);
    await call('Page.navigate', { url: baseUrl + path });
    await waitFor('window.__ready === true');
    await waitFor(visibleBall);
    await evaluate(`__fixture.settings.mode='off';__fixture.mountTheaterLaunchers()`);
    assert.equal(await evaluate(`document.querySelector('#tac-theater-floating-launcher') === null && __fixture.state.theaterFloatingCleanups.size === 0`), true);
    await evaluate(`__fixture.settings.mode='floating';__fixture.mountTheaterLaunchers();__fixture.mountTheaterLaunchers()`);
    await waitFor(visibleBall);
    assert.equal(await evaluate(`document.querySelectorAll('#tac-theater-floating-launcher').length`), 1);
    console.log('PASS ' + (path === '/' ? 'mobile page' : 'embedded mobile host') + ': visible book icon, touch, drag, viewport recovery, saved position and cleanup');
  }
} finally {
  socket?.close();
  const exited = new Promise(resolve => browser.once('exit', resolve));
  browser.kill();
  await Promise.race([exited, sleep(3000)]);
  server.close();
  await rm(profile, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
}
