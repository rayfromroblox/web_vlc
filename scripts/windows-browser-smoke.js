const fs = require('node:fs');

const net = require('node:net');

const os = require('node:os');

const path = require('node:path');

const { spawn, spawnSync } = require('node:child_process');

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function freePort() {
  const server = net.createServer();

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const { port } = server.address();

  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));

  return port;
}

function inlinePage(publicDirectory, fixture) {
  const indexPath = path.join(publicDirectory, 'index.html');
  const html = fs.readFileSync(indexPath, 'utf8');
  const stylesheet = fs.readFileSync(path.join(publicDirectory, 'style.css'), 'utf8');
  const app = fs.readFileSync(path.join(publicDirectory, 'app.js'), 'utf8');
  const stylesheetTag = '<link rel="stylesheet" href="style.css?v=1.0.0">';
  const appTag = '<script src="app.js?v=1.0.0"></script>';

  if (!html.includes(stylesheetTag) || !html.includes(appTag)) {
    throw new Error('The page no longer has the expected stylesheet or app script tags.');
  }

  if (app.includes('</script')) {
    throw new Error('The app script contains a closing script tag and cannot be inlined safely.');
  }

  const fixtureJson = JSON.stringify(fixture).replaceAll('<', '\\u003c');
  const fetchShim = `<script>const fixture=${fixtureJson};const nativeFetch=window.fetch.bind(window);window.fetch=(url,options)=>url==='/videos'?Promise.resolve(new Response(JSON.stringify(fixture),{status:200,headers:{'Content-Type':'application/json'}})):nativeFetch(url,options);</script>`;

  return html
    .replace(stylesheetTag, `<style>${stylesheet}</style>`)
    .replace('<link rel="icon" href="favicon.svg" type="image/svg+xml">', '')
    .replace(appTag, `${fetchShim}<script>${app}</script>`);
}

function chromePath() {
  const candidates = [
    path.join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe')
  ];

  const found = candidates.find((candidate) => fs.existsSync(candidate));

  if (found) return found;

  const lookup = spawnSync('where.exe', ['chrome.exe'], { encoding: 'utf8' });
  const pathFromLookup = lookup.stdout.split(/\r?\n/).find((candidate) => candidate.trim());

  if (pathFromLookup) return pathFromLookup.trim();

  throw new Error('Google Chrome was not found on the Windows runner.');
}

async function waitForServer(serverProcess, baseUrl, readOutput) {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (serverProcess.exitCode !== null) {
      throw new Error(`web_vlc exited before readiness (${serverProcess.exitCode}).\n${readOutput()}`);
    }

    try {
      const response = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(1000) });

      if (response.ok && (await response.json()).app === 'web_vlc') return;
    } catch {
      await sleep(500);
    }
  }

  throw new Error(`web_vlc did not become ready.\n${readOutput()}`);
}

async function waitForDevTools(chromeProcess, profileDirectory, readOutput) {
  const activePortFile = path.join(profileDirectory, 'DevToolsActivePort');

  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (chromeProcess.exitCode !== null) {
      throw new Error(`Chrome exited before DevTools was ready (${chromeProcess.exitCode}).\n${readOutput()}`);
    }

    if (fs.existsSync(activePortFile)) {
      try {
        const [portText] = fs.readFileSync(activePortFile, 'utf8').split(/\r?\n/);
        const port = Number(portText);

        if (Number.isInteger(port) && port > 0) return port;
      } catch (error) {
        if (!['EBUSY', 'EPERM'].includes(error.code)) throw error;
      }
    }

    await sleep(250);
  }

  throw new Error(`Chrome did not expose its DevTools port.\n${readOutput()}`);
}

async function findPageTarget(port) {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`);
      const targets = await response.json();
      const page = targets.find((target) => target.type === 'page');

      if (page?.webSocketDebuggerUrl) return page;
    } catch { }

    await sleep(250);
  }

  throw new Error('Chrome did not expose a page target through DevTools.');
}

async function connectCdp(webSocketUrl) {
  const socket = new WebSocket(webSocketUrl);
  const pending = new Map();
  let nextId = 0;

  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', () => reject(new Error('Could not connect to Chrome DevTools.')), { once: true });
  });

  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    const request = pending.get(message.id);

    if (!request) return;

    pending.delete(message.id);
    clearTimeout(request.timer);

    if (message.error) request.reject(new Error(message.error.message));
    else request.resolve(message.result || {});
  });

  function send(method, params = {}) {
    const id = ++nextId;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Chrome DevTools timed out on ${method}.`));
      }, 20000);

      pending.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ id, method, params }));
    });
  }

  return { send, socket };
}

function stopProcess(process) {
  if (!process?.pid || process.exitCode !== null) return;

  spawnSync('taskkill.exe', ['/PID', String(process.pid), '/T', '/F'], { stdio: 'ignore' });
}

async function main() {
  const projectRoot = path.join(__dirname, '..');
  const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'webvlc-browser-'));
  const mediaDirectory = path.join(testRoot, 'media');
  const dataDirectory = path.join(testRoot, 'data');
  const profileDirectory = path.join(testRoot, 'chrome-profile');
  const port = await freePort();
  let serverProcess = null;
  let chromeProcess = null;
  let cdpSocket = null;
  let serverOutput = '';
  let chromeOutput = '';

  try {
    fs.mkdirSync(mediaDirectory, { recursive: true });
    fs.mkdirSync(dataDirectory, { recursive: true });

    for (let index = 1; index <= 1000; index += 1) {
      const name = `Track ${String(index).padStart(4, '0')}.mp3`;
      fs.writeFileSync(path.join(mediaDirectory, name), '');
    }

    const environment = {
      ...process.env,
      WEBVLC_DATA_DIR: dataDirectory,
      WEBVLC_MEDIA_DIR: mediaDirectory,
      WEBVLC_OPEN_BROWSER: '0',
      WEBVLC_PORT: String(port)
    };

    serverProcess = spawn(process.execPath, [path.join(projectRoot, 'start.js'), '--no-open'], {
      cwd: projectRoot,
      env: environment,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    const captureServerOutput = (chunk) => { serverOutput = `${serverOutput}${chunk.toString()}`.slice(-5000); };

    serverProcess.stdout.on('data', captureServerOutput);
    serverProcess.stderr.on('data', captureServerOutput);

    const baseUrl = `http://127.0.0.1:${port}`;
    await waitForServer(serverProcess, baseUrl, () => serverOutput);

    const libraryResponse = await fetch(`${baseUrl}/videos`);

    if (!libraryResponse.ok) throw new Error(`The library endpoint returned ${libraryResponse.status}.`);

    const library = await libraryResponse.json();
    const fixture = { videos: library.videos, library: library.library };
    const chromeExecutable = chromePath();

    fs.mkdirSync(profileDirectory, { recursive: true });

    chromeProcess = spawn(chromeExecutable, [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--remote-debugging-port=0',
      '--remote-allow-origins=*',
      `--user-data-dir=${profileDirectory}`,
      'about:blank'
    ], { stdio: ['ignore', 'ignore', 'pipe'] });

    const captureChromeOutput = (chunk) => { chromeOutput = `${chromeOutput}${chunk.toString()}`.slice(-5000); };

    chromeProcess.stderr.on('data', captureChromeOutput);

    const debuggingPort = await waitForDevTools(chromeProcess, profileDirectory, () => chromeOutput);
    const pageTarget = await findPageTarget(debuggingPort);
    const cdp = await connectCdp(pageTarget.webSocketDebuggerUrl);

    cdpSocket = cdp.socket;

    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');

    const { frameTree } = await cdp.send('Page.getFrameTree');
    const html = inlinePage(path.join(projectRoot, 'public'), fixture);

    await cdp.send('Page.setDocumentContent', { frameId: frameTree.frame.id, html });

    const evaluation = await cdp.send('Runtime.evaluate', {
      expression: "new Promise((resolve, reject) => { const start = Date.now(); const check = () => { const cards = document.querySelectorAll('.media-card').length; const count = document.getElementById('resultCount')?.textContent.trim(); if (cards === 72 && count === '1000 items') resolve({ cards, count }); else if (Date.now() - start > 20000) reject(new Error('Timed out waiting for 72 cards and a 1,000 item result count.')); else setTimeout(check, 50); }; check(); })",
      awaitPromise: true,
      returnByValue: true
    });

    if (evaluation.exceptionDetails) throw new Error(evaluation.exceptionDetails.exception?.description || evaluation.exceptionDetails.text);

    const result = evaluation.result?.value;

    if (result?.cards !== 72 || result.count !== '1000 items') {
      throw new Error(`Unexpected Chrome render result: ${JSON.stringify(result)}`);
    }

    process.stdout.write(`Rendered ${result.cards} cards from ${result.count} in Chrome.\n`);
  } finally {
    if (cdpSocket && cdpSocket.readyState === WebSocket.OPEN) cdpSocket.close();

    stopProcess(chromeProcess);
    stopProcess(serverProcess);

    fs.rmSync(testRoot, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
