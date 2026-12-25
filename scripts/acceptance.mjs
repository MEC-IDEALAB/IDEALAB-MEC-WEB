import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { createServer } from 'node:net';
import { chromium } from 'playwright';
import AxeBuilder from '@axe-core/playwright';

// Real local production server/browser; no substituted backend or auth session.
// This gate covers the public/configuration slice. Live member acceptance is a
// separate mandatory gate before enabling operational services.
async function availablePort() {
  const reservation = createServer();
  await new Promise((resolve, reject) => { reservation.once('error', reject); reservation.listen(0, '127.0.0.1', resolve); });
  const port = reservation.address().port;
  await new Promise((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
  return port;
}
const port = await availablePort();
const base = `http://127.0.0.1:${port}`;
const workspaceRoot = resolve(process.cwd());
const acceptanceArtifactDirectory = resolve(process.env.ACCEPTANCE_ARTIFACT_DIR ?? 'artifacts/acceptance');
if (!acceptanceArtifactDirectory.startsWith(`${workspaceRoot}${sep}`)) {
  throw new Error('ACCEPTANCE_ARTIFACT_DIR must stay inside the project checkout.');
}
const acceptanceArtifact = name => resolve(acceptanceArtifactDirectory, name);
await mkdir(acceptanceArtifactDirectory, { recursive: true });
function observeFilmExit(page) {
  const exit = page.evaluate(() => new Promise(resolve => {
    const root = document.documentElement;
    const capture = () => {
      const mark = document.querySelector('.loader-build').getBoundingClientRect();
      return { inert: document.getElementById('site-content')?.inert === true,
        opacity: getComputedStyle(document.querySelector('.boot-loader')).opacity,
        bootAge: performance.now() - Number(root.dataset.bootStarted),
        visualAge: performance.now() - Number(root.dataset.bootVisualStarted),
        markSize: { width: mark.width, height: mark.height } };
    };
    if (root.dataset.boot === 'leaving') { resolve(capture()); return; }
    const observer = new MutationObserver(() => { if (root.dataset.boot === 'leaving') { observer.disconnect(); resolve(capture()); } });
    observer.observe(root, { attributes: true, attributeFilter: ['data-boot'] });
  }));
  // Keep browser teardown from masking the first failing assertion when an
  // earlier loader check exits before this observation is awaited.
  exit.catch(() => {});
  return exit;
}
async function setTheme(page, theme) {
  await page.waitForFunction(() => {
    const currentTheme = document.documentElement.dataset.theme;
    const dark = currentTheme === 'dark' || (currentTheme !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches);
    return Array.from(document.querySelectorAll('.theme-toggle')).some(button =>
      button.getClientRects().length > 0 && button.getAttribute('aria-pressed') === String(dark));
  });
  const toggle = page.locator('.theme-toggle:visible').first();
  await toggle.waitFor({ state: 'visible' });
  const dark = await toggle.getAttribute('aria-pressed') === 'true';
  if (dark !== (theme === 'dark')) {
    await toggle.click();
    await page.waitForFunction(target => {
      const pressed = String(target === 'dark');
      return Array.from(document.querySelectorAll('.theme-toggle')).some(button =>
        button.getClientRects().length > 0 && button.getAttribute('aria-pressed') === pressed);
    }, theme);
    await page.waitForFunction(() => document.getAnimations().filter(animation => 'transitionProperty' in animation).every(animation => animation.playState !== 'running'), null, { timeout: 2500 });
  }
}
async function elementContrast(page, selector) {
  return page.locator(selector).evaluate(element => {
    const luminance = color => {
      const channels = color.match(/[\d.]+/g).slice(0, 3).map(Number);
      const rgb = color.startsWith('color(srgb ') ? channels.map(channel => channel * 255) : channels;
      return rgb.map(channel => {
      const value = channel / 255;
      return value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4;
      }).reduce((sum, value, index) => sum + value * [.2126, .7152, .0722][index], 0);
    };
    const [foreground, background] = [getComputedStyle(element).color, getComputedStyle(element).backgroundColor].map(luminance).sort((a, b) => b - a);
    return (foreground + .05) / (background + .05);
  });
}
async function contrastAgainst(page, textSelector, backgroundSelector) {
  return page.locator(textSelector).evaluate((element, selector) => {
    const luminance = color => {
      const channels = color.match(/[\d.]+/g).slice(0, 3).map(Number);
      const rgb = color.startsWith('color(srgb ') ? channels.map(channel => channel * 255) : channels;
      return rgb.map(channel => {
      const value = channel / 255;
      return value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4;
      }).reduce((sum, value, index) => sum + value * [.2126, .7152, .0722][index], 0);
    };
    const foreground = luminance(getComputedStyle(element).color);
    const background = luminance(getComputedStyle(document.querySelector(selector)).backgroundColor);
    return (Math.max(foreground, background) + .05) / (Math.min(foreground, background) + .05);
  }, backgroundSelector);
}
async function contrastEachAgainst(page, textSelector, backgroundSelector) {
  return page.locator(textSelector).evaluateAll((elements, selector) => {
    const luminance = color => {
      const channels = color.match(/[\d.]+/g).slice(0, 3).map(Number);
      const rgb = color.startsWith('color(srgb ') ? channels.map(channel => channel * 255) : channels;
      return rgb.map(channel => {
        const value = channel / 255;
        return value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4;
      }).reduce((sum, value, index) => sum + value * [.2126, .7152, .0722][index], 0);
    };
    return elements.map(element => {
      const surface = element.closest(selector);
      if (!surface) return null;
      const foreground = luminance(getComputedStyle(element).color);
      const background = luminance(getComputedStyle(surface).backgroundColor);
      return (Math.max(foreground, background) + .05) / (Math.min(foreground, background) + .05);
    });
  }, backgroundSelector);
}
async function loadPageImages(page) {
  for (const image of await page.locator('img:not(.ticker-track img)').all()) await image.scrollIntoViewIfNeeded();
  await page.waitForFunction(() => [...document.images].every(image => image.complete && image.naturalWidth > 0));
}
async function checkHomeControls(page, theme) {
  for (const name of ['Event carousel controls', 'Choose an event']) {
    assert.equal(await page.getByRole('group', { name, exact: true }).count(), 1);
  }
  const ticker = page.locator('.maker-ticker-content:focus-visible');
  for (let i = 0; i < 60 && !await ticker.count(); i++) await page.keyboard.press('Tab');
  assert.equal(await ticker.count(), 1, 'Ticker is keyboard reachable');
  const ring = await ticker.evaluate(node => {
    const style = getComputedStyle(node);
    return [style.outlineWidth, style.outlineStyle, style.outlineColor];
  });
  assert.deepEqual(ring, ['3px', 'solid', theme === 'dark' ? 'rgb(5, 5, 5)' : 'rgb(255, 224, 41)']);
}
const accessibilityIncomplete = [];
async function auditAccessibility(page, label) {
  const result = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  const violations = result.violations.map(({ id, impact, description, nodes }) => ({
    id,
    impact,
    description,
    nodes: nodes.map(({ target, failureSummary }) => ({ target, failureSummary })),
  }));
  assert.deepEqual(violations, [], `axe WCAG checks pass for ${label}: ${JSON.stringify(violations)}`);
  accessibilityIncomplete.push({
    label,
    findings: result.incomplete.map(({ id, nodes }) => ({
      id,
      targets: nodes.map(({ target }) => target),
    })),
  });
}
async function writeAccessibilityIncompleteReport() {
  const incompleteByRule = new Map();
  for (const snapshot of accessibilityIncomplete) for (const finding of snapshot.findings) {
    let rule = incompleteByRule.get(finding.id);
    if (!rule) {
      rule = { snapshots: new Set(), targets: new Map() };
      incompleteByRule.set(finding.id, rule);
    }
    rule.snapshots.add(snapshot.label);
    for (const target of finding.targets) rule.targets.set(JSON.stringify(target), target);
  }
  const rules = [...incompleteByRule.entries()].map(([id, rule]) => ({
    id,
    snapshots: [...rule.snapshots],
    targets: [...rule.targets.values()],
  }));
  const report = {
    note: 'Axe incomplete findings are manual-review prompts, separate from automated violations.',
    snapshotCount: accessibilityIncomplete.length,
    rules,
  };
  await writeFile(acceptanceArtifact('accessibility-incomplete.json'), `${JSON.stringify(report, null, 2)}\n`);
  console.log(`AXE INCOMPLETE (manual review prompts, not violations): ${JSON.stringify({ snapshots: report.snapshotCount, rules })}`);
}
async function storageSnapshot(page) {
  return page.evaluate(() => {
    const entries = (storage) => Array.from({ length: storage.length }, (_, index) => storage.key(index))
      .filter(key => key !== null)
      .sort()
      .map(key => [key, storage.getItem(key)]);
    return JSON.stringify({ local: entries(localStorage), session: entries(sessionStorage) });
  });
}
const env = { ...process.env, VERCEL_ENV: 'production', NEXT_PUBLIC_SUPABASE_URL: '', NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: '', ENABLE_MEMBER_PLATFORM: 'false', ENABLE_MEMBER_PLATFORM_PRODUCTION: 'false', ENABLE_MEMBER_PLATFORM_TEST: 'false', IDEALAB_ISOLATED_ACCEPTANCE_BUILD: 'true', ENABLE_DESIGN_PREVIEW: 'true' };
// Workspace navigation is checked against rendered links, grouping, touch
// targets and viewport geometry below, rather than obsolete fixed-bar CSS.
const server = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start', '--hostname', '127.0.0.1', '--port', String(port)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
let serverOutput = '';
server.stdout.on('data', chunk => { serverOutput = (serverOutput + chunk).slice(-5000); });
server.stderr.on('data', chunk => { serverOutput = (serverOutput + chunk).slice(-5000); });
let browser;
let previewOffServer;
let recoveryConfigServer;
try {
  let ready = false;
  for (let attempt = 0; attempt < 60; attempt++) {
    if (server.exitCode !== null) throw new Error(`Acceptance server exited: ${serverOutput}`);
    if (serverOutput.includes('Ready in')) {
      try { const response = await fetch(base); if (response.ok && server.exitCode === null) { ready = true; break; } } catch { /* Server starting. */ }
    }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  assert(ready, 'Production server must become ready');
  const home = await fetch(base);
  assert.equal(home.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(home.headers.get('x-frame-options'), 'DENY');
  assert.equal(home.headers.get('referrer-policy'), 'origin');
  const policy = home.headers.get('content-security-policy');
  assert.match(policy, /frame-ancestors 'none'/);
  const nonce = policy.match(/(?:^|;)\s*script-src[^;]*'nonce-([^']+)'/)?.[1];
  assert(nonce, 'Every rendered HTML response must carry a nonce-based script policy');
  assert.match(policy, /object-src 'none'/);
  assert.doesNotMatch(policy.match(/script-src[^;]+/)?.[0] ?? '', /unsafe-inline|unsafe-eval/);
  const html = await home.text();
  assert.match(html, /rel="manifest"[^>]*href="\/manifest\.webmanifest"/, 'Home must link the install manifest');
  const manifestResponse = await fetch(base + '/manifest.webmanifest');
  assert.equal(manifestResponse.status, 200);
  const manifest = await manifestResponse.json();
  assert.equal(manifest.name, 'IDEALAB MEC');
  assert.equal(manifest.start_url, '/');
  assert.equal(manifest.scope, '/');
  assert.equal(manifest.display, 'standalone');
  for (const size of [192, 512]) {
    const icon = manifest.icons.find(item => item.sizes === `${size}x${size}` && item.type === 'image/png');
    assert(icon, `Install icon ${size} must be declared`);
    const iconResponse = await fetch(new URL(icon.src, base));
    assert.equal(iconResponse.status, 200);
    assert.match(iconResponse.headers.get('content-type'), /^image\/png/);
    const png = Buffer.from(await iconResponse.arrayBuffer());
    assert.equal(png.readUInt32BE(16), size);
    assert.equal(png.readUInt32BE(20), size);
  }
  const inlineScripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)].filter(([, attributes]) => !/\bsrc=/.test(attributes));
  assert(inlineScripts.length > 0, 'Rendered page should include framework and application scripts');
  assert(inlineScripts.every(([, attributes]) => attributes.match(/\bnonce=["']([^"']+)["']/)?.[1] === nonce), 'Inline scripts must receive the response nonce');
  const repeatedHome = await fetch(base);
  const repeatedNonce = repeatedHome.headers.get('content-security-policy')?.match(/(?:^|;)\s*script-src[^;]*'nonce-([^']+)'/)?.[1];
  assert(repeatedNonce && repeatedNonce !== nonce, 'Each page response must use a fresh nonce');
  const signInResponse = await fetch(base + '/sign-in');
  assert.equal(signInResponse.headers.get('referrer-policy'), 'origin', 'Sign-in URLs must not be sent as same-origin referrers');
  const authCallbackResponse = await fetch(base + '/auth/callback', { redirect: 'manual' });
  assert.equal(authCallbackResponse.headers.get('referrer-policy'), 'no-referrer', 'Auth callback URLs must never be sent as referrers');
  for (const path of ['/account-access', '/app', '/app/profile', '/app/settings', '/app/visits', '/app/borrowing', '/app/requests', '/app/requests/new', '/app/workspace']) {
    const response = await fetch(base + path, { redirect: 'manual' });
    assert.equal(response.status, 307, `${path} must not be accessible without auth`);
    assert.match(response.headers.get('location'), /\/sign-in\?notice=configuration$/);
    assert.match(response.headers.get('cache-control'), /private.*no-store/);
    assert.match(response.headers.get('content-security-policy'), /script-src[^;]*'nonce-/);
  }
  assert.equal((await fetch(base + '/unknown-page')).status, 404);
  browser = await chromium.launch({ headless: true });
  const consentContext = await browser.newContext({ reducedMotion: 'reduce' });
  try {
    const telemetryRequests = [];
    await consentContext.route(/\/_vercel\/(?:insights|speed-insights)|vitals\.vercel-insights\.com|va\.vercel-scripts\.com/, route => {
      telemetryRequests.push(new URL(route.request().url()).pathname);
      return route.abort();
    });
    const consentPage = await consentContext.newPage();
    for (const path of ['/', '/lab', '/sign-in']) {
      const response = await consentPage.goto(base + path, { waitUntil: 'networkidle' });
      assert.equal(response?.status(), 200, `Initial visit loads ${path}`);
    }
    assert.deepEqual(telemetryRequests, [], 'Initial visit sends no optional telemetry requests');
    console.log('PASS: production-mode first visits send no optional telemetry before consent.');
  } finally {
    await consentContext.close();
  }
  const serviceWorkerResponse = await fetch(base + '/sw.js');
  assert.equal(serviceWorkerResponse.status, 200);
  assert.match(await serviceWorkerResponse.text(), /request\.mode !== 'navigate'/, 'The offline worker must not intercept API or asset requests');
  const pwaContext = await browser.newContext();
  const pwaPage = await pwaContext.newPage();
  await pwaPage.goto(base, { waitUntil: 'domcontentloaded' });
  await pwaPage.waitForFunction(async () => Boolean((await navigator.serviceWorker?.getRegistration('/'))?.active), null, { timeout: 10000 });
  await pwaPage.waitForFunction(() => Boolean(navigator.serviceWorker?.controller));
  const shellPaths = await pwaPage.evaluate(async () => {
    const names = await caches.keys();
    const keys = await Promise.all(names.map(async name => (await caches.open(name)).keys()));
    return keys.flat().map(request => new URL(request.url).pathname).sort();
  });
  assert.deepEqual(shellPaths, ['/brand/app-icon-192.png', '/brand/app-icon-512.png', '/brand/app-icon-maskable.svg', '/offline.css', '/offline.html'], 'Only the static offline screen, its stylesheet and app icons may be cached');
  await pwaContext.setOffline(true);
  await pwaPage.goto(base + '/app/profile', { waitUntil: 'domcontentloaded' });
  await pwaPage.getByRole('heading', { name: 'Back online soon.' }).waitFor();
  assert.match(await pwaPage.locator('main').innerText(), /never stored for offline use/i);
  assert.equal(await pwaPage.locator('body').evaluate(element => getComputedStyle(element).display), 'grid', 'The offline stylesheet must load from the cache under the site CSP');
  await pwaPage.waitForFunction(() => { const image = document.querySelector('main img'); return Boolean(image?.complete && image.naturalWidth > 0); });
  const cachedMemberRoutes = await pwaPage.evaluate(async () => (await Promise.all((await caches.keys()).map(async name => (await caches.open(name)).keys()))).flat().map(request => new URL(request.url).pathname).filter(path => path.startsWith('/app/') || path.startsWith('/auth/')));
  assert.deepEqual(cachedMemberRoutes, [], 'Member and auth routes must never enter the offline cache');
  await pwaContext.setOffline(false);
  await pwaContext.close();
  const projectPreviewContext = await browser.newContext();
  const projectPreview = await projectPreviewContext.newPage();
  await projectPreview.goto(base + '/design/project-create');
  await projectPreview.waitForFunction(()=>!document.getElementById('site-content')?.inert && !document.documentElement.dataset.boot);
  await projectPreview.getByLabel('Project title', {exact:true}).fill('A preserved idea');
  await projectPreview.getByLabel('What are you building?', {exact:true}).fill('Details must remain available.');
  await projectPreview.evaluate(() => { Object.defineProperty(window, 'indexedDB', {value:{open(){throw new Error('storage denied');}},configurable:true}); });
  await projectPreview.getByRole('button',{name:'Create project'}).click();
  await projectPreview.getByRole('heading',{name:'Check your earlier submission'}).waitFor();
  assert.equal(await projectPreview.getByLabel('Your title',{exact:true}).inputValue(),'A preserved idea');
  assert.equal(await projectPreview.getByLabel('Your description',{exact:true}).inputValue(),'Details must remain available.');
  await projectPreviewContext.close();
  const projectRaceContext=await browser.newContext();
  const projectA=await projectRaceContext.newPage(),projectB=await projectRaceContext.newPage();
  let previewPosts=0;
  for(const tab of [projectA,projectB]){tab.on('request',request=>{if(request.method()==='POST')previewPosts++;});await tab.goto(base+'/design/project-create');await tab.getByLabel('Project title',{exact:true}).waitFor();await tab.waitForFunction(()=>!document.getElementById('site-content')?.inert && !document.documentElement.dataset.boot);}
  await projectA.getByLabel('Project title',{exact:true}).fill('First idea');
  await projectA.getByLabel('What are you building?',{exact:true}).fill('First details');
  await projectB.getByLabel('Project title',{exact:true}).fill('Other idea');
  await projectB.getByLabel('What are you building?',{exact:true}).fill('Other details');
  await projectA.getByRole('button',{name:'Create project'}).click();
  await projectA.getByText('Design preview only. No project was submitted.').waitFor();
  await projectB.getByRole('button',{name:'Create project'}).click();
  assert.equal(await projectB.getByLabel('Your other title',{exact:true}).inputValue(),'Other idea');
  assert.equal(await projectB.getByLabel('Your other description',{exact:true}).inputValue(),'Other details');
  await projectB.evaluate(()=>Object.defineProperty(window,'indexedDB',{value:{open(){throw new Error('storage denied');}},configurable:true}));
  await projectB.getByRole('button',{name:'Retry saved submission'}).click();
  assert.equal(await projectB.getByLabel('Saved submission title',{exact:true}).inputValue(),'First idea');
  assert.equal(await projectB.getByLabel('Your title',{exact:true}).inputValue(),'Other idea');
  assert.equal(await projectB.getByLabel('Your description',{exact:true}).inputValue(),'Other details');
  assert.equal(previewPosts,0,'Preview must not send a project action');
  await projectRaceContext.close();
  const markerPreviewContext=await browser.newContext();
  await markerPreviewContext.addInitScript(()=>{
    localStorage.setItem('idealab-mec:preview-project-create:v1:11111111-1111-4111-8111-111111111111:22222222-2222-4222-8222-222222222222','1');
    Object.defineProperty(window,'indexedDB',{value:{open(){throw new Error('storage denied');}},configurable:true});
  });
  const markerPreview=await markerPreviewContext.newPage();let markerPosts=0;
  markerPreview.on('request',request=>{if(request.method()==='POST')markerPosts++;});
  await markerPreview.goto(base+'/design/project-create');
  await markerPreview.getByRole('button',{name:/Review saved project/}).click();
  await markerPreview.getByText('Design preview only. No submission was checked.').waitFor();
  assert.equal(markerPosts,0,'Preview recovery must not call a server action');
  await markerPreviewContext.close();
  const context = await browser.newContext();
  // The dedicated loader contexts above measure the first visit. These public
  // content checks represent a repeat visit, so the short intro splash should
  // not make unrelated page interactions start while content is inert.
  await context.addInitScript(() => sessionStorage.setItem('idealab-mec:loader-seen:v3', '1'));
  const page = await context.newPage();
  const errors = [];
  const cspErrors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error' && /content security policy|refused to/i.test(message.text())) cspErrors.push(message.text()); });
  await mkdir(acceptanceArtifactDirectory, { recursive: true });
  const loaderContext = await browser.newContext();
  const loaderPage = await loaderContext.newPage();
  const loaderConsoleErrors = [];
  loaderPage.on('console', message => { if (message.type() === 'error') loaderConsoleErrors.push(message.text()); });
  let releaseStyles;
  const stylesReady = new Promise(resolve => { releaseStyles = resolve; });
  let stylesheetRequests = 0;
  let stylesheetHoldMs = 0;
  let stylesReleaseTimer;
  await loaderPage.route('**/_next/static/**/*.css', async route => {
    stylesheetRequests += 1;
    if (!stylesReleaseTimer) stylesReleaseTimer = setTimeout(releaseStyles, 450);
    const heldSince = Date.now();
    await stylesReady;
    stylesheetHoldMs = Math.max(stylesheetHoldMs, Date.now() - heldSince);
    await route.continue();
  });
  let releaseScripts;
  const scriptsReady = new Promise(resolve => { releaseScripts = resolve; });
  await loaderPage.route('**/_next/static/**/*.js', async route => { await scriptsReady; await route.continue(); });
  await loaderPage.goto(base, { waitUntil: 'commit' });
  await loaderPage.locator('.boot-loader').waitFor({ state: 'visible' });
  await loaderPage.waitForFunction(() => document.getElementById('site-content')?.inert === true);
  await loaderPage.waitForFunction(() => Number(document.documentElement.dataset.bootVisualStarted) > 0);
  const sceneReady = await loaderPage.locator('.boot-loader').evaluate(element => ({
    css: getComputedStyle(element).getPropertyValue('--intro-scene-ready').trim(),
    titleOpacity: Number(getComputedStyle(element.querySelector('.loader-core')).opacity),
    fields: element.querySelectorAll('.ascii-hand image').length,
  }));
  assert(sceneReady.css === '1' && sceneReady.titleOpacity === 0 && sceneReady.fields === 2, 'The timeline starts with decoded hand textures and the first act, before the intentional late brand reveal');
  // Observe before taking timeline screenshots: hydration/PNG capture must not
  // make the test miss the short leaving state or measure an already hidden SVG.
  const loaderExitState = observeFilmExit(loaderPage);
  releaseStyles();
  assert(stylesheetRequests > 0 && stylesheetHoldMs >= 400, `The delayed-CSS check holds a real stylesheet request for at least 400ms: ${JSON.stringify({ stylesheetRequests, stylesheetHoldMs })}`);
  clearTimeout(stylesReleaseTimer);
  await loaderPage.keyboard.press('Tab');
  assert.equal(await loaderPage.evaluate(() => Boolean(document.activeElement?.closest('#site-content'))), false, 'Covered page controls cannot receive keyboard focus before hydration');
  assert.equal(await loaderPage.locator('.boot-loader').evaluate(element => getComputedStyle(element).pointerEvents), 'auto', 'Boot screen blocks pointer input while it covers the page');
  assert.equal(await loaderPage.locator('.loader-progress').count(), 0, 'The old line progress indicator is removed');
  const hand = loaderPage.locator('.ascii-hand--left');
  const handPosition = await hand.evaluate(element => getComputedStyle(element).translate);
  await loaderPage.waitForTimeout(200);
  assert.notEqual(await hand.evaluate(element => getComputedStyle(element).translate), handPosition, 'Original ASCII hands visibly reach toward one another');
  const decodedTextures = await loaderPage.locator('.ascii-sprite').evaluateAll(elements => Promise.all(elements.map(async element => {
    const image = new Image(); image.src = element.getAttribute('href'); await image.decode();
    return { width: image.naturalWidth, height: image.naturalHeight };
  })));
  assert.equal(decodedTextures.length, 4, 'The film loads its two hands, television and energy textures');
  assert(decodedTextures.every(texture => texture.width === 1800 && texture.height >= 750), 'Every high-resolution glyph texture really decodes before the script plays');
  const buildMarkerSizeDuringLoading = await loaderPage.locator('.loader-build').evaluate(element => {
    const rect = element.getBoundingClientRect();
    return { width: rect.width, height: rect.height };
  });
  assert(await loaderPage.getByRole('button', { name: 'Skip intro' }).evaluate(element => element.getBoundingClientRect().height) >= 48, 'Styled Skip intro retains a 48px touch target');
  releaseScripts();
  const exitState = await loaderExitState;
  assert.equal(exitState.inert, true, 'Page content stays inert at the instant the loader begins its exit');
  assert(exitState.visualAge >= 2400, `The complete composition receives its full 2.4-second visible intro (${Math.round(exitState.visualAge)} ms)`);
  assert(exitState.bootAge >= exitState.visualAge && exitState.bootAge < 8000, `A normal first visit completes before the 8-second startup watchdog (${Math.round(exitState.bootAge)} ms)`);
  assert.deepEqual(exitState.markSize, buildMarkerSizeDuringLoading, 'The prototype mark keeps one size through the CSS fallback to fade handoff');
  assert.match(await loaderPage.locator('.boot-loader').evaluate(element => getComputedStyle(element).transitionDuration), /^0\.24s(?:,|$)/, 'Boot screen has a measured fade-out');
  await loaderPage.locator('.boot-loader').waitFor({ state: 'hidden' });
  assert.equal(await loaderPage.locator('#site-content').evaluate(element => element.inert), false, 'Page content becomes interactive after the loader exits');
  if (!await loaderPage.getByRole('link', { name: 'Skip to content' }).evaluate(element => element === document.activeElement)) await loaderPage.keyboard.press('Tab');
  assert(await loaderPage.getByRole('link', { name: 'Skip to content' }).evaluate(element => element === document.activeElement), 'Keyboard navigation resumes at the skip link after the loader exits');
  await loaderPage.getByRole('heading', { level: 1 }).waitFor();
  await loaderPage.waitForTimeout(100);
  assert.deepEqual(loaderConsoleErrors, [], 'The early inert attribute must not cause hydration warnings or browser errors');
  await loaderPage.reload();
  assert.equal(await loaderPage.locator('html').getAttribute('data-boot'), null, 'Loader does not repeat on reload in the same visit');
  await loaderPage.goto(base + '/sign-in');
  assert.equal(await loaderPage.locator('html').getAttribute('data-boot'), null, 'Loader does not repeat between pages');
  await loaderPage.goto(`${base}/?loader=preview`);
  await loaderPage.waitForFunction(() => document.documentElement.dataset.boot === 'loading');
  await loaderPage.waitForFunction(() => Number(document.documentElement.dataset.bootVisualStarted) > 0);
  assert.notEqual(await loaderPage.locator('.loader-ascii').evaluate(element => getComputedStyle(element).transform), 'none', 'Local preview query replays the film after its one-time visit');
  await loaderPage.getByRole('button', { name: 'Skip intro' }).click();
  await loaderPage.locator('.boot-loader').waitFor({ state: 'hidden' });
  assert.equal(await loaderPage.locator('#site-content').evaluate(element => element.inert), false, 'Skipping the intro releases page interaction');
  assert(await loaderPage.getByRole('link', { name: 'Skip to content' }).evaluate(element => element === document.activeElement), 'Skipping the intro hands keyboard focus to the skip link');
  await loaderContext.close();

  // Sample each of the four acts deterministically against the real CSS
  // keyframes on a held preview page so screenshot capture and machine speed
  // cannot drift past the narrow 2.4-second act windows.
  const filmBeatsContext = await browser.newContext();
  const filmBeatsPage = await filmBeatsContext.newPage();
  let releaseFilmBeatScripts;
  const filmBeatScriptsReady = new Promise(resolve => { releaseFilmBeatScripts = resolve; });
  await filmBeatsPage.route('**/_next/static/**/*.js', async route => { await filmBeatScriptsReady; await route.continue(); });
  await filmBeatsPage.goto(`${base}/?loader=preview`, { waitUntil: 'commit' });
  await filmBeatsPage.locator('.boot-loader').waitFor({ state: 'visible' });
  await filmBeatsPage.waitForFunction(() => Number(document.documentElement.dataset.bootVisualStarted) > 0);
  const seekFilm = ms => filmBeatsPage.locator('.boot-loader').evaluate((element, time) => {
    for (const animation of element.getAnimations({ subtree: true })) {
      animation.pause();
      animation.currentTime = time;
    }
    // Force style recomputation before sampling opacity/transform or capturing.
    return new Promise(resolve => requestAnimationFrame(() => resolve()));
  }, ms);
  const opacity = selector => filmBeatsPage.locator(selector).evaluate(element => Number(getComputedStyle(element).opacity));
  await seekFilm(300);
  assert(await opacity('.loader-chapter--one') >= .99 && await opacity('.loader-core') === 0 && await opacity('.ascii-tv') >= .99, 'Act one tunes the ASCII television into the hands while the first caption is readable');
  await filmBeatsPage.screenshot({ path: acceptanceArtifact('intro-act-one.png') });
  await seekFilm(850);
  assert(await opacity('.loader-chapter--two') >= .99 && await opacity('.ascii-packet--left') >= .99, 'Act two sends blue signal packets toward the fingertips');
  const packetPosition = await filmBeatsPage.locator('.ascii-packet--left').evaluate(element => getComputedStyle(element).translate);
  await seekFilm(1000);
  assert.notEqual(await filmBeatsPage.locator('.ascii-packet--left').evaluate(element => getComputedStyle(element).translate), packetPosition, 'The blue signal travels rather than remaining a static decoration');
  await filmBeatsPage.screenshot({ path: acceptanceArtifact('intro-act-two.png') });
  await seekFilm(1450);
  assert(await opacity('.loader-chapter--three') >= .99 && await opacity('.ascii-connection') >= .99 && await opacity('.ascii-tv') === 0 && await opacity('.ascii-burst') > .7, 'Act three forms the fingertip connection and expands a single code burst after leaving the television');
  assert(await filmBeatsPage.locator('.ascii-bridge').evaluate(element => Number.parseFloat(getComputedStyle(element).strokeDashoffset)) < .02, 'The connection bridge has drawn completely');
  await filmBeatsPage.screenshot({ path: acceptanceArtifact('intro-act-three.png') });
  await seekFilm(2100);
  assert(await opacity('.loader-core') >= .99 && await opacity('.loader-chapter--four') >= .99 && await opacity('.loader-ascii') < .1, 'Act four hands focus from the artwork to the readable IDEALAB identity');
  assert(await opacity('.loader-caption') >= .99, 'The final brand caption is readable before exit');
  const settledWords = await filmBeatsPage.locator('.loader-title-chunk > span').evaluateAll(elements => elements.every(word => {
    const box = word.getBoundingClientRect(), clip = word.parentElement.getBoundingClientRect();
    return Number(getComputedStyle(word).opacity) >= .99 && box.top >= clip.top - 1 && box.bottom <= clip.bottom + 1;
  }));
  assert(settledWords, 'The staggered brand lettering has fully cleared its masks in the final act');
  await filmBeatsPage.screenshot({ path: acceptanceArtifact('wordmark-loading.png') });
  releaseFilmBeatScripts();
  await filmBeatsContext.close();

  const earlySkipContext = await browser.newContext();
  const earlySkipPage = await earlySkipContext.newPage();
  await earlySkipPage.route('**/_next/static/**/*.js', route => route.abort());
  await earlySkipPage.goto(base, { waitUntil: 'domcontentloaded' });
  await earlySkipPage.locator('.boot-loader').waitFor({ state: 'visible' });
  await earlySkipPage.getByRole('button', { name: 'Skip intro' }).click();
  await earlySkipPage.locator('.boot-loader').waitFor({ state: 'hidden' });
  assert.equal(await earlySkipPage.locator('#site-content').evaluate(element => element.inert), false, 'Skip works with client chunks blocked');
  assert(await earlySkipPage.locator('.skip-link').evaluate(element => element === document.activeElement), 'Early skip hands off keyboard focus');
  await earlySkipContext.close();

  const explicitReplayContext = await browser.newContext({ reducedMotion: 'reduce' });
  const explicitReplayPage = await explicitReplayContext.newPage();
  await explicitReplayPage.goto(base + '/?intro=replay');
  await explicitReplayPage.waitForFunction(() => Number(document.documentElement.dataset.bootVisualStarted) > 0);
  const explicitHand = explicitReplayPage.locator('.ascii-hand--left');
  const explicitPosition = await explicitHand.evaluate(element => getComputedStyle(element).translate);
  await explicitReplayPage.waitForTimeout(200);
  assert.notEqual(await explicitHand.evaluate(element => getComputedStyle(element).translate), explicitPosition, 'Explicit replay opts into intro movement even with reduced motion');
  assert.equal(await explicitReplayPage.locator('.ticker-track').first().evaluate(element => getComputedStyle(element).animationName), 'none', 'Explicit intro replay preserves the reduced-motion preference for the page');
  const explicitVisualStart = await explicitReplayPage.evaluate(() => Number(document.documentElement.dataset.bootVisualStarted));
  await explicitReplayPage.locator('.boot-loader').waitFor({ state: 'hidden' });
  assert(await explicitReplayPage.evaluate(start => performance.now() - start, explicitVisualStart) >= 2400, 'Hydrated explicit replay completes its short intro under reduced motion');
  await explicitReplayContext.close();

  const compactLoaderContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await compactLoaderContext.addInitScript(() => sessionStorage.setItem('idealab-mec:visited', '1'));
  const compactLoaderPage = await compactLoaderContext.newPage();
  await compactLoaderPage.goto(base, { waitUntil: 'domcontentloaded' });
  await compactLoaderPage.waitForFunction(() => document.documentElement.dataset.boot === 'loading');
  assert.equal(await compactLoaderPage.locator('html').getAttribute('data-boot'), 'loading', 'The revised loader plays once in tabs carrying the previous visit marker');
  await compactLoaderPage.waitForFunction(() => Number(document.documentElement.dataset.bootVisualStarted) > 0);
  const compactExitPromise = observeFilmExit(compactLoaderPage);
  const compactScene = await compactLoaderPage.evaluate(() => {
    const root = document.documentElement;
    const core = document.querySelector('.loader-core').getBoundingClientRect();
    const mark = document.querySelector('.loader-build').getBoundingClientRect();
    return {
      scrollWidth: root.scrollWidth,
      viewportWidth: innerWidth,
      coreLeft: core.left,
      coreRight: core.right,
      markSize: { width: mark.width, height: mark.height },
    };
  });
  assert(compactScene.scrollWidth <= compactScene.viewportWidth && compactScene.coreLeft >= 0 && compactScene.coreRight <= compactScene.viewportWidth, `Compact loader composition stays within the viewport: ${JSON.stringify(compactScene)}`);
  assert.deepEqual(compactScene.markSize, { width: 66, height: 70 }, 'Compact loader uses its intended mobile prototype size');
  await compactLoaderPage.waitForFunction(() => performance.now() - Number(document.documentElement.dataset.bootVisualStarted) >= 2100);
  assert(await compactLoaderPage.locator('.loader-core').evaluate(element => Number(getComputedStyle(element).opacity)) >= .99, 'The final identity appears on phone screens before the film exits');
  await compactLoaderPage.screenshot({ path: acceptanceArtifact('wordmark-loading-mobile.png') });
  const compactExit = await compactExitPromise;
  assert(compactExit.visualAge >= 2400, `Compact loader receives the full 2.4-second intro (${Math.round(compactExit.visualAge)} ms)`);
  assert(compactExit.bootAge >= compactExit.visualAge && compactExit.bootAge < 8000, `Compact first visit completes before the 8-second watchdog (${Math.round(compactExit.bootAge)} ms)`);
  assert.deepEqual(compactExit.markSize, compactScene.markSize, 'Compact prototype mark stays the same size into its fade');
  await compactLoaderPage.waitForFunction(() => !document.documentElement.hasAttribute('data-boot'));
  await compactLoaderContext.close();

  const landscapeContext = await browser.newContext({ viewport: { width: 844, height: 390 } });
  const landscapePage = await landscapeContext.newPage();
  await landscapePage.goto(`${base}/?intro=replay`);
  await landscapePage.waitForFunction(() => Number(document.documentElement.dataset.bootVisualStarted) > 0);
  const landscapeExit = observeFilmExit(landscapePage);
  const landscapeSize = () => landscapePage.locator('.loader-build').evaluate(element => {
    const box = element.getBoundingClientRect(); return { width: box.width, height: box.height };
  });
  const landscapeLoadingSize = await landscapeSize();
  assert.deepEqual(landscapeLoadingSize, { width: 38, height: 40 }, 'Short landscape composition uses its compact brand mark while loading');
  await landscapePage.waitForFunction(() => performance.now() - Number(document.documentElement.dataset.bootVisualStarted) >= 2100);
  await landscapePage.screenshot({ path: acceptanceArtifact('wordmark-loading-landscape.png') });
  assert.deepEqual((await landscapeExit).markSize, landscapeLoadingSize, 'Short landscape brand mark does not resize when the intro begins to fade');
  await landscapeContext.close();

  const textureContext = await browser.newContext();
  const texturePage = await textureContext.newPage();
  let releaseTextures;
  const texturesHeld = new Promise(resolve => { releaseTextures = resolve; });
  let textureRequests = 0;
  await texturePage.route('**/intro/*.png', async route => { textureRequests++; await texturesHeld; await route.continue(); });
  await texturePage.goto(`${base}/?intro=replay`, { waitUntil: 'domcontentloaded' });
  await texturePage.waitForFunction(() => document.querySelectorAll('.ascii-sprite').length === 4);
  // Wait for the observed requests rather than a fixed 300ms scheduling window.
  // Slow CI/parallel local checks can delay CSS/layout and request interception.
  const textureRequestDeadline = Date.now() + 5000;
  while (textureRequests < 4 && Date.now() < textureRequestDeadline) await texturePage.waitForTimeout(25);
  assert(textureRequests >= 4, 'The real texture requests are held before decode');
  assert.equal(await texturePage.locator('html').getAttribute('data-boot-visual-started'), null, 'The film cannot consume its timeline while textures are unavailable');
  assert(await texturePage.locator('.boot-loader').evaluate(element => element.getAnimations({ subtree: true }).every(animation => animation.playState === 'paused')), 'Every film clock stays paused while textures load');
  releaseTextures();
  await texturePage.waitForFunction(() => Number(document.documentElement.dataset.bootVisualStarted) > 0);
  await texturePage.getByRole('button', { name: 'Skip intro' }).click();
  await textureContext.close();

  const brokenTextureContext = await browser.newContext();
  const brokenTexturePage = await brokenTextureContext.newPage();
  await brokenTexturePage.route('**/intro/hand-left.png', route => route.fulfill({ status: 404, body: '' }));
  await brokenTexturePage.goto(`${base}/?intro=replay`, { waitUntil: 'domcontentloaded' });
  await brokenTexturePage.waitForFunction(() => !document.documentElement.hasAttribute('data-boot'), null, { timeout: 5000 });
  assert.equal(await brokenTexturePage.locator('#site-content').evaluate(element => element.inert), false, 'A failed texture immediately releases the page instead of leaving a blank intro film');
  await brokenTextureContext.close();

  const reducedLoaderContext = await browser.newContext({ reducedMotion: 'reduce' });
  const reducedLoaderPage = await reducedLoaderContext.newPage();
  await reducedLoaderPage.setViewportSize({ width: 320, height: 568 });
  await reducedLoaderPage.addInitScript(() => localStorage.setItem('idealab-mec:theme', 'dark'));
  let releaseReducedScripts;
  const reducedScriptsReady = new Promise(resolve => { releaseReducedScripts = resolve; });
  await reducedLoaderPage.route('**/_next/static/**/*.js', async route => { await reducedScriptsReady; await route.continue(); });
  await reducedLoaderPage.goto(base, { waitUntil: 'commit' });
  await reducedLoaderPage.waitForLoadState('domcontentloaded');
  assert.equal(await reducedLoaderPage.locator('html').getAttribute('data-boot'), null, 'Reduced-motion users skip the brand intro before client hydration');
  assert.equal(await reducedLoaderPage.locator('#site-content').evaluate(element => element.inert), false, 'Reduced-motion users can access the page without waiting for hydration');
  assert.equal(await reducedLoaderPage.locator('.ascii-hand--left').evaluate(element => getComputedStyle(element).animationName), 'none', 'Brand loading respects reduced motion');
  assert.equal(await reducedLoaderPage.locator('.boot-loader').evaluate(element => getComputedStyle(element).display), 'none', 'Reduced-motion users do not receive a static overlay delay');
  assert.equal(await reducedLoaderPage.locator('.loader-core').evaluate(element => getComputedStyle(element).borderStyle), 'none', 'The wordmark loader uses the official open composition without a framed card');
  assert(await reducedLoaderPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Reduced-motion page has no horizontal overflow at 320px');
  await reducedLoaderPage.screenshot({ path: acceptanceArtifact('reduced-motion-dark-mobile.png') });
  releaseReducedScripts();
  await reducedLoaderPage.waitForLoadState('load');
  assert.equal(await reducedLoaderPage.locator('html').getAttribute('data-boot'), null, 'Hydrating later does not reintroduce the reduced-motion loader');
  await reducedLoaderPage.reload();
  assert.equal(await reducedLoaderPage.locator('html').getAttribute('data-boot'), null, 'Reduced-motion loader also stays first-visit only');
  await reducedLoaderContext.close();

  const motionChangeContext = await browser.newContext({ reducedMotion: 'no-preference' });
  const motionChangePage = await motionChangeContext.newPage();
  await motionChangePage.addInitScript(() => {
    const originalAdd = MediaQueryList.prototype.addEventListener;
    MediaQueryList.prototype.addEventListener = function (type, listener, options) {
      const listenerSource = Function.prototype.toString.call(listener);
      if (this.media === '(prefers-reduced-motion: reduce)' && type === 'change'
        && (listener.name === 'onMotionChange' || listenerSource.includes('.matches'))) {
        globalThis.__idealabReducedMotionListenerAttached = true;
      }
      return originalAdd.call(this, type, listener, options);
    };
  });
  let releaseMotionScripts;
  const motionScriptsReady = new Promise(resolve => { releaseMotionScripts = resolve; });
  await motionChangePage.route('**/_next/static/**/*.js', async route => { await motionScriptsReady; await route.continue(); });
  await motionChangePage.goto(`${base}/sign-in`, { waitUntil: 'commit' });
  await motionChangePage.locator('.boot-loader').waitFor({ state: 'visible' });
  await motionChangePage.waitForFunction(() => Number(document.documentElement.dataset.bootVisualStarted) > 0);
  releaseMotionScripts();
  await motionChangePage.waitForFunction(() => globalThis.__idealabReducedMotionListenerAttached === true, null, { timeout: 1800 });
  assert.equal(await motionChangePage.locator('html').getAttribute('data-boot'), 'loading', 'Preference changes are tested while the loader is still active');
  await motionChangePage.emulateMedia({ reducedMotion: 'reduce' });
  await motionChangePage.waitForFunction(() => !document.documentElement.hasAttribute('data-boot'), null, { timeout: 1200 });
  assert.equal(await motionChangePage.locator('#site-content').evaluate(element => element.inert), false, 'Switching to reduced motion during the intro immediately releases page interaction');
  assert.equal(await motionChangePage.locator('.boot-loader').evaluate(element => getComputedStyle(element).display), 'none', 'Switching to reduced motion during the intro removes the overlay');
  await motionChangeContext.close();

  const slowLoaderContext = await browser.newContext();
  const slowLoaderPage = await slowLoaderContext.newPage();
  let releaseSlowScripts;
  const slowScriptsReady = new Promise(resolve => { releaseSlowScripts = resolve; });
  await slowLoaderPage.route('**/_next/static/**/*.js', async route => { await slowScriptsReady; await route.continue(); });
  await slowLoaderPage.goto(base, { waitUntil: 'commit' });
  await slowLoaderPage.locator('.boot-loader').waitFor({ state: 'visible' });
  await slowLoaderPage.waitForFunction(() => Number(document.documentElement.dataset.bootVisualStarted) > 0);
  await slowLoaderPage.waitForTimeout(760);
  const slowReleaseAt = Date.now();
  releaseSlowScripts();
  await slowLoaderPage.waitForFunction(() => document.documentElement.dataset.boot === 'leaving');
  assert(Date.now() - slowReleaseAt < 10500, 'A delayed hydration completes within the remaining branded motion sequence');
  await slowLoaderPage.locator('.boot-loader').waitFor({ state: 'hidden' });
  await slowLoaderContext.close();

  const delayedVisualContext = await browser.newContext();
  const delayedVisualPage = await delayedVisualContext.newPage();
  await delayedVisualPage.addInitScript(() => {
    const holdScene = () => {
      const nonceStyle = document.querySelector('style[nonce]');
      if (!(nonceStyle instanceof HTMLStyleElement) || !nonceStyle.sheet) return false;
      const index = nonceStyle.sheet.insertRule('.boot-loader { --intro-scene-ready: 0 !important; }');
      globalThis.__idealabSceneHold = { sheet: nonceStyle.sheet, index };
      return true;
    };
    if (!holdScene()) {
      const observer = new MutationObserver(() => { if (holdScene()) observer.disconnect(); });
      observer.observe(document, { childList: true, subtree: true });
    }
  });
  await delayedVisualPage.goto(base, { waitUntil: 'commit' });
  await delayedVisualPage.locator('.boot-loader').waitFor({ state: 'visible' });
  await delayedVisualPage.waitForFunction(() => globalThis.__idealabSceneHold && document.querySelector('.loader-ascii').getAnimations().length > 0);
  await delayedVisualPage.waitForTimeout(6000);
  const heldScene = await delayedVisualPage.locator('.boot-loader').evaluate(element => ({
    marked: Number(document.documentElement.dataset.bootVisualStarted) > 0,
    animations: element.getAnimations({ subtree: true }).map(animation => ({ state: animation.playState, time: animation.currentTime })),
  }));
  assert(!heldScene.marked && heldScene.animations.length > 10 && heldScene.animations.every(animation => animation.state === 'paused' && Number(animation.time) <= 1), 'Every scripted clock stays at zero while scene CSS readiness is delayed');
  await delayedVisualPage.evaluate(() => {
    globalThis.__idealabSceneHold.sheet.deleteRule(globalThis.__idealabSceneHold.index);
    delete globalThis.__idealabSceneHold;
  });
  await delayedVisualPage.waitForFunction(() => Number(document.documentElement.dataset.bootVisualStarted) > 0, null, { timeout: 10000 });
  await delayedVisualPage.waitForFunction(() => document.documentElement.dataset.boot === 'leaving', null, { timeout: 10000 });
  const delayedVisualTiming = await delayedVisualPage.evaluate(() => ({
    bootAge: performance.now() - Number(document.documentElement.dataset.bootStarted),
    visualAge: performance.now() - Number(document.documentElement.dataset.bootVisualStarted),
  }));
  assert(delayedVisualTiming.bootAge > 6000, `Delayed scene readiness starts the intro only after CSS is ready (${Math.round(delayedVisualTiming.bootAge)} ms)`);
  assert(delayedVisualTiming.visualAge >= 2400, `The complete script still receives the full intro after delayed readiness (${Math.round(delayedVisualTiming.visualAge)} ms)`);
  await delayedVisualPage.locator('.boot-loader').waitFor({ state: 'hidden' });
  await delayedVisualContext.close();

  const watchdogContext = await browser.newContext();
  const watchdogPage = await watchdogContext.newPage();
  let releaseWatchdogScripts;
  const watchdogScriptsReady = new Promise(resolve => { releaseWatchdogScripts = resolve; });
  await watchdogPage.route('**/_next/static/**/*.js', async route => { await watchdogScriptsReady; await route.continue(); });
  await watchdogPage.goto(base, { waitUntil: 'commit' });
  await watchdogPage.locator('.boot-loader').waitFor({ state: 'visible' });
  await watchdogPage.waitForFunction(() => document.getElementById('site-content')?.inert === true);
  const watchdogStart = await watchdogPage.evaluate(() => Number(document.documentElement.dataset.bootStarted));
  await watchdogPage.waitForFunction(() => document.documentElement.dataset.boot === 'leaving', { timeout: 10000 });
  const visibleNoHydrationTiming = await watchdogPage.evaluate(start => ({
    bootAge: performance.now() - start,
    visualAge: performance.now() - Number(document.documentElement.dataset.bootVisualStarted),
  }), watchdogStart);
  assert(visibleNoHydrationTiming.visualAge >= 2400, `The inline fallback preserves the complete intro even without hydration (${Math.round(visibleNoHydrationTiming.visualAge)} ms)`);
  assert(visibleNoHydrationTiming.bootAge < 8000, `A visible loader exits before the 8-second startup watchdog (${Math.round(visibleNoHydrationTiming.bootAge)} ms)`);
  await watchdogPage.waitForFunction(() => !document.documentElement.hasAttribute('data-boot'));
  assert.equal(await watchdogPage.locator('#site-content').evaluate(element => element.inert), false, 'The no-hydration watchdog always releases page inertness');
  await watchdogPage.keyboard.press('Tab');
  assert(await watchdogPage.getByRole('link', { name: 'Skip to content' }).evaluate(element => element === document.activeElement), 'Keyboard navigation resumes after the no-hydration watchdog');
  await watchdogPage.locator('.maker-ticker-content').focus();
  assert.equal(await watchdogPage.locator('.ticker-track').first().evaluate(element => getComputedStyle(element).animationPlayState), 'paused', 'Keyboard focus can pause the ticker without hydration');
  releaseWatchdogScripts();
  await watchdogContext.close();

  const noVisualContext = await browser.newContext();
  const noVisualPage = await noVisualContext.newPage();
  let releaseNoVisualScripts;
  let noVisualCssInterceptedResolve;
  const noVisualScriptsReady = new Promise(resolve => { releaseNoVisualScripts = resolve; });
  const noVisualCssIntercepted = new Promise(resolve => { noVisualCssInterceptedResolve = resolve; });
  await noVisualPage.route('**/_next/static/**/*.css', async route => {
    noVisualCssInterceptedResolve();
    await route.fulfill({ status: 200, contentType: 'text/css', body: '' });
  });
  await noVisualPage.route('**/_next/static/**/*.js', async route => {
    await noVisualScriptsReady;
    await route.continue();
  });
  await noVisualPage.goto(base, { waitUntil: 'commit' });
  await noVisualPage.locator('.boot-loader').waitFor({ state: 'visible' });
  await noVisualCssIntercepted;
  const noVisualStart = await noVisualPage.evaluate(() => Number(document.documentElement.dataset.bootStarted));
  await noVisualPage.waitForFunction(() => !Number(document.documentElement.dataset.bootVisualStarted), null, { timeout: 1000 });
  await noVisualPage.waitForFunction(() => !document.documentElement.hasAttribute('data-boot'), { timeout: 10000 });
  const noVisualElapsed = await noVisualPage.evaluate(start => performance.now() - start, noVisualStart);
  assert(noVisualElapsed >= 8000 && noVisualElapsed < 10000, `The no-visual fallback releases within its bounded 8-second watchdog (${Math.round(noVisualElapsed)} ms)`);
  assert.equal(await noVisualPage.locator('#site-content').evaluate(element => element.inert), false, 'The no-visual fallback always releases page inertness');
  assert.equal(await noVisualPage.locator('.boot-loader').evaluate(element => getComputedStyle(element).display), 'none', 'The failed-CSS fallback stays hidden after its watchdog releases the page');
  releaseNoVisualScripts();
  await noVisualContext.close();

  for (const width of [1440, 390]) {
    const fallbackContext = await browser.newContext({ viewport: { width, height: 844 } });
    const fallbackPage = await fallbackContext.newPage();
    let releaseFallbackScripts;
    const fallbackScripts = new Promise(resolve => { releaseFallbackScripts = resolve; });
    await fallbackPage.route('**/_next/static/**/*.css', route => route.fulfill({ status: 200, contentType: 'text/css', body: '' }));
    await fallbackPage.route('**/_next/static/**/*.js', async route => { await fallbackScripts; await route.continue(); });
    await fallbackPage.goto(base, { waitUntil: 'commit' });
    const fallbackSkip = fallbackPage.getByRole('button', { name: 'Skip intro' });
    await fallbackSkip.waitFor({ state: 'visible' });
    assert(await fallbackSkip.evaluate(element => element.getBoundingClientRect().height) >= 48, `Failed-CSS Skip retains a 48px touch target at ${width}px`);
    assert.equal(await fallbackPage.locator('.loader-ascii').evaluate(element => getComputedStyle(element).display), 'none', 'Unstyled film layers are suppressed while scene CSS is unavailable');
    await fallbackSkip.click();
    await fallbackPage.locator('.boot-loader').waitFor({ state: 'hidden' });
    assert.equal(await fallbackPage.locator('#site-content').evaluate(element => element.inert), false, 'A real pointer click exits the failed-CSS intro before hydration');
    assert(await fallbackPage.getByRole('link', { name: 'Skip to content' }).evaluate(element => element === document.activeElement), 'Failed-CSS Skip restores keyboard focus');
    releaseFallbackScripts();
    await fallbackContext.close();
  }

  // Repeat visits skip the first-visit boot screen, so the ticker layout must
  // already be in its enhanced state before hydration begins.
  const revisitContext = await browser.newContext({ viewport: { width: 320, height: 667 } });
  const revisitPage = await revisitContext.newPage();
  await revisitPage.addInitScript(() => sessionStorage.setItem('idealab-mec:loader-seen:v3', '1'));
  let releaseRevisitScripts;
  const revisitScriptsReady = new Promise(resolve => { releaseRevisitScripts = resolve; });
  await revisitPage.route('**/_next/static/**/*.js', async route => { await revisitScriptsReady; await route.continue(); });
  await revisitPage.goto(base, { waitUntil: 'commit' });
  await revisitPage.getByRole('region', { name: 'IDEA Lab highlights' }).waitFor();
  await revisitPage.evaluate(() => document.fonts.ready);
  assert.equal(await revisitPage.locator('html').getAttribute('data-ticker-motion'), 'ready', 'Repeat visits prime ticker motion before hydration');
  assert.equal(await revisitPage.locator('html').getAttribute('data-automatic-motion'), 'paused', 'Automatic ticker motion remains paused until its control hydrates');
  await revisitPage.locator('.maker-ticker-content').focus();
  assert.equal(await revisitPage.locator('.ticker-track').first().evaluate(element => getComputedStyle(element).animationPlayState), 'paused');
  await revisitPage.evaluate(() => (document.activeElement instanceof HTMLElement) && document.activeElement.blur());
  assert.equal(await revisitPage.locator('.ticker-track').first().evaluate(element => getComputedStyle(element).animationPlayState), 'paused', 'Automatic ticker motion does not start before its pause control hydrates');
  const tickerGeometry = () => revisitPage.evaluate(() => [
    '.maker-ticker-region', '.hero',
  ].map(selector => {
    const { y, height } = document.querySelector(selector).getBoundingClientRect();
    return [Math.round(y + window.scrollY), Math.round(height)];
  }));
  const beforeTickerHydration = await tickerGeometry();
  releaseRevisitScripts();
  await revisitPage.getByRole('button', { name: 'Pause automatic motion' }).waitFor();
  assert.equal(await revisitPage.locator('.ticker-track').first().evaluate(element => getComputedStyle(element).animationPlayState), 'running', 'Ticker motion starts only after the pause control is ready');
  await revisitPage.waitForTimeout(300);
  await revisitPage.evaluate(() => document.fonts.ready);
  await revisitPage.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.deepEqual(await tickerGeometry(), beforeTickerHydration, 'Ticker hydration does not change page geometry on repeat visits');
  await revisitPage.getByRole('navigation', { name: 'Mobile primary navigation' }).getByRole('link', { name: 'Lab', exact: true }).click();
  await revisitPage.waitForURL(`${base}/lab`);
  assert.equal(await revisitPage.locator('html').getAttribute('data-ticker-motion'), 'ready', 'Client navigation preserves the globally primed ticker layout');
  await revisitPage.locator('.site-header .brand').click();
  await revisitPage.waitForURL(`${base}/`);
  await revisitPage.waitForTimeout(300);
  await revisitPage.evaluate(() => document.fonts.ready);
  assert.deepEqual(await tickerGeometry(), beforeTickerHydration, 'Returning to the homepage does not restore the taller static ticker rows');
  await revisitContext.close();

  const noScriptContext = await browser.newContext({ javaScriptEnabled: false });
  const noScriptPage = await noScriptContext.newPage();
  await noScriptPage.goto(base);
  assert(await noScriptPage.getByRole('heading', { name: 'Big ideas. Real things. Your move.' }).isVisible(), 'Homepage remains visible without JavaScript');
  assert(await noScriptPage.getByRole('link', { name: 'Discover projects', exact: true }).isVisible(), 'Server-rendered card links remain usable without animation enhancement');
  assert(await noScriptPage.getByRole('region', { name: 'IDEA Lab highlights' }).isVisible(), 'Top lab highlights remain available without JavaScript');
  assert.equal(await noScriptPage.locator('.ticker-track').first().evaluate(element => getComputedStyle(element).animationName), 'none', 'Ticker text stays still without JavaScript');
  const topStaticItems = noScriptPage.locator('.maker-ticker-content .ticker-run').first().locator('.ticker-item');
  assert.deepEqual(await topStaticItems.allTextContents(), ['AICTE × COGNICOR × MEC', 'Established in 2022', 'Engage · Explore · Experience · Express · Excel', 'From idea to prototype', 'Workshops · Training · Multidisciplinary STEM'], 'No-JavaScript visitors can read every top ticker highlight');
  assert.equal(await noScriptPage.locator('.ticker-run').nth(1).evaluate(element => getComputedStyle(element).display), 'none', 'Static tickers hide the duplicated visual copy');
  await noScriptPage.setViewportSize({ width: 320, height: 667 });
  assert(await noScriptPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Static no-JavaScript ticker rows have no horizontal overflow at 320px');
  await noScriptPage.screenshot({ path: acceptanceArtifact('home-tickers-nojs-320.png') });
  await noScriptPage.setViewportSize({ width: 375, height: 667 });
  assert(await noScriptPage.getByRole('navigation', { name: 'Mobile primary navigation' }).isVisible(), 'Mobile destinations remain available without JavaScript');
  await noScriptPage.getByRole('navigation', { name: 'Mobile primary navigation' }).getByRole('link', { name: 'Lab', exact: true }).click();
  await noScriptPage.waitForURL(`${base}/lab`);
  assert.equal(await noScriptPage.getByRole('navigation', { name: 'Mobile primary navigation' }).getByRole('link', { name: 'Lab', exact: true }).getAttribute('aria-current'), 'page', 'Server-rendered mobile navigation marks the current page without JavaScript');
  await noScriptContext.close();
  for (const width of [320, 375, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 950 });
    await page.goto(base);
    await page.getByRole('heading', { level: 1 }).waitFor();
    await page.waitForFunction(() => document.documentElement.dataset.tickerMotion === 'ready');
    await page.getByRole('button', { name: /automatic motion/i }).waitFor();
    const motionControlBox = await page.getByRole('button', { name: /automatic motion/i }).boundingBox();
    assert(motionControlBox && motionControlBox.width >= 44 && motionControlBox.height >= 44, `Motion control meets the 44px touch target at ${width}px`);
    assert(await page.evaluate(() => getComputedStyle(document.body).backgroundColor !== 'rgba(0, 0, 0, 0)'), 'The global theme stylesheet must be applied');
    assert.match(await page.title(), /IDEALAB MEC/);
    assert.equal(await page.locator('main').count(), 1);
    if (width <= 600) {
      const headerSignIn = await page.locator('.site-header .header-signin').boundingBox();
      assert(headerSignIn && headerSignIn.height >= 48, `Public sign-in remains a 48px touch target at ${width}px`);
      const visibleThemeToggle = page.locator('.theme-toggle:visible').first();
      const themeBounds = await visibleThemeToggle.boundingBox();
      assert(themeBounds && themeBounds.width >= 48 && themeBounds.height >= 48, `Public theme control remains a 48px touch target at ${width}px`);
    }
    assert.equal(await page.getByText('THE MAKER SPIRIT, AT MEC.', { exact: true }).count(), 0);
    assert.equal(await page.locator('.hero-footnote').count(), 0);
    assert.equal(await page.locator('.facility-card').count(), 3, 'Homepage shows three curated facility highlights');
    assert.equal(await page.locator('.hero-machine-photo img').count(), 1, 'Hero yellow card features the local Snapmaker machine photo');
    assert.equal(await page.locator('.machine-drawing').count(), 0, 'Hero yellow card no longer contains the machine illustration SVG');
    assert.match(await page.locator('.hero-machine-photo').textContent(), /Snapmaker A350T.*3D PRINTING.*LASER.*CNC/s, 'Hero photo caption names the machine and its functions');
    assert.equal(await page.locator('.try-poster').count(), 1, 'Homepage uses the oversized editorial question poster');
    assert.equal(await page.locator('.ideas-event-card').count(), 1, 'The ideas section pairs the poster with the event archive carousel');
    assert.match(await page.locator('#possibilities-title').textContent(), /Less.*what if.*More.*let’s.*try/s, 'The poster preserves the confirmed IDEA Lab headline');
    assert(await page.locator('.poster-headline').evaluate(element => element.scrollWidth <= element.clientWidth + 1), `Editorial heading fits its poster at ${width}px`);
    assert(await page.locator('.about-mark').getByText('IDEA', { exact: false }).count() === 1, 'IDEA Lab lockup remains beside the about copy');
    assert.equal(await page.locator('.path-card').count(), 3, 'Homepage offers three clear activity paths');
    for (const card of await page.locator('.path-card').all()) {
      assert(await card.getByRole('heading', { level: 3 }).isVisible(), 'Each activity card has a visible title');
      assert((await card.locator('p').textContent())?.trim(), 'Each activity card explains its purpose');
      assert(await card.evaluate(element => element.scrollWidth <= element.clientWidth + 1), `Activity card fits within the ${width}px layout`);
    }
    if (width === 1440) {
      const firstTimelineStep = page.locator('.journey-steps li[data-reveal="timeline-step"]').first();
      await firstTimelineStep.scrollIntoViewIfNeeded();
      await page.waitForFunction(() => {
        const step = document.querySelector('.journey-steps li[data-reveal="timeline-step"]');
        return Boolean(step?.getAnimations().some(animation => animation.playState === 'running'));
      }, null, { timeout: 2000 });
      assert(await firstTimelineStep.evaluate(element => element.getAnimations().some(animation => animation.playState === 'running')), 'Scrolling to the process timeline starts its reveal animation');
      await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
      for (const card of await page.locator('.path-card').all()) {
        await page.mouse.move(0, 0);
        await page.waitForTimeout(300);
        const before = await card.evaluate(element => ({ background: getComputedStyle(element).backgroundColor, color: getComputedStyle(element).color, transform: getComputedStyle(element).transform }));
        await card.hover();
        await page.waitForTimeout(300);
        const after = await card.evaluate(element => ({ background: getComputedStyle(element).backgroundColor, color: getComputedStyle(element).color, transform: getComputedStyle(element).transform }));
        assert.equal(after.background, before.background, 'Path-card hover preserves the background color');
        assert.equal(after.color, before.color, 'Path-card hover preserves the text color');
        assert.notEqual(after.transform, before.transform, 'All three path cards move on hover');
        await page.mouse.move(0, 0);
        await page.waitForTimeout(300);
        const beforeFocus = await card.evaluate(element => ({ background: getComputedStyle(element).backgroundColor, color: getComputedStyle(element).color, transform: getComputedStyle(element).transform }));
        const cardLink = card.locator('.card-link');
        await cardLink.focus();
        await page.waitForTimeout(300);
        const afterFocus = await card.evaluate(element => ({ background: getComputedStyle(element).backgroundColor, color: getComputedStyle(element).color, transform: getComputedStyle(element).transform }));
        assert.equal(afterFocus.background, beforeFocus.background, 'Path-card focus preserves the background color');
        assert.equal(afterFocus.color, beforeFocus.color, 'Path-card focus preserves the text color');
        assert.notEqual(afterFocus.transform, beforeFocus.transform, 'All three path cards move on keyboard focus');
        await cardLink.evaluate(element => element.blur());
      }
      await page.mouse.move(0, 0);
    }
    const labTicker = page.getByRole('region', { name: 'IDEA Lab highlights' });
    const quoteTicker = page.getByRole('region', { name: 'Ideas to keep you making' });
    assert.equal(await quoteTicker.count(), 1, 'A second quote ribbon appears before the footer');
    assert.equal(await quoteTicker.locator('.ticker-run').first().locator('.ticker-item').count(), 3, 'The lower ribbon contains three original lab mottos');
    assert.equal(await quoteTicker.locator('.ticker-track').evaluate(element => getComputedStyle(element).animationName), 'idealab-ticker-marquee', 'The quote ribbon has automatic movement');
    if (width === 1440) {
      await quoteTicker.scrollIntoViewIfNeeded();
      await page.mouse.move(0, 0);
      const vectorOrbit = page.locator('.home-vector-orbits');
      const vectorSun = page.locator('.home-vector-sun');
      assert.equal(await vectorOrbit.evaluate(element => getComputedStyle(element).animationPlayState), 'running', 'Home vector orbit moves with automatic motion enabled');
      assert.equal(await vectorSun.evaluate(element => getComputedStyle(element).animationPlayState), 'running', 'Home vector sun pulses with automatic motion enabled');
      const before = await quoteTicker.locator('.ticker-track').evaluate(element => getComputedStyle(element).transform);
      await page.waitForTimeout(160);
      assert.notEqual(await quoteTicker.locator('.ticker-track').evaluate(element => getComputedStyle(element).transform), before, 'The quote ribbon visibly advances over time');
      await quoteTicker.locator('.quote-ticker-content').focus();
      assert.equal(await quoteTicker.locator('.ticker-track').evaluate(element => getComputedStyle(element).animationPlayState), 'paused', 'Keyboard focus pauses the quote ribbon');
      assert.equal(await vectorOrbit.evaluate(element => getComputedStyle(element).animationPlayState), 'paused', 'Keyboard focus pauses the home vector orbit');
      assert.equal(await vectorSun.evaluate(element => getComputedStyle(element).animationPlayState), 'paused', 'Keyboard focus pauses the home vector sun');
      await page.evaluate(() => document.activeElement?.blur());
      assert.equal(await quoteTicker.locator('.ticker-track').evaluate(element => getComputedStyle(element).animationPlayState), 'paused', 'The quote ribbon stays paused after keyboard focus leaves');
      await page.getByRole('button', { name: 'Resume automatic motion' }).click();
      assert.equal(await quoteTicker.locator('.ticker-track').evaluate(element => getComputedStyle(element).animationPlayState), 'running', 'A single footer setting explicitly resumes the quote ribbon');
      assert.equal(await vectorOrbit.evaluate(element => getComputedStyle(element).animationPlayState), 'running', 'The footer setting resumes the home vector orbit');
      assert.equal(await vectorSun.evaluate(element => getComputedStyle(element).animationPlayState), 'running', 'The footer setting resumes the home vector sun');
    }
    await page.evaluate(() => scrollTo({ top: 0, behavior: 'instant' }));
    assert.equal(await labTicker.count(), 1, 'Homepage has one labelled institutional highlights ticker');
    assert.equal(await page.locator('.site-header .brand-wordmark').count(), 1, 'The site header retains the official IDEALAB MEC wordmark');
    assert.equal(await labTicker.locator('.ticker-item').first().textContent(), 'AICTE × COGNICOR × MEC');
    assert.equal(await labTicker.locator('.ticker-separator').first().textContent(), '\\\\', 'Top ticker facts are divided by the requested double-slash marker');
    assert.equal(await labTicker.locator('.ticker-track').first().evaluate(element => getComputedStyle(element).animationName), 'idealab-ticker-marquee', 'Top highlights move on the marquee track');
    assert.equal(await labTicker.locator('.ticker-track').first().evaluate(element => getComputedStyle(element).animationDirection), 'reverse', 'Top highlights advance toward the right');
    assert.notEqual(await labTicker.locator('.maker-ticker-band').evaluate(element => getComputedStyle(element).transform), 'none', 'Top highlights band is tilted');
    assert.equal(await labTicker.locator('.maker-ticker-band').evaluate(element => getComputedStyle(element).backgroundColor), 'rgb(0, 0, 0)', 'Top highlights band uses black');
    assert.equal(await labTicker.locator('.maker-ticker-band').evaluate(element => getComputedStyle(element).color), 'rgb(255, 224, 41)', 'Top ticker text uses yellow');
    const publicHeaderBox = await page.locator('.site-header').boundingBox();
    const topTickerBox = await labTicker.boundingBox();
    assert(publicHeaderBox && topTickerBox && topTickerBox.y >= publicHeaderBox.y + publicHeaderBox.height - 1, 'Top carousel appears after the public navigation/header');
    assert.equal(await page.getByRole('button', { name: /automatic motion/i }).count(), 1, 'A single accessible motion control is available in the footer');
    assert.equal(await page.getByRole('button', { name: /automatic motion/i }).getAttribute('aria-controls'), 'maker-ticker past-events-carousel quote-ticker', 'The motion control identifies all automatic motion regions');
    assert.equal(await page.locator('.past-event-slide').count(), 4, 'The event carousel contains four archive cards');
    assert.equal(await page.locator('.past-event-slide[aria-hidden="true"] img[loading="lazy"]').count(), 3, 'Inactive archive photos use browser lazy loading');
    const eventWindow = await page.locator('.event-carousel-window').boundingBox();
    const activeEventImage = await page.locator('.past-event-slide[aria-hidden="false"] .event-slide-image').boundingBox();
    assert(eventWindow && activeEventImage && activeEventImage.x < eventWindow.x + eventWindow.width && activeEventImage.x + activeEventImage.width > eventWindow.x, 'The active event image remains inside the visible carousel window');
    assert.deepEqual(await page.locator('.past-event-slide h3').allTextContents(), ['TRIAD', 'ARDUIGNITE', 'Technical training for school students', 'TinyML hands-on workshop'], 'Carousel labels remain attached to their existing events');
    assert.deepEqual(await page.locator('.past-event-slide .event-slide-date').allTextContents(), ['10 SEP 2025', '02 AUG 2025', '04 AUG 2024', '22 AUG 2023'], 'Carousel dates remain unchanged');
    const eventImageSources = await page.locator('.past-event-slide img').evaluateAll(images => images.map(image => new URL(image.getAttribute('src'), location.href).searchParams.get('url')));
    assert.deepEqual(eventImageSources, ['/events/triad.jpeg', '/events/arduignite.jpeg', '/events/robotics-training.jpg', '/events/raspberry-pi-workshop.jpg'], 'Only archive carousel images three and four use the clearer alternate photos');
    assert.equal(await page.locator('.past-event-carousel button[aria-label*="Pause"]').count(), 0, 'The event carousel has no separate pause control');
    assert(await page.locator('.facility-headline').evaluate(element => getComputedStyle(element).fontFamily.toLowerCase().includes('editorial')), 'The sketch-to-object headline uses the new local Bricolage display face');
    assert(await page.locator('.playful-site').evaluate(element => getComputedStyle(element).backgroundImage.includes('linear-gradient') && !getComputedStyle(element).backgroundImage.includes('radial-gradient')), 'Notebook cross grid replaces dotted page background');
    await page.locator('.site-footer').scrollIntoViewIfNeeded();
    await loadPageImages(page);
    assert(await page.locator('img').evaluateAll(images => images.length >= 2 && images.every(image => image.complete && image.naturalWidth > 0)), 'Every displayed logo/image must load');
    for (const captureTarget of [page.locator('.try-poster'), page.locator('.ideas-event-card'), page.locator('.about-section')]) {
      await captureTarget.scrollIntoViewIfNeeded();
      await page.waitForTimeout(560);
      await captureTarget.evaluate(element => Promise.all(element.getAnimations({ subtree: true }).map(animation => animation.finished.catch(() => undefined))));
    }
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.locator('.hero-copy').evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished)));
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `No horizontal overflow at ${width}px`);
    await page.screenshot({ path: acceptanceArtifact(`home-${width}.png`), fullPage: true });
    await page.locator('.editorial-posters').screenshot({ path: acceptanceArtifact(`editorial-posters-${width}.png`) });
    await page.locator('.about-section').screenshot({ path: acceptanceArtifact(`about-lockup-${width}.png`) });
    if (width === 1440) await page.screenshot({ path: acceptanceArtifact('home-hero-1440.png') });
    if (width === 320) {
      const motionViewport = page.locator('.maker-ticker-content');
      await motionViewport.focus();
      assert.equal(await labTicker.locator('.ticker-track').first().evaluate(element => getComputedStyle(element).animationPlayState), 'paused');
      assert.equal(await quoteTicker.locator('.ticker-track').evaluate(element => getComputedStyle(element).animationPlayState), 'paused', 'Keyboard focus on the top highlights pauses all home tickers');
      await page.evaluate(() => (document.activeElement instanceof HTMLElement) && document.activeElement.blur());
      assert.equal(await labTicker.locator('.ticker-track').first().evaluate(element => getComputedStyle(element).animationPlayState), 'paused', 'Keyboard focus latches motion off after focus leaves');
      await page.getByRole('button', { name: 'Resume automatic motion' }).click();
      assert.equal(await labTicker.locator('.ticker-track').first().evaluate(element => getComputedStyle(element).animationPlayState), 'running', 'The footer motion setting explicitly resumes highlights');
      await page.getByRole('button', { name: 'Pause automatic motion' }).click();
      assert.equal(await page.evaluate(() => localStorage.getItem('idealab-mec:automatic-motion:v1')), 'paused', 'A manual pause is remembered across page loads');
      await page.reload();
      await page.getByRole('button', { name: 'Resume automatic motion' }).waitFor();
      assert.equal(await labTicker.locator('.ticker-track').first().evaluate(element => getComputedStyle(element).animationPlayState), 'paused', 'The remembered pause is applied before and after hydration');
      await page.getByRole('button', { name: 'Resume automatic motion' }).click();
    }
  }
  await page.setViewportSize({ width: 1000, height: 900 });
  await page.goto(base);
  const eventCarousel = page.locator('.past-event-carousel');
  await eventCarousel.scrollIntoViewIfNeeded();
  const nextEvent = eventCarousel.getByRole('button', { name: 'Next event' });
  await eventCarousel.hover();
  await page.waitForTimeout(7100);
  assert.equal(await eventCarousel.locator('.event-carousel-status').textContent(), '02 / 04', 'Resting a desktop pointer over the image does not stop autoplay');
  await nextEvent.click();
  assert.equal(await eventCarousel.locator('.event-carousel-status').textContent(), '03 / 04', 'Manual navigation works alongside autoplay');
  await page.waitForFunction(() => document.querySelectorAll('.past-event-slide')[3]?.getAttribute('aria-hidden') === 'false', null, { timeout: 7600 });
  assert(await eventCarousel.locator('.event-carousel-track').evaluate(element => element.style.transform.startsWith('translate3d(300%,')), 'The image carousel continues moving toward the right');
  await page.setViewportSize({ width: 320, height: 667 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.reload();
  assert.equal(await page.locator('.ticker-track').first().evaluate(element => getComputedStyle(element).animationName), 'none', 'Reduced-motion preference keeps homepage ticker text still');
  assert.equal(await page.locator('.quote-ticker-content .ticker-track').evaluate(element => getComputedStyle(element).animationName), 'none', 'Reduced-motion disables the quote ribbon movement');
  const staticQuotes = page.locator('.quote-ticker-content');
  await staticQuotes.focus();
  await page.keyboard.press('ArrowRight');
  await page.waitForTimeout(160);
  assert(await staticQuotes.evaluate(element => element.scrollLeft > 0), 'Keyboard users can scroll all quotes with reduced motion');
  await page.evaluate(() => document.activeElement?.blur());
  await eventCarousel.scrollIntoViewIfNeeded();
  const reducedMotionEventStatus = await eventCarousel.locator('.event-carousel-status').textContent();
  await page.waitForTimeout(7100);
  assert.equal(await eventCarousel.locator('.event-carousel-status').textContent(), reducedMotionEventStatus, 'Reduced-motion preference disables event-carousel autoplay');
  assert.deepEqual(await page.locator('.maker-ticker-content .ticker-run').first().locator('.ticker-item').allTextContents(), ['AICTE × COGNICOR × MEC', 'Established in 2022', 'Engage · Explore · Experience · Express · Excel', 'From idea to prototype', 'Workshops · Training · Multidisciplinary STEM'], 'Reduced-motion visitors can read every top ticker highlight');
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Reduced-motion ticker layout has no horizontal overflow');
  await page.screenshot({ path: acceptanceArtifact('home-tickers-reduced-motion-320.png') });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.setViewportSize({ width: 375, height: 900 });
  await page.goto(base);
  await setTheme(page, 'dark');
  assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');
  const secondTab = await page.context().newPage();
  await secondTab.goto(base);
  await setTheme(secondTab, 'light');
  await page.waitForFunction(() => document.documentElement.getAttribute('data-theme') === 'light');
  await secondTab.close();
  await setTheme(page, 'dark');
  await page.reload();
  assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark', 'Explicit dark theme survives reload');
  for (const width of [320, 375, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 950 });
    await page.goto(base);
    await page.locator('.site-footer').scrollIntoViewIfNeeded();
    await loadPageImages(page);
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.locator('.hero-copy').evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished)));
    assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme), 'dark');
    assert.equal(await page.evaluate(() => getComputedStyle(document.body).backgroundColor), 'rgb(0, 0, 0)', 'Dark canvas is jet black');
    assert.equal(await page.locator('.maker-ticker-band').evaluate(element => getComputedStyle(element).backgroundColor), 'rgb(215, 255, 0)', 'Dark ticker switches to its bright lime palette');
    assert.equal(await page.locator('.maker-ticker-band').evaluate(element => getComputedStyle(element).color), 'rgb(5, 5, 5)', 'Dark ticker keeps high-contrast black lettering');
    assert.equal(await page.locator('.principles-strip').evaluate(element => getComputedStyle(element).backgroundColor), 'rgb(11, 11, 11)', 'Dark section strip uses neutral black');
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `No dark-mode horizontal overflow at ${width}px`);
    await page.screenshot({ path: acceptanceArtifact(`home-dark-${width}.png`), fullPage: true });
    if (width === 1440) await page.screenshot({ path: acceptanceArtifact('home-dark-hero-1440.png') });
  }
  await page.evaluate(() => localStorage.removeItem('idealab-mec:theme'));
  await page.reload();
  await page.emulateMedia({ colorScheme: 'light' });
  assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme), 'light');
  await page.emulateMedia({ colorScheme: 'dark' });
  assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme), 'dark', 'System theme follows OS changes');
  await setTheme(page, 'light');
  await page.emulateMedia({ colorScheme: 'light' });
  for (const theme of ['light', 'dark']) {
    await setTheme(page, theme);
    const ratios = await page.evaluate(() => {
      function rgb(value) { return value.match(/[\d.]+/g).slice(0, 3).map(Number); }
      function luminance(color) { return rgb(color).map(channel => { const value = channel / 255; return value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4; }).reduce((sum, value, index) => sum + value * [.2126, .7152, .0722][index], 0); }
      function contrast(a, b) { const values = [luminance(a), luminance(b)].sort((a, b) => b - a); return (values[0] + .05) / (values[1] + .05); }
      const canvas = getComputedStyle(document.body);
      const primary = getComputedStyle(document.querySelector('.hero-actions .button-primary'));
      const plate = getComputedStyle(document.querySelector('.about-mark'));
      const posterLime = document.querySelector('.poster-line-lime');
      const posterPink = document.querySelector('.poster-line-pink');
      const ideaWord = document.querySelector('.about-word-idea');
      const labWord = document.querySelector('.about-word-lab');
      const aboutTitle = document.querySelector('.about-title-cutout');
      return {
        primary: contrast(primary.color, primary.backgroundColor),
        plate: contrast(plate.color, plate.backgroundColor),
        secondary: contrast(getComputedStyle(document.querySelector('.hero-description')).color, canvas.backgroundColor),
        posterLime: contrast(getComputedStyle(posterLime).color, getComputedStyle(posterLime, '::before').backgroundColor),
        posterPink: contrast(getComputedStyle(posterPink).color, getComputedStyle(posterPink, '::before').backgroundColor),
        posterCutout: contrast(getComputedStyle(posterLime.querySelector('.poster-cutout')).color, getComputedStyle(posterLime.querySelector('.poster-cutout')).backgroundColor),
        ideaWord: contrast(getComputedStyle(ideaWord).color, getComputedStyle(ideaWord, '::before').backgroundColor),
        labWord: contrast(getComputedStyle(labWord).color, getComputedStyle(labWord, '::before').backgroundColor),
        aboutTitle: contrast(getComputedStyle(aboutTitle).color, getComputedStyle(aboutTitle, '::before').backgroundColor),
      };
    });
    assert(ratios.primary >= 4.5, `${theme} primary action contrast`);
    assert(ratios.plate >= 4.5, `${theme} accent plate contrast`);
    assert(ratios.secondary >= 4.5, `${theme} secondary copy contrast`);
    for (const role of ['posterLime', 'posterPink', 'posterCutout', 'ideaWord', 'labWord', 'aboutTitle']) {
      assert(ratios[role] >= 3, `${theme} oversized ${role} contrast`);
    }
  }
  await setTheme(page, 'light');
  await page.setViewportSize({ width: 375, height: 900 });
  const blockedContext = await browser.newContext();
  await blockedContext.addInitScript(() => { Object.defineProperty(Storage.prototype, 'setItem', { value() { throw new DOMException('Browser storage disabled', 'SecurityError'); } }); });
  const blockedPage = await blockedContext.newPage();
  await blockedPage.goto(base);
  await setTheme(blockedPage, 'dark');
  assert.equal(await blockedPage.locator('html').getAttribute('data-theme'), 'dark');
  assert.equal(await blockedPage.locator('.theme-toggle').getAttribute('aria-pressed'), 'true', 'Applied choice remains accurately selected if saving is blocked');
  await blockedContext.close();
  await page.goto(base);
  await page.keyboard.press('Tab');
  const skip = page.getByRole('link', { name: 'Skip to content' });
  assert(await skip.evaluate(element => element === document.activeElement), 'Keyboard starts at skip link');
  const skipBox = await skip.boundingBox();
  assert(skipBox && skipBox.width > 1 && skipBox.height > 1 && skipBox.y >= 0, 'Focused skip link must be visible');
  await page.keyboard.press('Enter');
  await page.waitForURL(`${base}/#main-content`);
  assert.equal(new URL(page.url()).hash, '#main-content');
  await page.keyboard.press('Tab');
  assert(await page.evaluate(() => Boolean(document.activeElement?.closest('main'))), 'Skip link must move keyboard navigation into main content');
  await page.goto(base);
  await page.setViewportSize({ width: 375, height: 667 });
  const mobileNavigation = page.getByRole('navigation', { name: 'Mobile primary navigation' });
  assert(await mobileNavigation.isVisible(), 'Mobile top navigation is visible on narrow screens');
  assert.deepEqual(await mobileNavigation.locator('a span').allTextContents(), ['Home', 'Explore', 'Lab', 'Projects', 'Events'], 'Mobile top navigation mirrors the primary app destinations');
  assert.equal(await mobileNavigation.evaluate(element => getComputedStyle(element).position), 'static', 'Mobile destinations remain in document flow above the ticker');
  assert.equal(await page.locator('.site-header .automatic-motion-control').count(), 0, 'Header has no play/pause control');
  const mobileNavBox = await mobileNavigation.boundingBox();
  const mobileTickerBox = await page.locator('#maker-ticker').boundingBox();
  assert(mobileNavBox && mobileTickerBox && mobileNavBox.y < mobileTickerBox.y, 'Mobile destinations appear above the top ticker');
  assert.equal(await mobileNavigation.getByRole('link', { name: 'Home', exact: true }).getAttribute('aria-current'), 'page', 'Home is marked current on the homepage');
  await mobileNavigation.getByRole('link', { name: 'Lab', exact: true }).focus();
  assert(await mobileNavigation.getByRole('link', { name: 'Lab', exact: true }).evaluate(node => node === document.activeElement), 'Top navigation remains keyboard accessible');
  await mobileNavigation.getByRole('link', { name: 'Lab', exact: true }).click();
  await page.waitForURL(`${base}/lab`);
  assert.equal(await mobileNavigation.getByRole('link', { name: 'Lab', exact: true }).getAttribute('aria-current'), 'page', 'Top navigation identifies the selected route');
  await page.setViewportSize({ width: 1024, height: 768 });
  const desktopNavigation = page.getByRole('navigation', { name: 'Main navigation' });
  await desktopNavigation.waitFor();
  assert.equal(await mobileNavigation.isVisible(), false, 'Mobile top navigation hides at desktop widths');
  assert.equal(await desktopNavigation.locator('a[aria-current="page"]').count(), 1, 'Exactly one desktop link identifies the current page');
  await page.setViewportSize({ width: 375, height: 667 });
  await page.setViewportSize({ width: 801, height: 768 });
  await page.setViewportSize({ width: 800, height: 667 });
  assert(await mobileNavigation.isVisible(), 'Mobile top navigation remains available at its exact CSS breakpoint');
  await page.setViewportSize({ width: 375, height: 667 });
  await page.screenshot({ path: acceptanceArtifact('navigation-mobile-closed.png') });
  await page.goto(base + '/?error=invalid_request&error_code=bad_oauth_state&error_description=external-copy-must-not-render');
  await page.waitForURL(base + '/sign-in?notice=oauth-expired');
  await page.getByRole('status').getByText(/This Google sign-in attempt expired/).waitFor();
  assert.equal((await page.locator('main').innerText()).includes('external-copy-must-not-render'), false, 'External error descriptions are omitted');
  assert(await page.getByRole('button', { name: 'Sign in', exact: true }).isDisabled(), 'Expired-attempt feedback does not enable gated sign-in');
  await page.goto(base + '/sign-in');
  await page.getByRole('heading', { name: 'Sign in' }).waitFor();
  await page.locator('#auth-pixel-background[data-drawn="true"]').waitFor();
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.getByRole('button', { name: /(?:Pause|Resume) background motion/ }).waitFor();
  const resumeBackground = page.getByRole('button', { name: 'Resume background motion', exact: true });
  if (await resumeBackground.count()) await resumeBackground.click();
  assert.equal(await page.locator('#auth-pixel-background').getAttribute('data-renderer'), 'webgl', 'reference dot field uses the real GPU shader');
  const backgroundFrame = async () => (await page.screenshot({ clip: { x: 0, y: 170, width: 14, height: 400 } })).toString('base64');
  const movingFrame = await backgroundFrame();
  let changed = false;
  const motionDeadline = Date.now() + 3000;
  while (!changed && Date.now() < motionDeadline) {
    await page.waitForTimeout(150);
    changed = await backgroundFrame() !== movingFrame;
  }
  assert(changed, 'visible shader particles change between rendered frames');
  await page.getByRole('button', { name: 'Pause background motion', exact: true }).click();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const pausedFrame = await backgroundFrame();
  await page.waitForTimeout(180);
  assert.equal(await backgroundFrame(), pausedFrame, 'auth dot field pauses with the site motion preference');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.getByRole('button', { name: /background motion/ }).waitFor({ state: 'hidden' });
  assert.equal(await page.getByRole('button', { name: /background motion/ }).count(), 0, 'reduced motion leaves a static pixel field');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.getByRole('button', { name: 'Resume background motion', exact: true }).click();
  const shaderFailurePage = await context.newPage();
  await shaderFailurePage.addInitScript(() => {
    const NativeObserver = window.ResizeObserver;
    window.__shaderObserverDisconnects = 0;
    window.ResizeObserver = class extends NativeObserver {
      observe(target, options) {
        if (target.id === 'auth-pixel-background') throw new Error('Fixture resize initialization failure');
        return super.observe(target, options);
      }
      disconnect() { window.__shaderObserverDisconnects++; super.disconnect(); }
    };
  });
  await shaderFailurePage.goto(base + '/sign-in');
  await shaderFailurePage.locator('#auth-pixel-background[data-renderer="fallback"]').waitFor();
  assert.equal(await shaderFailurePage.evaluate(() => window.__shaderObserverDisconnects > 0), true, 'shader initialization failure releases its resize observer');
  assert(await shaderFailurePage.getByRole('heading', { name: 'Sign in', exact: true }).isVisible(), 'shader failure preserves the sign-in form');
  await shaderFailurePage.close();

  assert(await page.getByRole('button', { name: /Sign in/ }).isDisabled(), 'Missing config must disable sign-in');
  assert(await page.getByLabel('Email address').isDisabled());
  assert(await page.getByText(/Student account access is being prepared/i).filter({ visible: true }).isVisible());
  assert.equal(await page.getByText('Sign-in is unavailable in this release. Contact the lab team for account-access information.', { exact: true }).count(), 0, 'Stale sign-in warning is removed');
  assert(await page.getByRole('link', { name: 'Forgot password?' }).isVisible(), 'Sign-in offers a direct recovery path');
  await page.getByRole('link', { name: 'Create a new account' }).click();
  await page.getByRole('heading', { name: 'Create your account' }).waitFor();
  assert.equal(await page.locator('.auth-grid').getAttribute('data-auth-view'), 'create-account', 'The login card flips to account creation');
  await page.getByRole('link', { name: 'Back to sign in' }).click();
  await page.getByRole('heading', { name: 'Sign in' }).waitFor();
  assert.equal(await page.locator('.public-mobile-topnav').count(), 0, 'Auth routes do not inherit the website bottom navigation');
  await page.screenshot({ path: acceptanceArtifact('sign-in-mobile.png'), fullPage: true });
  for (const route of ['sign-in', 'sign-up']) {
    for (const theme of ['light', 'dark']) {
      for (const width of [320, 768, 1440]) {
        await page.setViewportSize({ width, height: 950 });
        await page.goto(`${base}/${route}`);
        await setTheme(page, theme);
        assert.equal(await page.locator('html').getAttribute('data-theme'), theme);
        assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `${route} fits ${width}px in ${theme}`);
        await page.screenshot({ path: acceptanceArtifact(`${route}-${theme}-${width}.png`), fullPage: true });
      }
    }
  }
  for (const route of ['forgot-password', 'reset-password']) {
    const response = await fetch(`${base}/${route}`);
    assert.equal(response.status, 200, `${route} remains available while member access is gated`);
    const html = await response.text();
    assert.match(html, /noindex, nofollow/, `${route} stays out of search results`);
    assert.match(html, /paused while the shared account platform is being secured/i, `${route} explains the disabled shared-account gate`);
  }
  for (const route of ['sign-in', 'sign-up']) {
    for (const theme of ['light', 'dark']) {
      for (const viewport of [{width:1366,height:768},{width:1440,height:900},{width:390,height:844},{width:375,height:667},{width:320,height:568}]) {
        await page.setViewportSize(viewport);
        await page.goto(base + '/' + route);
        await setTheme(page, theme);
        assert(await page.evaluate(() => getComputedStyle(document.body).backgroundColor !== 'rgba(0, 0, 0, 0)'), route + ' must load the global theme stylesheet');
        assert(await page.evaluate(() => document.documentElement.scrollHeight <= window.innerHeight + 1), route + ' fits ' + viewport.width + 'x' + viewport.height + ' in ' + theme);
        assert.equal(await page.locator('.auth-card').evaluate(card => getComputedStyle(card).flexDirection), 'column', 'Account form keeps its normal stacked layout');
        const authPhoto = route === 'sign-in' ? '/facilities/ultimaker.png' : '/events/raspberry-pi-workshop.jpg';
        assert((await page.locator('.auth-story .auth-photo-cutout img').getAttribute('src')).includes(encodeURIComponent(authPhoto)), 'Auth poster uses its distinct lab or event photograph');
        assert(await page.locator('.auth-poster-burst').count() >= 1, 'Auth artwork includes original decorative graphics');
        if (route === 'sign-in') {
          assert(await page.getByRole('button', {name:'Continue with Google'}).isDisabled(), 'Unverified Google activation stays disabled');
          assert(await contrastAgainst(page, '.auth-label-row a', '.auth-card') >= 4.5, 'The recovery link is readable against the sign-in card in both themes');
        } else {
          assert(await page.getByRole('heading', { name: 'Create your account' }).isVisible(), 'Signup explains that account access is still gated');
          assert.equal(await page.locator('.auth-signup-preview input:disabled').count(), 2, 'The signup layout shows gated email and password fields');
          assert(await page.getByRole('button', { name: 'Create account', exact: true }).isDisabled(), 'Account creation cannot be submitted while the member gate is off');
          assert.equal(await page.locator('.auth-signup-preview input[name]:not([type="hidden"]):not([name=""])').count(), 2, 'Gated real signup retains its email/password input names');
          assert.notEqual(await page.locator('.auth-signup-preview').getAttribute('action'), null, 'The form is wired to the real signup action while activation stays gated');
        }
      }
    }
  }
  for (const route of ['forgot-password', 'reset-password']) {
    for (const theme of ['light', 'dark']) {
      for (const width of [320, 375, 768, 1440]) {
        await page.setViewportSize({ width, height: 568 });
        await page.goto(`${base}/${route}`);
        await setTheme(page, theme);
        assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${route} fits ${width}px in ${theme} mode`);
        assert(await page.locator('.theme-toggle').isVisible(), `${route} keeps the direct theme toggle visible`);
        assert.equal(await page.locator('meta[name="robots"]').getAttribute('content'), 'noindex, nofollow');
        if (width === 320) await page.screenshot({ path: acceptanceArtifact(`${route}-${theme}-320.png`), fullPage: true });
      }
    }
  }
  await page.goto(base + '/sign-up');
  await page.getByRole('heading', { name: 'Create your account' }).waitFor();
  assert(await page.getByRole('button', { name: 'Create account', exact: true }).isDisabled(), 'Registration remains gated until the shared backend passes validation');
  const signupSupportLink = page.getByRole('link', { name: /contact the lab team/i });
  assert(await signupSupportLink.isVisible(), 'Signup gives visitors a support path while account creation is gated');
  assert.equal(await signupSupportLink.getAttribute('href'), 'mailto:idealab@mec.ac.in');
  assert((await signupSupportLink.boundingBox())?.height >= 48, 'Signup support link has a 48px touch target');
  await page.getByRole('link', { name: 'Back to sign in' }).click();
  await page.getByRole('heading', { name: 'Sign in' }).waitFor();
  const signInSupportLink = page.getByRole('link', { name: 'Contact the lab team' });
  assert(await signInSupportLink.isVisible(), 'Sign-in also gives visitors a support path while account access is gated');
  assert((await signInSupportLink.boundingBox())?.height >= 48, 'Sign-in support link has a 48px touch target');
  for (const route of ['sign-in', 'sign-up']) {
    for (const theme of ['light', 'dark']) {
      for (const viewport of [{ width: 320, height: 568 }, { width: 844, height: 390 }]) {
        for (const fontSize of ['100%', '200%']) {
          await page.setViewportSize(viewport);
          await page.goto(`${base}/${route}`);
          await setTheme(page, theme);
          await page.locator('.brand-loader').waitFor({ state: 'hidden' });
          await page.evaluate(async size => {
            document.documentElement.style.fontSize = size;
            await document.fonts.ready;
          }, fontSize);
          const supportLink = page.getByRole('link', { name: 'Contact the lab team' });
          const layout = await supportLink.evaluate(link => {
            const note = link.closest('.auth-support-note');
            const card = link.closest('.auth-card');
            const linkRect = link.getBoundingClientRect();
            const noteRect = note.getBoundingClientRect();
            const cardRect = card.getBoundingClientRect();
            return {
              documentWidth: document.documentElement.scrollWidth,
              viewportWidth: innerWidth,
              documentHeight: document.documentElement.scrollHeight,
              viewportHeight: innerHeight,
              link: { left: linkRect.left, right: linkRect.right, top: linkRect.top, bottom: linkRect.bottom, height: linkRect.height },
              note: { left: noteRect.left, right: noteRect.right, overflow: note.scrollWidth > note.clientWidth + 1 },
              card: { left: cardRect.left, right: cardRect.right, top: cardRect.top, bottom: cardRect.bottom },
            };
          });
          assert.equal(layout.documentWidth <= layout.viewportWidth, true, `${route} ${theme} ${fontSize} ${viewport.width}x${viewport.height} has no horizontal overflow: ${JSON.stringify(layout)}`);
          assert.equal(layout.note.overflow, false, `${route} ${theme} ${fontSize} support note wraps within its own width: ${JSON.stringify(layout)}`);
          assert.equal(layout.link.height >= 48, true, `${route} ${theme} ${fontSize} support link retains its 48px touch target`);
          assert.equal(layout.note.left >= layout.card.left && layout.note.right <= layout.card.right, true, `${route} ${theme} ${fontSize} support note stays inside the card`);
          assert.equal(layout.link.left >= layout.card.left && layout.link.right <= layout.card.right, true, `${route} ${theme} ${fontSize} support link stays inside the card`);
          if (layout.card.bottom > layout.viewportHeight) {
            assert(layout.documentHeight > layout.viewportHeight, `${route} ${theme} ${fontSize} enlarged content can scroll vertically`);
            const canScroll = await page.evaluate(() => {
              const root = document.documentElement;
              const previousBehavior = root.style.scrollBehavior;
              root.style.scrollBehavior = 'auto';
              window.scrollTo(0, root.scrollHeight);
              const moved = window.scrollY > 0;
              window.scrollTo(0, 0);
              root.style.scrollBehavior = previousBehavior;
              return moved;
            });
            assert.equal(canScroll, true, `${route} ${theme} ${fontSize} enlarged content responds to vertical scrolling`);
          }

          await page.evaluate(() => {
            if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
          });
          let keyboardFocused = false;
          for (let tab = 0; tab < 24 && !keyboardFocused; tab++) {
            await page.keyboard.press('Tab');
            keyboardFocused = await supportLink.evaluate(link => link === document.activeElement);
          }
          assert.equal(keyboardFocused, true, `${route} ${theme} ${fontSize} support link is reachable with Tab`);
          const focus = await supportLink.evaluate(link => {
            const rect = link.getBoundingClientRect();
            const cardRect = link.closest('.auth-card').getBoundingClientRect();
            const style = getComputedStyle(link);
            const extent = Number.parseFloat(style.outlineWidth) + Math.max(0, Number.parseFloat(style.outlineOffset) || 0);
            return {
              visible: rect.top >= extent && rect.bottom + extent <= innerHeight,
              horizontallyVisible: rect.left >= extent && rect.right + extent <= innerWidth,
              outlineStyle: style.outlineStyle,
              outlineWidth: Number.parseFloat(style.outlineWidth),
              extent,
              link: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom },
              card: { left: cardRect.left, right: cardRect.right, top: cardRect.top, bottom: cardRect.bottom },
            };
          });
          assert.equal(focus.visible, true, `${route} ${theme} ${fontSize} focused support link is brought into view`);
          assert.equal(focus.horizontallyVisible, true, `${route} ${theme} ${fontSize} focused support link remains inside the viewport`);
          assert.notEqual(focus.outlineStyle, 'none', `${route} ${theme} ${fontSize} keyboard focus has a visible outline`);
          assert(focus.outlineWidth >= 2, `${route} ${theme} ${fontSize} focus outline is at least 2px wide`);
          assert(focus.link.left - focus.extent >= focus.card.left && focus.link.right + focus.extent <= focus.card.right,
            `${route} ${theme} ${fontSize} complete focus ring stays inside the card: ${JSON.stringify(focus)}`);
          assert(focus.link.top - focus.extent >= focus.card.top && focus.link.bottom + focus.extent <= focus.card.bottom,
            `${route} ${theme} ${fontSize} complete focus ring stays inside the card vertically: ${JSON.stringify(focus)}`);
        }
      }
    }
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(base + '/design/onboarding');
  await page.getByRole('heading', { name: 'Tell us a little about yourself.' }).waitFor();
  assert.match(await page.locator('meta[name="robots"]').getAttribute('content'), /noindex.*nofollow/);
  assert.equal(await page.locator('input[required], select[required]').count(), 6, 'Preview shows the six required onboarding fields');
  assert.equal(await page.locator('input[name], select[name], textarea[name]').count(), 0, 'Preview fields cannot be submitted through native form names');
  assert.deepEqual(await page.locator('#onboarding-year option').allTextContents(), ['Select your current year', 'Year 1', 'Year 2', 'Year 3', 'Year 4', 'Year 5', 'Year 6', 'Year 7', 'Year 8'], 'Current study year is restricted to the approved Year 1–8 choices');
  assert(await page.getByText(/lateral-entry numbers use LMDL/).isVisible(), 'Both MEC registration prefixes are explained');
  assert(await page.getByLabel('College / institution').evaluate(element => element.readOnly), 'The MEC pilot institution cannot be changed in the preview');
  assert.equal(await page.getByLabel('College / institution').inputValue(), 'Model Engineering College', 'The pilot uses one canonical institution');
  assert(await page.getByText(/students self-declare MEC eligibility and claim one unique registration number/i).isVisible(), 'The preview describes the self-declared admission policy');
  assert(await page.getByText(/does not check claims against college records/).isVisible(), 'The preview states that student claims are not checked against college records');
  assert(await page.getByText(/intended for the account owner.*shared database privacy permissions still need validation/i).isVisible(), 'The preview distinguishes intended profile privacy from unverified database permissions');
  await setTheme(page, 'dark');
  const storageBeforePreview = await storageSnapshot(page);
  await page.getByRole('button', { name: 'Check preview fields' }).click();
  await page.locator('.onboarding-error-summary').waitFor();
  assert.equal(await page.locator('.onboarding-error-summary li').count(), 6, 'Invalid submit summarizes five editable profile fields and the MEC declaration');
  await page.waitForFunction(() => document.querySelector('.onboarding-error-summary') === document.activeElement);
  assert(await page.locator('.onboarding-error-summary').evaluate(element => element === document.activeElement), 'Validation moves focus to the error summary');
  await page.getByRole('link', { name: 'MEC registration number' }).click();
  assert(await page.getByRole('textbox', { name: 'MEC registration number', exact: true }).evaluate(element => element === document.activeElement), 'Error-summary field links move focus to the named input');
  await page.getByRole('link', { name: 'MEC student declaration' }).click();
  assert(await page.getByLabel(/I confirm that I am currently a Model Engineering College student/).evaluate(element => element === document.activeElement), 'Error-summary field links move focus to the MEC self-declaration');
  await page.getByLabel(/I confirm that I am currently a Model Engineering College student/).check();
  await page.getByLabel('Full name').fill('Ada Example');
  await page.getByLabel('Phone number').fill('0000000000');
  await page.getByRole('textbox', { name: 'MEC registration number', exact: true }).fill('SAMPLE-001');
  await page.getByLabel('Department').fill('Sample Engineering');
  await page.getByLabel('Current year of study').selectOption('Year 2');
  await page.getByRole('button', { name: 'Check preview fields' }).click();
  assert.equal(await page.locator('.onboarding-error-summary li').count(), 2, 'Malformed phone and registration values receive separate errors');
  assert.equal(await page.getByLabel('Phone number').getAttribute('aria-invalid'), 'true');
  assert.equal(await page.getByRole('textbox', { name: 'MEC registration number', exact: true }).getAttribute('aria-invalid'), 'true');
  assert.equal(await page.locator('.onboarding-preview-result').count(), 0, 'Invalid formats cannot report a completed preview check');
  await page.getByLabel('Phone number').fill('+919876543210');
  for (const number of ['MDL24CS219', 'lmdl24cs219', 'LMDL1A']) {
    await page.getByRole('textbox', { name: 'MEC registration number', exact: true }).fill(number);
    await page.getByRole('button', { name: 'Check preview fields' }).click();
    await page.locator('.onboarding-preview-result').getByText(/Preview check complete. Nothing was sent or saved./).waitFor();
    assert(await page.locator('.onboarding-preview-result').getByText(/self-declaration was not checked against college records/).isVisible(), 'Format feedback cannot claim independent student verification');
  }
  assert.equal(await storageSnapshot(page), storageBeforePreview, 'Onboarding preview must not persist entered values');
  for (const [width, theme] of [[320, 'light'], [375, 'dark'], [768, 'light'], [1440, 'dark']]) {
    await page.goto(base + '/design/onboarding');
    await page.setViewportSize({ width, height: 900 });
    await setTheme(page, theme);
    await page.getByRole('heading', { name: 'Your details' }).waitFor();
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `Onboarding preview fits ${width}px in ${theme} mode`);
    await page.screenshot({ path: acceptanceArtifact(`onboarding-preview-${width}-${theme}.png`), fullPage: true, animations: 'disabled' });
  }
  const noJsContext = await browser.newContext({ javaScriptEnabled: false });
  const noJsPage = await noJsContext.newPage();
  const noJsRequests = [];
  noJsPage.on('request', request => noJsRequests.push(request.url()));
  await noJsPage.goto(base + '/design/onboarding');
  await noJsPage.getByLabel('Full name').fill('NoJs Example');
  await noJsPage.getByLabel('Phone number').fill('+15550108822');
  await noJsPage.getByRole('textbox', { name: 'MEC registration number', exact: true }).fill('MDL24CS219');
  await noJsPage.getByLabel('Department').fill('NoJs Engineering');
  await noJsPage.getByLabel('Current year of study').selectOption('Year 3');
  assert.equal(await noJsPage.getByLabel('College / institution').inputValue(), 'Model Engineering College');
  const noJsUrl = noJsPage.url();
  const noJsRequestCount = noJsRequests.length;
  await noJsPage.getByRole('button', { name: 'Check preview fields' }).click();
  assert.equal(noJsPage.url(), noJsUrl, 'No-JavaScript preview controls must not submit or navigate');
  assert.equal(noJsRequests.length, noJsRequestCount, 'No-JavaScript preview controls must not send any request');
  assert(noJsRequests.every(url => !/NoJs|MDL24CS219|5550108822/.test(url)), 'No-JavaScript preview must not send entered details in a request URL');
  await noJsContext.close();
  const studentScreens = {
    home: 'A home base for your next idea.',
    lab: 'Find your way around the lab.',
    profile: 'Your details, in your control.',
    'make-borrow': 'Make something. Borrow what helps.',
    projects: 'Projects take shape together.',
    events: 'Make room for what is next.',
    requests: 'Turn an idea into a work request.',
    notifications: 'Keep the next step in view.',
    visits: 'Plan a lab visit with clarity.',
    borrowing: 'Keep shared tools moving.',
    settings: 'Make this space work for you.',
  };
  const labDestinations = { 'Make & borrow': 'make-borrow', Events: 'events', Projects: 'projects' };
  const profileDestinations = { 'Your details': 'profile', Settings: 'settings' };
  async function assertStudentNavigation(screen) {
    const mobile = (page.viewportSize()?.width ?? 1440) <= 850;
    const primary = page.getByRole('navigation', { name: mobile ? 'Mobile workspace navigation' : 'Primary workspace navigation', exact: true });
    assert(await primary.isVisible(), `${screen} keeps primary navigation visible`);
    assert.deepEqual(await primary.getByRole('link').allTextContents(), ['Home', 'Lab', 'Profile'], 'The workspace has exactly three primary destinations');
    const group = ['lab', 'make-borrow', 'requests', 'borrowing', 'visits', 'events', 'projects'].includes(screen) ? 'lab' : Object.values(profileDestinations).includes(screen) ? 'profile' : 'home';
    assert.equal(await primary.locator('a[aria-current]').count(), 1, `${screen} identifies one primary group`);
    for (const id of ['home', 'lab', 'profile']) {
      const link = primary.getByRole('link', { name: id[0].toUpperCase() + id.slice(1), exact: true });
      assert.equal(await link.getAttribute('href'), `/design/student?screen=${id}`);
      assert.equal(await link.getAttribute('aria-current'), group === id ? screen === id ? 'page' : 'location' : null, `${screen} distinguishes the current page from its parent group`);
    }
    const contextual = group === 'lab' ? labDestinations : null;
    const contextualScreen = screen === 'requests' || screen === 'borrowing' ? 'make-borrow' : screen;
    assert.equal(await page.locator('.member-context-bar nav').count(), 0, `${screen} keeps the Profile pages free of a redundant context strip`);
    if (screen === 'profile') assert(await page.getByRole('link', { name: 'Workspace settings' }).isVisible(), 'Profile keeps Settings directly reachable');
    assert.equal(await page.locator('.member-lab-quick-access nav').count(), group === 'lab' ? 1 : 0, `${screen} keeps Lab links inside the Quick access card`);
    if (contextual) {
      const contextNav = page.getByRole('navigation', { name: `${group === 'lab' ? 'Lab' : 'Profile'} pages`, exact: true });
      assert.deepEqual(await contextNav.getByRole('link').allTextContents(), Object.keys(contextual), `${screen} exposes the complete contextual hierarchy`);
      assert.equal(await contextNav.locator('a[aria-current="page"]').count(), screen === 'lab' || screen === 'visits' ? 0 : 1, `${screen} marks its exact contextual destination when it has a direct quick link`);
      for (const [label, id] of Object.entries(contextual)) {
        const link = contextNav.getByRole('link', { name: label, exact: true });
        assert(await link.isVisible(), `${label} remains directly reachable without a menu`);
        assert.equal(await link.getAttribute('href'), `/design/student?screen=${id}`);
        assert.equal(await link.getAttribute('aria-current'), contextualScreen === id ? 'page' : null);
      }
    }
    assert.equal(await page.locator('.member-notifications').getAttribute('aria-current'), screen === 'notifications' ? 'page' : null, 'Notifications has its own exact selected state');
    assert.equal(await page.locator('.member-sidebar, .student-preview-sidebar, .student-preview-sidebar-toggle, .student-preview-mobile-nav, .member-mobile-more, .member-mobile-more-links').count(), 0, 'No sidebar or More menu remains');
    assert.equal(await page.locator('.member-bottom-nav').isVisible(), mobile, 'Mobile workspaces use the bottom navigation and hide it on desktop');
    assert.equal(await page.locator('.member-primary-nav').isVisible(), !mobile, 'Desktop top-level navigation is hidden on mobile');
  }
  const studentDataRequests = [];
  page.on('request', request => {
    if (/supabase\.co|\/rest\/v1(?:\/|\?|$)|\/api\//i.test(request.url())) studentDataRequests.push(request.url());
  });
  const skeletonContext = await browser.newContext({ viewport: { width: 320, height: 800 } });
  await skeletonContext.addInitScript(() => sessionStorage.setItem('idealab-mec:loader-seen:v3', '1'));
  const skeletonPage = await skeletonContext.newPage();
  const skeletonDataRequests = [];
  skeletonPage.on('request', request => {
    if (/supabase\.co|\/rest\/v1(?:\/|\?|$)|\/api\//i.test(request.url())) skeletonDataRequests.push(request.url());
  });
  await skeletonPage.goto(base + '/design/student?loading=true');
  await skeletonPage.getByRole('heading', { name: 'While your space opens.', exact: true }).waitFor();
  await skeletonPage.waitForFunction(() => !document.documentElement.dataset.boot, null, { timeout: 5000 });
  assert.equal(await skeletonPage.locator('meta[name="robots"]').getAttribute('content'), 'noindex, nofollow', 'Member loading preview stays out of search results');
  const memberSkeletons = skeletonPage.locator('.member-loading[role="status"][aria-busy="true"]');
  assert.equal(await memberSkeletons.count(), 9, 'Preview renders the route fallback and each Home/Lab data-panel skeleton');
  assert.deepEqual(await memberSkeletons.allTextContents(), [
    'Loading your workspace.',
    'Loading the lab opening status.', 'Loading your lab visits.', 'Loading the event programme.', 'Loading your projects.',
    'Loading the lab opening status.', 'Loading your lab visits.', 'Loading the event programme.', 'Loading your projects.',
  ], 'Every skeleton announces only its truthful loading state');
  assert.equal(await skeletonPage.locator('.member-loading__visual[aria-hidden="true"]').count(), 9, 'Decorative skeleton blocks are hidden from assistive technology');
  assert.equal(await skeletonPage.locator('.member-loading__line').first().evaluate(element => getComputedStyle(element).animationName), 'member-loading-shimmer', 'Skeleton shimmer is enabled when motion is allowed');
  const projectSkeletonGrids = skeletonPage.locator('.member-loading--projects .member-loading__project-grid');
  assert.equal(await projectSkeletonGrids.count(), 2, 'Home and Lab project panel skeletons use the loaded project-card layout');
  for (const grid of await projectSkeletonGrids.all()) {
    assert.equal(await grid.locator('.member-loading__project-card').count(), 3, 'Project panel reserves space for the three recent project cards');
  }
  for (const theme of ['light', 'dark']) {
    await setTheme(skeletonPage, theme);
    for (const width of [320, 390, 700, 701, 768, 1440]) {
      await skeletonPage.setViewportSize({ width, height: width < 500 ? 800 : 950 });
      assert(await skeletonPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${theme} member skeleton preview fits ${width}px`);
      assert(await memberSkeletons.first().isVisible(), `${theme} route skeleton remains visible at ${width}px`);
      const expectedProjectColumns = width <= 700 ? 1 : 2;
      for (const grid of await projectSkeletonGrids.all()) {
        const columnCount = await grid.evaluate(element => getComputedStyle(element).gridTemplateColumns.split(' ').length);
        assert.equal(columnCount, expectedProjectColumns, `${theme} project skeleton uses ${expectedProjectColumns} card column(s) at ${width}px`);
      }
    }
    await skeletonPage.setViewportSize({ width: theme === 'light' ? 390 : 1440, height: 900 });
    await skeletonPage.screenshot({ path: acceptanceArtifact(`member-skeletons-${theme}-${theme === 'light' ? 'mobile' : 'desktop'}.png`), fullPage: true, animations: 'disabled' });
  }
  await skeletonPage.emulateMedia({ reducedMotion: 'reduce' });
  assert(await skeletonPage.locator('.member-loading__line').evaluateAll(elements => elements.every(element => getComputedStyle(element).animationName === 'none')), 'Skeleton shimmer is disabled for reduced-motion users');
  assert.deepEqual(skeletonDataRequests, [], 'Loading-state preview makes no live API or Supabase requests');
  await skeletonContext.close();
  await page.setViewportSize({ width: 1440, height: 600 });
  await page.goto(base + '/design/student?screen=home');
  await page.getByRole('heading', { name: studentScreens.home, exact: true }).waitFor();
  assert.equal(await page.locator('meta[name="robots"]').getAttribute('content'), 'noindex, nofollow', 'Student workspace layout stays out of search results');
  assert(await page.getByRole('status').getByText('DESIGN PREVIEW · NO LIVE DATA').isVisible(), 'Student preview states that records are not connected');
  await page.waitForFunction(() => document.querySelector('.student-preview-welcome')?.getAnimations().some(animation => animation.playState === 'running'));
  await assertStudentNavigation('home');
  assert(await page.evaluate(() => document.querySelector('.member-main-column').getBoundingClientRect().top >= document.querySelector('.member-topbar').getBoundingClientRect().bottom - 1), 'Desktop workspace content follows the top navigation');
  await page.setViewportSize({ width: 761, height: 900 });
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Top navigation keeps the tablet workspace within the viewport');
  await assertStudentNavigation('home');
  await page.setViewportSize({ width: 1440, height: 900 });
  assert(await page.locator('.member-notifications').isVisible(), 'Notification shortcut remains visible in the top-right controls');
  assert(await page.locator('.member-topbar-actions').evaluate(element => element.querySelector('.theme-toggle').compareDocumentPosition(element.querySelector('.member-notifications')) & Node.DOCUMENT_POSITION_FOLLOWING), 'Notifications remains the rightmost top-bar action');
  await page.evaluate(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); document.body.tabIndex = -1; document.body.focus(); });
  await page.keyboard.press('Tab');
  assert(await page.locator('.skip-link').evaluate(element => element === document.activeElement && element.getBoundingClientRect().top >= 0), 'Student preview starts keyboard navigation at the visible site skip link');
  await page.keyboard.press('Enter');
  assert(await page.locator('#main-content').evaluate(element => element === document.activeElement), 'Skip link moves focus to the workspace main landmark');
  const finalStudentCard = page.locator('.student-preview-module').last();
  await finalStudentCard.scrollIntoViewIfNeeded();
  await page.waitForFunction(() => [...document.querySelectorAll('.student-preview-module')].at(-1)?.getAnimations().length > 0);
  await finalStudentCard.evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished.catch(() => {}))));
  assert(await finalStudentCard.isVisible(), 'Scroll-revealed module cards remain accessible after animation');
  await setTheme(page, 'light');
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(50);
  await page.screenshot({ path: acceptanceArtifact('student-workspace-home-desktop.png'), fullPage: true, animations: 'disabled' });
  await page.locator('.member-notifications').click();
  await page.getByRole('heading', { name: studentScreens.notifications, exact: true }).waitFor();
  assert.match(page.url(), /screen=notifications$/, 'Top-right notifications shortcut opens the notification destination');
  await assertStudentNavigation('notifications');
  await page.getByRole('navigation', { name: 'Primary workspace navigation', exact: true }).getByRole('link', { name: 'Lab', exact: true }).click();
  await page.getByRole('heading', { name: studentScreens.lab, exact: true }).waitFor();
  await page.getByRole('navigation', { name: 'Lab pages', exact: true }).getByRole('link', { name: 'Projects', exact: true }).click();
  await page.getByRole('heading', { name: studentScreens.projects, exact: true }).waitFor();
  assert.match(page.url(), /screen=projects$/, 'Lab contextual links navigate to their own review screen');
  for (const [screen, title] of Object.entries(studentScreens)) {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${base}/design/student?screen=${screen}`);
    await page.getByRole('heading', { name: title, exact: true }).waitFor();
    await assertStudentNavigation(screen);
    assert.equal(await page.locator('form').count(), 0, `${screen} preview exposes no real submission form`);
    assert.equal(await page.locator('.theme-toggle').count(), 1, `${screen} keeps one functional theme control`);
    assert.equal(await page.locator('.member-notifications').count(), 1, `${screen} keeps the top-right notification destination available`);
    assert(await page.getByRole('status').getByText('DESIGN PREVIEW · NO LIVE DATA').isVisible(), `${screen} explains that it contains no live data`);
    if (screen === 'projects') assert(await page.getByText('Project names, teams and membership requests are not loaded in this preview.').isVisible());
    if (screen === 'events') assert(await page.getByText(/No event records or registration status are available/).isVisible());
    if (screen === 'requests') assert(await page.getByText(/cannot create, submit, reserve or track a real request/).isVisible());
    if (screen === 'notifications') assert(await page.getByText(/No message, request update or event reminder/).isVisible());
    if (screen === 'settings') {
      assert(await page.getByRole('heading', { name: 'Choose a comfortable view' }).isVisible(), 'Settings preview explains the working theme preference');
      assert(await page.getByRole('heading', { name: 'Account privacy under review' }).isVisible(), 'Settings preview identifies the profile privacy review');
      assert(await page.getByRole('link', { name: /Open profile/ }).isVisible(), 'Settings offers a direct profile path');
    }
    if (screen === 'visits') assert(await page.getByText(/No sample history is shown/).isVisible(), 'Visit wireframe avoids fabricated history');
    if (screen === 'projects') assert(await page.getByRole('heading', { name: 'One project, with its next step' }).isVisible(), 'Project detail and creator review are mapped');
    if (screen === 'events') assert(await page.getByRole('heading', { name: 'Know the terms before registering' }).isVisible(), 'Event detail and registration states are mapped');
    if (screen === 'requests') assert(await page.getByRole('heading', { name: 'From preferred time to an agreed time' }).isVisible(), 'Request timing acceptance and history are mapped');
    if (screen === 'visits') assert(await page.getByRole('heading', { name: 'A visit has a clear start and finish' }).isVisible(), 'Visit check-in, check-out and history are mapped');
    if (screen === 'borrowing') {
      assert(await page.getByRole('heading', { name: 'Browse the approved catalog' }).isVisible(), 'Borrowing catalog is mapped');
      assert(await page.getByRole('heading', { name: 'Track each handoff' }).isVisible(), 'Borrowing issue and return verification are mapped');
    }
    if (screen === 'profile') assert(await page.getByRole('heading', { name: 'Profile editing layout' }).isVisible(), 'Profile edit fields are mapped');
    for (const width of [320, 375, 760, 761, 850, 980, 1024, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await setTheme(page, [375, 761, 1440].includes(width) ? 'dark' : 'light');
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${screen} fits ${width}px without horizontal scrolling`);
      await assertStudentNavigation(screen);
      assert(await page.locator('.member-notifications').isVisible(), `${screen} retains top-right notifications at ${width}px`);
      assert(await page.locator('.member-bottom-nav a:visible, .member-primary-nav a:visible, .member-context-bar a:visible, .member-lab-quick-access a:visible').evaluateAll(links => links.every(link => { const rect = link.getBoundingClientRect(); return rect.width >= 44 && rect.height >= 44 && rect.left >= 0 && rect.right <= innerWidth + 1; })), `${screen} navigation retains visible 44px touch targets at ${width}px`);
      if (width > 760 && width <= 980) {
        const detailGrid = page.locator('.student-preview-detail-grid').first();
        if (await detailGrid.count()) assert.equal(await detailGrid.evaluate(element => getComputedStyle(element).gridTemplateColumns.split(' ').length), 1, `Detail cards use a readable single column at ${width}px`);
        if (screen === 'visits') {
          const tracks = await page.locator('.student-preview-visit-states').evaluate(element => [...element.children].map(child => child.getBoundingClientRect().width));
          assert(Math.min(...tracks) >= 170, `Visit state cards retain readable width at ${width}px`);
        }
      }
    }
    if (await page.locator('.student-preview-feature').count()) {
      for (const theme of ['light', 'dark']) {
        await setTheme(page, theme);
        const colorState = await page.locator('.student-preview-feature').evaluate(element => ({ theme: document.documentElement.dataset.theme, color: getComputedStyle(element).color, background: getComputedStyle(element).backgroundColor, heading: getComputedStyle(element.querySelector('h2')).color, label: getComputedStyle(element.querySelector('.student-preview-kicker')).color, body: getComputedStyle(element.querySelector('div>p:not(.student-preview-kicker)')).color }));
        assert(await contrastAgainst(page, '.student-preview-feature h2', '.student-preview-feature') >= 4.5, `${screen} feature heading contrast passes in ${theme} mode: ${JSON.stringify(colorState)}`);
        assert(await contrastAgainst(page, '.student-preview-feature>div>p:not(.student-preview-kicker)', '.student-preview-feature') >= 4.5, `${screen} feature body contrast passes in ${theme} mode: ${JSON.stringify(colorState)}`);
        assert(await contrastAgainst(page, '.student-preview-feature .student-preview-kicker', '.student-preview-feature') >= 4.5, `${screen} feature label contrast passes in ${theme} mode: ${JSON.stringify(colorState)}`);
        if (theme === 'dark') assert.equal(await page.locator('.student-preview-feature').evaluate(element => getComputedStyle(element).backgroundColor), 'rgb(11, 11, 11)', `${screen} dark feature surface stays near-black`);
      }
      await setTheme(page, 'dark');
      if (await page.locator('.student-preview-outline-link').count()) {
        const actionContrast = await elementContrast(page, '.student-preview-outline-link');
        const actionColors = await page.locator('.student-preview-outline-link').evaluate(element => ({ theme: document.documentElement.dataset.theme, color: getComputedStyle(element).color, background: getComputedStyle(element).backgroundColor }));
        assert(actionContrast >= 4.5, `${screen} dark feature action remains readable: ${actionContrast}:1 ${JSON.stringify(actionColors)}`);
      }
      const previewTextLinks = await contrastEachAgainst(page, '.student-preview-text-link', '.student-preview-content-card');
      assert(previewTextLinks.every(ratio => ratio !== null && ratio >= 4.5), `${screen} dark inline actions remain readable: ${JSON.stringify(previewTextLinks)}`);
    }
    if (screen === 'home') {
      await setTheme(page, 'dark');
      assert.equal(await page.locator('.student-preview-note-self-declared').evaluate(element => getComputedStyle(element).backgroundColor), 'rgb(11, 11, 11)', 'MEC pilot note uses a neutral near-black dark surface');
      assert.equal(await page.locator('.student-preview-note-request').evaluate(element => getComputedStyle(element).backgroundColor), 'rgb(11, 11, 11)', 'Request timing note uses a neutral near-black dark surface');
      assert(await contrastAgainst(page, '.student-preview-note-self-declared .student-preview-kicker', '.student-preview-note-self-declared') >= 4.5, 'MEC pilot note label remains readable in dark mode');
      assert(await contrastAgainst(page, '.student-preview-note-self-declared p:last-child', '.student-preview-note-self-declared') >= 4.5, 'MEC pilot note body remains readable in dark mode');
      assert(await contrastAgainst(page, '.student-preview-note-request p:last-child', '.student-preview-note-request') >= 4.5, 'Request timing note remains readable in dark mode');
      await page.emulateMedia({ colorScheme: 'dark' });
      await page.evaluate(() => localStorage.removeItem('idealab-mec:theme'));
      await page.reload();
      await page.getByRole('heading', { name: studentScreens.home, exact: true }).waitFor();
      assert.equal(await page.locator('html').getAttribute('data-theme'), 'system', 'First visit keeps system theme preference until the user selects a theme');
      await page.waitForFunction(() => document.querySelector('.theme-toggle')?.getAttribute('aria-pressed') === 'true', null, { timeout: 5000 });
      assert.equal(await page.locator('.theme-toggle').getAttribute('aria-pressed'), 'true', 'System-dark preference is reflected in the toggle');
      assert.equal(await page.locator('.student-preview-note-self-declared').evaluate(element => getComputedStyle(element).backgroundColor), 'rgb(11, 11, 11)', 'System-dark pilot note uses near-black without an explicit saved theme');
      assert.equal(await page.locator('.student-preview-note-request').evaluate(element => getComputedStyle(element).backgroundColor), 'rgb(11, 11, 11)', 'System-dark timing note uses near-black without an explicit saved theme');
      assert(await contrastAgainst(page, '.student-preview-note-self-declared p:last-child', '.student-preview-note-self-declared') >= 4.5, 'System-dark pilot note body remains readable');
      await page.emulateMedia({ colorScheme: 'light' });
      await page.reload();
      await page.getByRole('heading', { name: studentScreens.home, exact: true }).waitFor();
      assert.equal(await page.locator('html').getAttribute('data-theme'), 'system', 'First visit remains on system theme when OS preference changes');
      await page.waitForFunction(() => document.querySelector('.theme-toggle')?.getAttribute('aria-pressed') === 'false', null, { timeout: 5000 });
      assert.equal(await page.locator('.theme-toggle').getAttribute('aria-pressed'), 'false', 'System-light preference is reflected in the toggle');
    }
    if (screen === 'profile') {
      await setTheme(page, 'dark');
      assert.equal(await page.locator('.student-preview-profile-card').evaluate(element => getComputedStyle(element).backgroundColor), 'rgb(11, 11, 11)', 'Profile summary uses a neutral near-black dark surface');
      assert(await contrastAgainst(page, '.student-preview-profile-card>div:nth-child(2)>p:last-child', '.student-preview-profile-card') >= 4.5, 'Private-profile description remains readable in dark mode');
      assert(await contrastAgainst(page, '.student-preview-field-plan .student-preview-privacy-copy', '.student-preview-field-plan .student-preview-privacy-copy') >= 4.5, 'Profile admission reminder remains readable in dark mode');
      assert(await contrastAgainst(page, '.student-preview-profile-edit .student-preview-privacy-copy', '.student-preview-profile-edit .student-preview-privacy-copy') >= 4.5, 'Profile edit reminder remains readable in dark mode');
      await page.emulateMedia({ colorScheme: 'dark' });
      await page.evaluate(() => localStorage.removeItem('idealab-mec:theme'));
      await page.reload();
      await page.getByRole('heading', { name: studentScreens.profile, exact: true }).waitFor();
      assert.equal(await page.locator('html').getAttribute('data-theme'), 'system', 'Profile remains on the OS theme before an explicit choice');
      assert.equal(await page.locator('.student-preview-profile-card').evaluate(element => getComputedStyle(element).backgroundColor), 'rgb(11, 11, 11)', 'System-dark profile summary uses a near-black surface');
      assert(await contrastAgainst(page, '.student-preview-profile-card>div:nth-child(2)>p:last-child', '.student-preview-profile-card') >= 4.5, 'System-dark private-profile description remains readable');
      assert(await contrastAgainst(page, '.student-preview-field-plan .student-preview-privacy-copy', '.student-preview-field-plan .student-preview-privacy-copy') >= 4.5, 'System-dark admission reminder remains readable');
    }
    await page.setViewportSize({ width: 375, height: 667 });
    await page.locator('.member-main-column').evaluate(element => { element.scrollTop = element.scrollHeight; });
    await page.waitForFunction(() => {
      const column = document.querySelector('.member-main-column');
      return column && column.scrollTop >= column.scrollHeight - column.clientHeight - 1;
    });
    const studentFooter = await page.locator('.student-preview-footer').boundingBox();
    const memberColumn = await page.locator('.member-main-column').boundingBox();
    const mobileNavigation = await page.locator('.member-bottom-nav').boundingBox();
    assert(studentFooter && memberColumn && mobileNavigation && studentFooter.y >= memberColumn.y - 1
      && studentFooter.y + studentFooter.height <= memberColumn.y + memberColumn.height + 1
      && studentFooter.y + studentFooter.height <= mobileNavigation.y + 1,
    `${screen} footer remains visible above the bottom navigation after the content column scrolls to its end`);
  }
  await page.setViewportSize({ width: 375, height: 844 });
  await page.goto(base + '/design/student?screen=home');
  await page.getByRole('heading', { name: studentScreens.home, exact: true }).waitFor();
  await setTheme(page, 'light');
  await assertStudentNavigation('home');
  const homeNav = page.locator('.member-bottom-nav > a[aria-current="page"]');
  assert.equal(await homeNav.innerText(), 'Home', 'Mobile navigation marks its current anchor');
  assert(await homeNav.evaluate(element => element.getBoundingClientRect().height >= 44), 'Mobile navigation links meet minimum touch height');
  for (const selector of ['.theme-toggle', '.member-notifications']) {
    const bounds = await page.locator(selector).boundingBox();
    const minimum = selector === '.theme-toggle' ? 48 : 44;
    assert(bounds && bounds.width >= minimum && bounds.height >= minimum, `${selector} meets its ${minimum}px mobile touch-target goal`);
  }
  await page.screenshot({ path: acceptanceArtifact('student-workspace-home-mobile.png'), fullPage: false, animations: 'disabled' });
  const mobileLabLink = page.getByRole('navigation', { name: 'Mobile workspace navigation', exact: true }).getByRole('link', { name: 'Lab', exact: true });
  await mobileLabLink.focus();
  assert(await mobileLabLink.evaluate(element => element === document.activeElement), 'Keyboard users can focus the top-level Lab link');
  await page.keyboard.press('Enter');
  await page.getByRole('heading', { name: studentScreens.lab, exact: true }).waitFor();
  await assertStudentNavigation('lab');
  const makeBorrowLink = page.getByRole('navigation', { name: 'Lab pages', exact: true }).getByRole('link', { name: 'Make & borrow', exact: true });
  await makeBorrowLink.focus();
  assert(await makeBorrowLink.evaluate(element => element === document.activeElement), 'Keyboard users can focus contextual destinations directly');
  await page.keyboard.press('Enter');
  await page.getByRole('heading', { name: studentScreens['make-borrow'], exact: true }).waitFor();
  await assertStudentNavigation('make-borrow');
  await page.screenshot({ path: acceptanceArtifact('student-workspace-lab-make-borrow-mobile.png'), fullPage: false, animations: 'disabled' });
  await page.getByRole('link', { name: 'Borrowing flow preview', exact: true }).click();
  await page.getByRole('heading', { name: studentScreens.borrowing, exact: true }).waitFor();
  await assertStudentNavigation('borrowing');
  await page.screenshot({ path: acceptanceArtifact('student-workspace-lab-borrowing-mobile.png'), fullPage: false, animations: 'disabled' });
  await page.goBack();
  await page.getByRole('heading', { name: studentScreens['make-borrow'], exact: true }).waitFor();
  await assertStudentNavigation('make-borrow');
  await page.goBack();
  await page.getByRole('heading', { name: studentScreens.lab, exact: true }).waitFor();
  await assertStudentNavigation('lab');
  await page.goBack();
  await page.getByRole('heading', { name: studentScreens.home, exact: true }).waitFor();
  await assertStudentNavigation('home');
  assert.equal(await page.locator('.member-context-bar').count(), 0, 'Browser Back restores Home without stale Lab contextual links');
  await page.goto(base + '/design/student?screen=profile');
  await page.getByRole('heading', { name: studentScreens.profile, exact: true }).waitFor();
  assert(await page.getByRole('link', { name: 'Workspace settings' }).isVisible(), 'Mobile users can reach settings from their Profile destination');
  assert.equal(await page.locator('.student-preview-field-plan li').count(), 6, 'Profile preview documents the six required fields');
  assert.equal(await page.locator('.student-preview-edit-field').count(), 6, 'Profile page includes a six-field edit layout');
  assert(await page.getByText(/No ownership or duplicate check is represented here/).isVisible(), 'Profile preview does not imply independently verified MEC ownership');
  await page.getByRole('link', { name: 'Workspace settings' }).click();
  await page.getByRole('heading', { name: studentScreens.settings, exact: true }).waitFor();
  await assertStudentNavigation('settings');
  await page.getByRole('navigation', { name: 'Mobile workspace navigation', exact: true }).getByRole('link', { name: 'Profile', exact: true }).focus();
  await page.keyboard.press('Enter');
  await page.getByRole('heading', { name: studentScreens.profile, exact: true }).waitFor();
  await assertStudentNavigation('profile');
  await page.goBack();
  await page.getByRole('heading', { name: studentScreens.settings, exact: true }).waitFor();
  await assertStudentNavigation('settings');
  await page.goto(base + '/design/student?screen=profile');
  await page.getByRole('heading', { name: studentScreens.profile, exact: true }).waitFor();
  await setTheme(page, 'dark');
  assert.equal(await page.evaluate(() => getComputedStyle(document.body).backgroundColor), 'rgb(0, 0, 0)', 'Student preview keeps the jet-black dark canvas');
  await page.screenshot({ path: acceptanceArtifact('student-workspace-profile-dark-mobile.png'), fullPage: true, animations: 'disabled' });
  await page.goto(base + '/design/student?screen=home');
  await page.getByRole('heading', { name: studentScreens.home, exact: true }).waitFor();
  await page.locator('.student-preview-module').last().scrollIntoViewIfNeeded();
  await page.waitForFunction(() => [...document.querySelectorAll('.student-preview-module')].at(-1)?.getAnimations().some(animation => animation.playState === 'running'));
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.waitForTimeout(100);
  assert(await page.evaluate(() => document.getAnimations().every(animation => animation.playState !== 'running')), 'Student scroll reveals respect reduced-motion preference');
  assert.deepEqual(studentDataRequests, [], 'Student layout preview makes no API or Supabase data requests');
  assert(!/student|profile|registration/i.test(await storageSnapshot(page)), 'Student preview does not store profile or registration values');
  await page.setViewportSize({ width: 375, height: 900 });
  await page.goto(base + '/projects');
  await page.getByRole('heading', { name: 'Ideas grow together.' }).waitFor();
  assert(await page.locator('main').getByRole('link', { name: /Sign in/ }).isVisible());
  for (const theme of ['Light', 'Dark']) {
    await page.goto(base + '/lab');
    await setTheme(page, theme.toLowerCase());
    for (const width of [320, 768, 1440]) {
      await page.setViewportSize({ width, height: 950 });
      await loadPageImages(page);
      assert.equal(await page.locator('.facility-card').count(), 11, 'Published facility directory contains eleven entries');
      assert(await page.getByRole('heading', { name: 'Epilog laser engraver', exact: true }).isVisible());
      assert(await page.getByRole('heading', { name: 'SolidWorks software', exact: true }).isVisible());
      assert(await page.getByText('This directory does not show live availability or reserve equipment.', { exact: false }).isVisible());
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `${theme} facility directory fits ${width}px`);
      await page.screenshot({ path: acceptanceArtifact(`lab-${theme.toLowerCase()}-${width}.png`), fullPage: true });
    }
  }
  await page.goto(base + '/explore');
  assert(await page.getByRole('heading', { name: 'Engage. Explore. Experience. Express. Excel.' }).isVisible());
  await page.goto(base + '/events');
  assert.equal(await page.getByText('TRIAD', { exact: true }).count(), 0, 'Individual event records remain outside the public page');
  assert(await page.getByRole('heading', { name: 'A culture of hands-on learning.' }).isVisible());
  const sitemapResponse = await fetch(`${base}/sitemap.xml`);
  assert.equal(sitemapResponse.status, 200, 'Public sitemap route responds');
  const sitemapXml = await sitemapResponse.text();
  assert.deepEqual([...sitemapXml.matchAll(/<loc>(.*?)<\/loc>/g)].map(match => match[1]), [
    'https://idealab-mec-web.vercel.app/',
    'https://idealab-mec-web.vercel.app/explore',
    'https://idealab-mec-web.vercel.app/lab',
    'https://idealab-mec-web.vercel.app/projects',
    'https://idealab-mec-web.vercel.app/events',
  ], 'Sitemap contains only approved public routes');
  const robotsResponse = await fetch(`${base}/robots.txt`);
  assert.equal(robotsResponse.status, 200, 'Robots route responds');
  assert.match(await robotsResponse.text(), /Sitemap: https:\/\/idealab-mec-web\.vercel\.app\/sitemap\.xml/);
  for (const [route, titlePart] of [['/', 'IDEALAB MEC — A place to make things happen'], ['/explore', 'Curiosity belongs here.'], ['/lab', 'Meet your making space.'], ['/projects', 'Ideas grow together.'], ['/events', 'Keep learning. Keep making.']]) {
    await page.goto(base + route);
    assert((await page.title()).includes(titlePart), `${route} has route-specific title`);
    assert.equal(await page.locator('meta[name="description"]').count(), 1, `${route} has a description`);
    assert.equal(await page.locator('meta[property="og:url"]').getAttribute('content'), route === '/' ? 'https://idealab-mec-web.vercel.app' : `https://idealab-mec-web.vercel.app${route}`, `${route} has its canonical share URL`);
    assert.equal(await page.locator('footer.site-footer').count(), 1, `${route} has the shared public footer`);
  }
  const notFoundResponse = await page.goto(base + '/not-a-published-route');
  assert.equal(notFoundResponse?.status(), 404, 'Unknown route remains an actual 404');
  assert.equal(await page.locator('.site-header').count(), 1, '404 includes public navigation');
  assert.equal(await page.locator('footer.site-footer').count(), 1, '404 includes shared public footer');
  const notFoundRobots = await page.locator('meta[name="robots"]').evaluateAll(elements => elements.map(element => element.getAttribute('content') ?? ''));
  assert(notFoundRobots.length > 0 && notFoundRobots.every(content => /(^|,\s*)noindex(,|$)/.test(content)), '404 is excluded from indexing');
  await page.setViewportSize({ width: 375, height: 900 });
  await page.goto(base + '/app/requests/new');
  assert.match(page.url(), /\/sign-in\?notice=configuration$/);
  await page.goto(base + '/design/request');
  await page.getByRole('heading', { name: 'Try the request flow.' }).waitFor();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Sample service (optional)').selectOption('sample-3d');
  await page.getByLabel('Request title').fill('Sample prototype fixture');
  await page.getByLabel('What do you need?').fill('Design preview only: discuss a prototype enclosure with the lab team.');
  const keyboardReferenceField = page.getByLabel('Reference links (optional)');
  await keyboardReferenceField.pressSequentially('https://idealab.mec.ac.in/');
  await keyboardReferenceField.press('Enter');
  await keyboardReferenceField.pressSequentially('https://mec.ac.in/');
  assert.equal(await keyboardReferenceField.inputValue(), 'https://idealab.mec.ac.in/\nhttps://mec.ac.in/', 'Typing a second URL keeps the line break in the controlled textarea');
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('heading', { name: 'Review your draft.' }).waitFor();
  assert.equal(await page.getByRole('link', { name: 'https://idealab.mec.ac.in/' }).getAttribute('rel'), 'noreferrer');
  assert(await page.getByRole('link', { name: 'https://mec.ac.in/' }).isVisible(), 'The second keyboard-entered URL is present in the review');
  await page.getByRole('button', { name: 'Save draft', exact: true }).click();
  assert.match(await page.getByRole('status').innerText(), /Draft saved for this preview session.*It has not been sent to the lab/);
  const originalAccountKey = 'idealab-mec:request-draft:v1:design-preview';
  assert.equal(await page.evaluate(key => localStorage.getItem(key), originalAccountKey), null, 'Preview draft is not persisted in local storage');
  assert.equal(await page.evaluate(key => sessionStorage.getItem(key), originalAccountKey), null, 'Preview draft is not persisted in session storage');
  await page.getByRole('link', { name: 'Return to Make & borrow' }).click();
  await page.getByRole('heading', { name: 'Sample prototype fixture', exact: true }).waitFor();
  assert(await page.getByText('BROWSER DRAFT', { exact: true }).isVisible());
  assert(await page.getByText('We can’t check your submitted requests here yet.', { exact: false }).isVisible());
  const studentBillingFlow = page.getByRole('region', { name: 'What happens after you submit' });
  assert.deepEqual(await studentBillingFlow.locator('ol > li strong').allTextContents(), [
    'Review the estimate.', 'Check the final bill.', 'Submit your transaction ID.',
  ]);
  assert.equal(await studentBillingFlow.locator('input, button, img').count(), 0, 'Billing wireframe does not expose live payment controls or a QR');
  await page.screenshot({ path: acceptanceArtifact('request-workspace-mobile.png'), fullPage: true });
  await page.getByRole('button', { name: 'Delete browser draft' }).click();
  assert(await page.getByRole('button', { name: 'Keep draft' }).evaluate(element => element === document.activeElement), 'Delete confirmation focuses safe action');
  await page.getByRole('button', { name: 'Keep draft' }).click();
  assert(await page.getByRole('button', { name: 'Check again' }).evaluate(element => element === document.activeElement), 'Closing confirmation preserves keyboard position');
  await page.getByRole('link', { name: 'Continue saved draft' }).click();
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  assert.equal(await page.getByLabel('Request title').inputValue(), 'Sample prototype fixture');
  assert.equal(await page.getByLabel('Reference links (optional)').inputValue(), 'https://idealab.mec.ac.in/\nhttps://mec.ac.in/');
  await page.getByLabel('Reference links (optional)').fill('https://unsaved.example/');
  await page.getByRole('button', { name: 'Restore saved draft' }).click();
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  assert.equal(await page.getByLabel('Request title').inputValue(), 'Sample prototype fixture');
  assert.equal(await page.getByLabel('Reference links (optional)').inputValue(), 'https://idealab.mec.ac.in/\nhttps://mec.ac.in/', 'Manual restore replaces unsaved URL text with saved references');
  await page.getByRole('button', { name: 'Undo restore', exact: true }).click();
  assert.equal(await page.getByLabel('Reference links (optional)').inputValue(), 'https://unsaved.example/', 'Undo restore recovers the previous unsaved reference text and step');
  await page.getByRole('button', { name: 'Restore saved draft' }).click();
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  assert.equal(await page.getByLabel('Reference links (optional)').inputValue(), 'https://idealab.mec.ac.in/\nhttps://mec.ac.in/', 'Undo leaves the saved draft unchanged');
  await page.getByLabel('Request title').fill('A new edit after restoring');
  assert.equal(await page.getByRole('button', { name: 'Undo restore', exact: true }).count(), 0, 'new edits retire the undo snapshot');
  await page.reload();
  await page.getByRole('button', { name: 'Restore saved draft' }).click();
  assert.match(await page.getByRole('status').innerText(), /No saved draft was found/);
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Request title').fill('Preview delete fixture');
  await page.getByLabel('What do you need?').fill('A temporary preview draft for checking deletion and focus handling.');
  await page.getByRole('button', { name: 'Save for later' }).click();
  assert.match(await page.getByRole('status').innerText(), /Draft saved for this preview session/);
  await page.getByRole('link', { name: 'Return to Make & borrow' }).click();
  await page.getByRole('heading', { name: 'Preview delete fixture', exact: true }).waitFor();
  await page.getByRole('link', { name: 'Back to IDEALAB MEC' }).click();
  await page.getByRole('heading', { name: 'Big ideas. Real things. Your move.' }).waitFor();
  await page.goBack();
  await page.getByRole('heading', { name: 'Start with what you have.' }).waitFor();
  assert.equal(await page.evaluate(key => localStorage.getItem(key), originalAccountKey), null, 'Leaving and re-entering the preview clears in-memory drafts');
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'Draft preview must fit on mobile');
  await page.screenshot({ path: acceptanceArtifact('request-preview-mobile.png'), fullPage: true });
  await page.goto(base + '/design/request');
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.getByLabel('Request title').fill('Reference validation fixture');
  await page.getByLabel('What do you need?').fill('Testing the optional reference URL validation in the local preview.');
  const referenceField = page.getByLabel('Reference links (optional)');
  await referenceField.fill('javascript:alert(1)');
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  assert.equal(await referenceField.getAttribute('aria-invalid'), 'true', 'Unsafe reference protocols are rejected');
  assert.match(await page.locator('#reference-error').innerText(), /http:\/\/ or https:\/\//);
  await page.waitForFunction(() => document.activeElement?.id === 'request-references');
  assert(await referenceField.evaluate(element => element === document.activeElement), 'Reference validation focuses the invalid field');
  await referenceField.fill('https://xn--/');
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await page.getByRole('button', { name: 'Save for later', exact: true }).click();
  await page.waitForFunction(() => document.activeElement?.id === 'request-references');
  assert.equal(await referenceField.getAttribute('aria-invalid'), 'true', 'Saving from another step opens and focuses the invalid reference');
  await referenceField.fill('https://example.edu/prototype');
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  assert.equal(await page.getByRole('link', { name: 'https://example.edu/prototype' }).getAttribute('href'), 'https://example.edu/prototype');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(base);
  assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).scrollBehavior), 'auto');
  assert.equal(await page.locator('.hero-star').evaluate(element => getComputedStyle(element).animationName), 'none');
  assert.equal(await page.locator('[data-reveal]').evaluateAll(elements => elements.every(element => getComputedStyle(element).opacity === '1')), true, 'Reduced-motion content stays fully visible');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.setViewportSize({ width: 1440, height: 800 });
  await page.goto(base);
  await page.locator('.hero-copy').evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished)));
  await page.locator('.path-grid').evaluate(element => element.scrollIntoView({ block: 'center', behavior: 'instant' }));
  await page.waitForFunction(() => [...document.querySelectorAll('.path-card')].some(element => element.getAnimations().some(animation => animation.playState === 'running')));
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.waitForFunction(() => document.getAnimations().every(animation => animation.playState !== 'running'));
  assert(await page.getByRole('link', { name: 'Discover projects', exact: true }).isVisible(), 'Changing motion preference preserves card access');

  await page.setViewportSize({ width: 1440, height: 1050 });
  await page.goto(base + '/design/workspace');
  await setTheme(page, 'light');
  await page.getByRole('heading', { name: 'A workspace built around the work.' }).waitFor();
  assert.equal(await page.locator('meta[name="robots"]').getAttribute('content'), 'noindex, nofollow', 'Staff wireframe preview is excluded from search indexing');
  assert(await elementContrast(page, '.staff-preview-state') >= 4.5, 'Not-connected status meets text contrast in light mode');
  assert(await page.getByText('no account, assignments, records or actions are connected', { exact: false }).isVisible());
  assert.equal(await page.getByRole('button', { name: 'Machine / Room Head' }).getAttribute('aria-pressed'), 'true', 'Machine/room layout is initially selected');
  const previewStorage = await storageSnapshot(page);
  const layoutChoices = [
    ['Operations Head', 'Operations workspace'],
    ['Events Head', 'Events workspace'],
    ['Super Admin', 'Administration workspace'],
    ['Machine / Room Head', 'Machine & room workspace'],
  ];
  for (const [label, heading] of layoutChoices) {
    await page.getByRole('button', { name: label, exact: true }).click();
    assert.equal(await page.getByRole('button', { name: label, exact: true }).getAttribute('aria-pressed'), 'true', `${label} layout announces selection`);
    assert(await page.getByRole('heading', { name: heading, exact: true }).isVisible(), `${label} layout updates its scope description`);
    const machineFlow = page.getByRole('region', { name: 'From estimate to close' });
    assert.equal(await machineFlow.count(), label === 'Machine / Room Head' ? 1 : 0, 'Machine workflow belongs only to the Machine Head preview');
    const eventFlow = page.getByRole('region', { name: 'From draft to registration' });
    assert.equal(await eventFlow.count(), label === 'Events Head' ? 1 : 0, 'Event workflow belongs only to the Events Head preview');
    if (label === 'Events Head') {
      assert.deepEqual(await eventFlow.locator('ol > li strong').allTextContents(), [
        'Create an event draft.', 'Set registration rules.', 'Publish and manage places.',
      ]);
      assert.equal(await eventFlow.locator('button, input, select, textarea').count(), 0, 'Event wireframe exposes no write controls');
    }
    if (label === 'Machine / Room Head') {
      const steps = await machineFlow.locator('ol > li strong').allTextContents();
      assert.deepEqual(steps, ['Prepare estimate.', 'Wait for student approval.', 'Record actual usage.', 'Verify payment and close.']);
    }
  }
  assert.deepEqual(await storageSnapshot(page), previewStorage, 'Changing staff layout previews does not persist data');
  assert(await page.getByText('This preview contains no requests, people, counts or machine records.', { exact: false }).isVisible(), 'Inbox is empty without fabricated records');
  assert.equal(await page.getByRole('button', { name: /assign|approve|confirm|publish|issue|refund/i }).count(), 0, 'Design preview exposes no operational actions');
  for (const width of [320, 375, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 1000 });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `Staff preview fits ${width}px without horizontal scrolling`);
    if (width === 375) await page.screenshot({ path: acceptanceArtifact('staff-workspace-mobile.png'), fullPage: true });
  }
  await setTheme(page, 'dark');
  assert.equal(await page.evaluate(() => getComputedStyle(document.body).backgroundColor), 'rgb(0, 0, 0)', 'Staff preview keeps the jet-black dark canvas');
  assert(await elementContrast(page, '.staff-preview-state') >= 4.5, 'Not-connected status meets text contrast in dark mode');
  await page.screenshot({ path: acceptanceArtifact('staff-workspace-dark.png'), fullPage: true });
  await page.setViewportSize({ width: 375, height: 1000 });
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Dark staff preview fits mobile width');
  await page.screenshot({ path: acceptanceArtifact('staff-workspace-dark-mobile.png'), fullPage: true });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  assert.equal(await page.locator('.staff-preview-heading').evaluate(element => getComputedStyle(element).animationName), 'none', 'Staff preview entrance respects reduced motion');
  await setTheme(page, 'light');
  const accessibilityContext = await browser.newContext({ viewport: { width: 375, height: 900 } });
  await accessibilityContext.addInitScript(() => sessionStorage.setItem('idealab-mec:loader-seen:v3', '1'));
  const accessibilityPage = await accessibilityContext.newPage();
  const accessibilityRoutes = ['/', '/explore', '/lab', '/projects', '/events', '/sign-in', '/sign-up', '/design/onboarding', '/design/student', '/design/workspace'];
  for (const theme of ['light', 'dark']) {
    await accessibilityPage.goto(base);
    await setTheme(accessibilityPage, theme);
    for (const route of accessibilityRoutes) {
      if (route !== '/') await accessibilityPage.goto(base + route);
      await accessibilityPage.locator('main').waitFor();
      if (route === '/') await accessibilityPage.getByRole('button', { name: /automatic motion/i }).waitFor();
      if (route === '/') await checkHomeControls(accessibilityPage, theme);
      await auditAccessibility(accessibilityPage, `${route} (${theme}, 375px)`);
    }
  }
  await accessibilityPage.setViewportSize({ width: 1440, height: 1000 });
  for (const theme of ['light', 'dark']) {
    await accessibilityPage.goto(base);
    await setTheme(accessibilityPage, theme);
    await accessibilityPage.getByRole('button', { name: /automatic motion/i }).waitFor();
    await checkHomeControls(accessibilityPage, theme);
    await auditAccessibility(accessibilityPage, `/ (${theme}, 1440px)`);
  }
  await accessibilityContext.close();
  await writeAccessibilityIncompleteReport();
  assert.deepEqual(errors, [], 'No browser runtime errors');
  assert.deepEqual(cspErrors, [], 'CSP allows the application scripts, styles and assets needed for the public journey');
  const offPort = await availablePort();
  const offBase = `http://127.0.0.1:${offPort}`;
  let offOutput = '';
  previewOffServer = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start', '--hostname', '127.0.0.1', '--port', String(offPort)], { env: { ...env, ENABLE_DESIGN_PREVIEW: 'false' }, stdio: ['ignore', 'pipe', 'pipe'] });
  previewOffServer.stdout.on('data', chunk => { offOutput = (offOutput + chunk).slice(-5000); });
  previewOffServer.stderr.on('data', chunk => { offOutput = (offOutput + chunk).slice(-5000); });
  let offReady = false;
  for (let attempt = 0; attempt < 60; attempt++) {
    if (previewOffServer.exitCode !== null) throw new Error(`Preview-off server exited: ${offOutput}`);
    if (offOutput.includes('Ready in')) {
      try { if ((await fetch(offBase)).ok && previewOffServer.exitCode === null) { offReady = true; break; } } catch { /* Server starting. */ }
    }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  assert(offReady, 'Preview-off production instance must become ready');
  assert.equal((await fetch(offBase + '/design/request')).status, 404, 'Design preview must be unavailable when disabled');
  assert.equal((await fetch(offBase + '/design/project-create')).status, 404, 'Project design preview must be unavailable when disabled');
  assert.equal((await fetch(offBase + '/design/requests')).status, 404, 'Request workspace preview must be unavailable when disabled');
  assert.equal((await fetch(offBase + '/design/onboarding')).status, 404, 'Onboarding design preview must be unavailable when disabled');
  assert.equal((await fetch(offBase + '/design/student')).status, 404, 'Student workspace design preview must be unavailable when disabled');
  assert.equal((await fetch(offBase + '/design/workspace')).status, 404, 'Staff workspace design preview must be unavailable when disabled');
  const recoveryPort = await availablePort();
  const recoveryBase = `http://127.0.0.1:${recoveryPort}`;
  let recoveryOutput = '';
  recoveryConfigServer = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start', '--hostname', '127.0.0.1', '--port', String(recoveryPort)], { env: { ...env, NEXT_PUBLIC_SUPABASE_URL: 'https://configuration-fixture.invalid', NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_configuration_fixture', ENABLE_MEMBER_PLATFORM: 'true', ENABLE_MEMBER_PLATFORM_PRODUCTION: 'false', ENABLE_MEMBER_PLATFORM_TEST: 'true', ACCOUNT_ENVIRONMENT: 'test', AUTH_SITE_URL: recoveryBase, ENABLE_GOOGLE_SIGN_IN: 'false' }, stdio: ['ignore', 'pipe', 'pipe'] });
  recoveryConfigServer.stdout.on('data', chunk => { recoveryOutput = (recoveryOutput + chunk).slice(-5000); });
  recoveryConfigServer.stderr.on('data', chunk => { recoveryOutput = (recoveryOutput + chunk).slice(-5000); });
  let recoveryReady = false;
  for (let attempt = 0; attempt < 60; attempt++) {
    if (recoveryConfigServer.exitCode !== null) throw new Error(`Recovery configuration server exited: ${recoveryOutput}`);
    if (recoveryOutput.includes('Ready in')) {
      try { if ((await fetch(recoveryBase)).ok && recoveryConfigServer.exitCode === null) { recoveryReady = true; break; } } catch { /* Server starting. */ }
    }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  assert(recoveryReady, 'Recovery configuration fixture must start; its .invalid backend is never contacted');
  for (const route of ['forgot-password', 'reset-password']) {
    await page.setViewportSize({ width: 320, height: 568 });
    await page.goto(`${recoveryBase}/${route}`);
    assert.equal(await page.locator('meta[name="robots"]').getAttribute('content'), 'noindex, nofollow');
    assert(await page.locator('form input:disabled').count() > 0, `${route} remains disabled until the recovery session boundary is verified`);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${route} configuration fixture has no horizontal overflow at 320px`);
    if (route === 'reset-password') {
      assert.equal(await page.locator('input[name="new_password"]').count(), 1);
      assert.equal(await page.locator('input[name="confirm_password"]').count(), 1);
      assert.equal(await page.getByRole('button', { name: 'Show password' }).count(), 2, 'Both password fields have keyboard-operable visibility toggles');
    } else {
      assert(await page.getByLabel('Email address').isDisabled());
    }
  }
  for (const route of ['sign-in', 'sign-up', 'confirm-email']) {
    for (const theme of ['light', 'dark']) {
      for (const viewport of [{ width: 320, height: 568 }, { width: 390, height: 844 }, { width: 1366, height: 768 }]) {
        await page.setViewportSize(viewport);
        const rendered = await page.goto(`${recoveryBase}/${route}`);
        await setTheme(page, theme);
        assert.match(rendered.headers()['cache-control'] ?? '', /private, no-store/, 'Account entry is never publicly cached');
        assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${route} enabled layout fits ${viewport.width}px`);
        if (route !== 'confirm-email') {
          assert(await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight + 1), `${route} configured layout fits ${viewport.width}x${viewport.height}`);
          assert.equal(await page.locator('.auth-card').evaluate(card => getComputedStyle(card).flexDirection), 'column', 'Configured account forms stay stacked');
        }
        assert(await page.getByLabel('Email address', { exact: true }).isEnabled(), 'Real form enables only with configured origin and member gate');
        if (route === 'sign-up') {
          assert(await page.getByRole('button', { name: 'Create account', exact: true }).isEnabled());
          assert.equal(await page.locator('#signup-password').getAttribute('minlength'), '8');
          assert(await page.getByRole('button', { name: 'Continue with Google' }).isDisabled(), 'Email signup does not require Google');
        }
        if (viewport.width === 320) await page.screenshot({ path: acceptanceArtifact(`auth-enabled-${route}-${theme}-320.png`), fullPage: true });
      }
    }
  }
  for (const query of ['error=access_denied&next=https://evil.invalid', 'code=a&code=b', 'code=a&sb_flow_id=invalid']) {
    const rejected = await fetch(`${recoveryBase}/auth/confirm?${query}`, { redirect: 'manual' });
    assert.equal(rejected.status, 307);
    assert.equal(rejected.headers.get('referrer-policy'), 'no-referrer');
    assert.match(rejected.headers.get('cache-control') ?? '', /private, no-store/);
    assert.equal(new URL(rejected.headers.get('location')).origin, recoveryBase);
    assert.equal(new URL(rejected.headers.get('location')).pathname, '/confirm-email');
  }
  await page.goto(`${recoveryBase}/sign-up?notice=signup-invalid`);
  assert(await page.getByText('Enter a valid email address and a password of at least 8 characters.').isVisible());
  await page.getByRole('link', { name: 'Back to sign in' }).click();
  await page.waitForURL('**/sign-in');
  await page.getByRole('link', { name: 'Create a new account' }).click();
  await page.waitForURL('**/sign-up');
  await page.reload();
  assert(await page.getByRole('heading', { name: 'Create your account' }).isVisible(), 'Refresh preserves the selected signup card');
  const rejectedRecovery = await fetch(`${recoveryBase}/auth/recovery/callback?error=access_denied&next=https%3A%2F%2Fevil.invalid`, { redirect: 'manual' });
  assert.equal(rejectedRecovery.status, 404, 'Disabled recovery callback exits without contacting Supabase');
  assert.match(rejectedRecovery.headers.get('cache-control') ?? '', /private, no-store/);
  const genericRecovery = await page.goto(`${recoveryBase}/forgot-password?notice=requested`);
  assert(genericRecovery?.ok(), 'Recovery request status page renders');
  assert(await page.getByText(/recovery is paused/i).isVisible(), 'Recovery remains visibly disabled until the security boundary is complete');
  console.log('PASS: public journey, 5 widths in light/dark, login/signup and recovery layouts/themes, palette contrast, no-JavaScript content, scroll/card motion and live reduced-motion cancellation, loader timing including delayed styles, global motion pause/resume, keyboard focus latching, 44px motion control, manual pause persistence, axe WCAG 2.2 AA route snapshots for 10 routes in light/dark at 375px plus homepage at 1440px, assets, gated onboarding/staff previews, responsive member Home/Lab skeletons, request drafts, security headers, PWA service-worker registration and offline fallback with member routes uncached.');
  console.log('UNVERIFIED: live account creation, email delivery, email/Google sign-in, recovery-link exchange/password update, draft under a real member session, scoped permissions and operational backend workflows.');
} catch (error) {
  const activePage = browser?.contexts()[0]?.pages()[0];
  if (activePage) {
    await mkdir(acceptanceArtifactDirectory, { recursive: true });
    await activePage.screenshot({ path: acceptanceArtifact('failure.png'), fullPage: true }).catch(() => {});
    console.error('Public/sample image diagnostics:', await activePage.locator('img').evaluateAll(images => images.map(image => { const rect = image.getBoundingClientRect(); return { src: image.getAttribute('src'), complete: image.complete, width: image.naturalWidth, height: image.naturalHeight, display: getComputedStyle(image).display, visibility: getComputedStyle(image).visibility, loading: image.loading, rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height }, scrollY: window.scrollY }; })));
    for (const asset of ['/brand/mec.png', '/_next/image?url=%2Fbrand%2Fmec.png&w=256&q=75']) {
      try { const response = await fetch(base + asset, { signal: AbortSignal.timeout(10000) }); console.error('Asset response:', asset, response.status, response.headers.get('content-type')); }
      catch { console.error('Asset request did not complete within diagnostic timeout:', asset); }
    }
  }
  throw error;
} finally {
  if (browser) await browser.close();
  for (const child of [server, previewOffServer, recoveryConfigServer]) {
    if (!child || child.exitCode !== null) continue;
    const exit = once(child, 'exit');
    child.kill();
    await Promise.race([exit, new Promise(resolve => setTimeout(resolve, 3000))]);
  }
}
