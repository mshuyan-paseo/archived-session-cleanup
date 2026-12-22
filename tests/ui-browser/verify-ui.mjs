/**
 * verify:ui — real-browser DOM render + real-click E2E gate (dispatch 82-B1, R26 G2).
 *
 * Runs the REAL plugin client inside the faithful Paseo 0.22.2 PageLayout shell
 * (tests/ui-browser/browser-host.jsx) in headless Chromium/Edge via playwright-core.
 * Every scenario asserts real layout pixels (getBoundingClientRect / scrollHeight /
 * clientHeight) and drives real mouse clicks; the RPC double models the server
 * operation-manager contract (single-flight background tasks, serial polling,
 * cooperative cancel, P4 hard-delete confirmation gate, audit writes).
 *
 * Run: npm run verify:ui   (node --test tests/ui-browser/verify-ui.mjs)
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchHeadlessChromium } from './launch-chromium.mjs';
import { createBoundedTeardown } from './teardown.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const hostFile = join(repoRoot, 'tests', 'ui-browser', 'browser-host.jsx');

const bundle = await build({
  entryPoints: [join(repoRoot, 'tests', 'ui-browser', 'fixture.jsx')],
  bundle: true, write: false, format: 'iife', sourcemap: 'inline',
  plugins: [{
    name: 'browser-host',
    setup(builder) {
      builder.onResolve({ filter: /^(browser-test-host|react-native|@getpaseo\/plugin(?:\/client(?:\/ui)?)?)$/ }, () => ({ path: 'host', namespace: 'browser-test' }));
      builder.onLoad({ filter: /.*/, namespace: 'browser-test' }, () => ({ contents: readFileSync(hostFile, 'utf8'), loader: 'jsx', resolveDir: repoRoot }));
    },
  }],
});
const html = `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;padding:0;height:100%}body{font:14px system-ui;color:#1a1a1e;background:#fff}#root{height:100vh}</style><div id="root"></div><script>${bundle.outputFiles[0].text.replaceAll('</script', '<\\/script')}</script>`;
// S1 (dispatch 137-A, SW-01 port): handles are created inside a guarded setup so
// a setup failure (e.g. browser launch) still cleans up — no leaked server handle
// keeping the node --test worker alive. Teardown is bounded and fault-isolated.
let server;
let browser;
let page;
const pageErrors = [];
const consoleErrors = [];
const runBoundedTeardown = async () => {
  const teardown = createBoundedTeardown();
  const killBrowser = () => browser?.process()?.kill('SIGKILL');
  if (page) await teardown.closeWithTimeout('page.close', () => page.close());
  if (browser) {
    await teardown.closeWithTimeout('browser.close', async () => {
      try {
        await browser.close();
      } catch (err) {
        try { killBrowser(); } catch { /* process may already be gone */ }
        throw err;
      }
    }, { onTimeout: killBrowser });
  }
  if (server) {
    server.closeAllConnections?.();
    await teardown.closeWithTimeout('server.close', () => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))));
  }
  teardown.report('[verify:ui]');
};
try {
  server = createServer((req, res) => { res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end(html); });
  await new Promise((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise));
  browser = await launchHeadlessChromium();
  page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
  page.setDefaultTimeout(15000);
  page.on('pageerror', (error) => pageErrors.push(error.stack ?? error.message));
  page.on('console', (message) => { if (message.type() === 'error') consoleErrors.push(message.text()); });
  await page.goto(`http://127.0.0.1:${server.address().port}`);
} catch (setupError) {
  await runBoundedTeardown();
  throw setupError;
}

after(async () => {
  await runBoundedTeardown();
});

const fx = (fn, arg) => page.evaluate(fn, arg);
const resetAndMount = async (seed, options) => {
  await fx(({ seed, options }) => {
    window.fixture.reset();
    if (seed) window.fixture.seedItems(seed.count, seed.prefix);
    window.fixture.mount(options ?? {});
  }, { seed, options });
};
const contentRect = () => fx(() => {
  const el = document.querySelector('[data-testid="archived-session-content"]');
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { height: r.height, width: r.width, top: r.top, bottom: r.bottom };
});
const toastShows = () => fx(() => window.__toastShows.map((t) => t.message));
const rowByLabel = (label) => page.locator(`[data-row-label="${label}"]`);
const actionButton = (rowLabel, actionLabel) => rowByLabel(rowLabel).getByRole('button', { name: actionLabel, exact: true });

test('settings screen renders in the host PageLayout with zero nested ScrollView', async () => {
  await resetAndMount({ count: 3, prefix: 'a' });
  await page.waitForSelector('[data-testid="archived-session-content"]');
  await page.waitForSelector('[data-testid="archived-session-a1"]');
  const rect = await contentRect();
  assert.ok(rect && rect.height > 0, `plugin content must have real pixel height: ${JSON.stringify(rect)}`);
  const shell = await fx(() => {
    const scroll = document.querySelector('[data-testid="settings-detail-scroll-body"]');
    const nested = document.querySelector('[data-testid="archived-session-content"]').querySelectorAll('[data-scrollview]').length;
    const style = getComputedStyle(scroll);
    return { exists: Boolean(scroll), nested, flexGrow: style.flexGrow, overflowY: style.overflowY };
  });
  assert.equal(shell.exists, true, 'host PageLayout scroll body must wrap the plugin screen');
  assert.equal(shell.nested, 0, 'the plugin settings screen must not nest a ScrollView (host owns scrolling)');
  assert.equal(shell.overflowY, 'auto');
  assert.ok(await rowByLabel('测试主机').isVisible());
});

test('archived selection batch delete: cancel keeps data, confirm deletes with audit and refresh', async () => {
  await resetAndMount({ count: 3, prefix: 'a' });
  await page.waitForSelector('[data-testid="archived-session-a1"]');
  await page.getByRole('checkbox', { name: '选择 归档会话 a1 以清理' }).click();
  await page.getByRole('checkbox', { name: '选择 归档会话 a2 以清理' }).click();
  assert.ok(await rowByLabel('全选').getByText('已选择 2 / 3 项').isVisible());
  const before = await fx(() => ({ version: window.fixture.dataVersion, items: window.fixture.items.length, listCalls: window.fixture.listCalls }));
  await page.getByRole('button', { name: '永久删除已选会话' }).click();
  await rowByLabel('确认批量删除').waitFor({ state: 'visible' });
  // Real click on 取消: nothing may be deleted.
  await actionButton('保留已选择的会话', '取消').click();
  await rowByLabel('确认批量删除').waitFor({ state: 'detached' });
  const afterCancel = await fx(() => ({ version: window.fixture.dataVersion, items: window.fixture.items.length, audit: window.fixture.auditLog.length }));
  assert.equal(afterCancel.version, before.version, 'cancel must not mutate any data');
  assert.equal(afterCancel.items, 3);
  assert.equal(afterCancel.audit, 0);
  assert.ok(await rowByLabel('全选').getByText('已选择 2 / 3 项').isVisible(), 'selection survives cancel');
  // Confirm for real: provider-first deletion + audit + list refresh.
  await page.getByRole('button', { name: '永久删除已选会话' }).click();
  await actionButton('确认批量删除', '永久删除').click();
  await page.waitForFunction(() => window.__toastShows.some((t) => t.message === '已删除已归档会话'));
  await page.waitForSelector('[data-testid="archived-session-a1"]', { state: 'detached' });
  await page.waitForSelector('[data-testid="archived-session-a2"]', { state: 'detached' });
  assert.ok(await page.locator('[data-testid="archived-session-a3"]').isVisible());
  const afterConfirm = await fx(() => ({
    items: window.fixture.items.map((i) => i.agentId),
    audit: window.fixture.auditLog.filter((e) => e.kind === 'cleanup').map((e) => e.agentId),
    version: window.fixture.dataVersion,
    listCalls: window.fixture.listCalls,
  }));
  assert.deepEqual(afterConfirm.items, ['a3']);
  assert.deepEqual(afterConfirm.audit.sort(), ['a1', 'a2'], 'every deletion writes an audit entry');
  assert.equal(afterConfirm.version, before.version + 2);
  assert.ok(afterConfirm.listCalls > before.listCalls, 'terminal state reloads the list');
  // Live subscription: an external removal refreshes the open screen (debounced).
  const callsBeforeUpdate = afterConfirm.listCalls;
  await fx(() => window.fixture.emitUpdate({ type: 'agent_update', payload: { kind: 'remove', agentId: 'a3' } }));
  await page.waitForFunction((n) => window.fixture.listCalls > n, callsBeforeUpdate);
  assert.deepEqual(await toastShows(), ['已删除已归档会话']);
  assert.deepEqual(await fx(() => window.__toastErrors), []);
});

test('hard delete: dry-run preview changes nothing, cancel keeps targets, confirm deletes with audit', async () => {
  await resetAndMount(null);
  await page.getByRole('button', { name: '运行一致性体检' }).click();
  await rowByLabel('临时空壳孤儿 (2)').waitFor({ state: 'visible' });
  const baseline = await fx(() => ({ version: window.fixture.dataVersion, targets: [...window.fixture.hardTargetsByCategory.ephemeralOrphans], audit: window.fixture.auditLog.length }));
  // Eye-icon dry run of a reversible category: planned only, zero mutations.
  await page.locator('[data-testid="audit-dryrun-orphanWorkspaceAgents"]').click();
  await page.waitForFunction(() => window.__toastShows.some((t) => t.message === '干跑预览：1 项计划动作'));
  assert.equal(await fx(() => window.fixture.dataVersion), baseline.version, 'dry-run preview must not change data');
  // Wrench on the irreversible category → preview task → confirmation card.
  await page.locator('[data-testid="audit-repair-ephemeralOrphans"]').click();
  await page.locator('[data-testid="hard-delete-confirm"]').waitFor({ state: 'visible' });
  assert.ok(await page.locator('[data-testid="brain-orphan-warning"]').isVisible(), 'brain orphan user-file warning must render');
  assert.ok(await rowByLabel('确认永久删除').getByText(/将永久删除 2 项/).isVisible());
  assert.equal(await fx(() => window.fixture.dataVersion), baseline.version, 'hard-delete preview must not change data');
  // Real click 取消 → targets preserved.
  await page.locator('[data-testid="hard-delete-cancel"]').getByRole('button', { name: '取消', exact: true }).click();
  await page.locator('[data-testid="hard-delete-confirm"]').waitFor({ state: 'detached' });
  assert.deepEqual(await fx(() => window.fixture.hardTargetsByCategory.ephemeralOrphans), baseline.targets);
  assert.equal(await fx(() => window.fixture.auditLog.length), baseline.audit);
  // Preview again and confirm for real.
  await page.locator('[data-testid="audit-repair-ephemeralOrphans"]').click();
  await page.locator('[data-testid="hard-delete-confirm"]').waitFor({ state: 'visible' });
  await page.locator('[data-testid="hard-delete-confirm"]').getByRole('button', { name: '确认删除', exact: true }).click();
  await rowByLabel('执行结果（共 2 项）').waitFor({ state: 'visible' });
  assert.ok(await rowByLabel('执行结果（共 2 项）').getByText('已修复 2 · 计划 0 · 跳过 0 · 失败 0').isVisible());
  const after = await fx(() => ({
    targets: window.fixture.hardTargetsByCategory.ephemeralOrphans,
    audit: window.fixture.auditLog.filter((e) => e.kind === 'repair').map((e) => e.targetId),
    version: window.fixture.dataVersion,
  }));
  assert.deepEqual(after.targets, []);
  assert.deepEqual(after.audit.sort(), ['shell-1', 'shell-2'], 'each hard delete writes an audit entry');
  assert.equal(after.version, baseline.version + 2);
  // The executed repair auto re-audits: the category count drops to 0.
  await rowByLabel('临时空壳孤儿 (0)').waitFor({ state: 'visible' });
  assert.deepEqual(await fx(() => window.__toastErrors), []);
});

test('205-item long list scrolls in the host container and confirm buttons stay pixel-visible', async () => {
  await resetAndMount({ count: 205, prefix: 'a' });
  await page.waitForSelector('[data-testid="archived-session-a1"]');
  const scrollState = await fx(() => {
    const el = document.querySelector('[data-testid="settings-detail-scroll-body"]');
    return { scrollHeight: el.scrollHeight, clientHeight: el.clientHeight };
  });
  assert.ok(scrollState.scrollHeight > scrollState.clientHeight, `205 rows must overflow the host scroll container: ${JSON.stringify(scrollState)}`);
  // Scroll the HOST container to the very bottom; the last row must be reachable.
  await fx(() => { const el = document.querySelector('[data-testid="settings-detail-scroll-body"]'); el.scrollTop = el.scrollHeight; });
  await page.waitForFunction(() => {
    const el = document.querySelector('[data-testid="settings-detail-scroll-body"]');
    return el.scrollTop + el.clientHeight >= el.scrollHeight - 2;
  });
  const lastRect = await fx(() => {
    const el = document.querySelector('[data-testid="archived-session-a205"]');
    const r = el.getBoundingClientRect();
    return { top: r.top, bottom: r.bottom, height: r.height, viewport: window.innerHeight };
  });
  assert.ok(lastRect.height > 0 && lastRect.top >= 0 && lastRect.bottom <= lastRect.viewport, `last row must be fully reachable: ${JSON.stringify(lastRect)}`);
  // Select the last item and open its inline delete confirmation.
  await page.getByRole('checkbox', { name: '选择 归档会话 a205 以清理' }).click();
  await page.getByRole('button', { name: '永久删除 归档会话 a205' }).click();
  await rowByLabel('确认永久删除').waitFor({ state: 'visible' });
  const confirmRect = await fx(() => {
    const row = document.querySelector('[data-row-label="确认永久删除"]');
    const button = [...row.querySelectorAll('[role="button"]')].find((b) => b.textContent === '永久删除');
    const r = button.getBoundingClientRect();
    return { top: r.top, bottom: r.bottom, height: r.height, width: r.width, viewport: window.innerHeight };
  });
  assert.ok(confirmRect.height > 0 && confirmRect.width > 0, 'confirm button must have real pixels');
  assert.ok(confirmRect.top >= 0 && confirmRect.bottom <= confirmRect.viewport, `confirm button must stay inside the viewport: ${JSON.stringify(confirmRect)}`);
  await actionButton('确认永久删除', '永久删除').click();
  await page.waitForFunction(() => window.__toastShows.some((t) => t.message === '已删除已归档会话'));
  await page.waitForSelector('[data-testid="archived-session-a205"]', { state: 'detached' });
  assert.equal(await fx(() => window.fixture.items.length), 204);
});

test('running cleanup task: remount adoption, progress, cooperative cancel and continue', async () => {
  await fx(() => {
    window.fixture.reset();
    window.fixture.seedItems(6, 'r');
    window.fixture.seedRunning({ kind: 'cleanup', agentIds: ['r1', 'r2', 'r3', 'r4', 'r5', 'r6'] }, { stepMs: 400, processed: 1 });
    window.fixture.mount();
  });
  await page.locator('[data-testid="batch-progress"]').waitFor({ state: 'visible' });
  assert.ok(await page.locator('[data-testid="cleanup-operation-cancel"]').isVisible());
  const adopted = await fx(() => window.fixture.rpcCalls.some((c) => c.name === 'archived-cleanup.op.status' && !c.input.operationId));
  assert.equal(adopted, true, 'mount must probe op.status to adopt the running task');
  // Leave the page and come back while the task is still running: adoption again.
  await fx(() => window.fixture.remount());
  await page.locator('[data-testid="batch-progress"]').waitFor({ state: 'visible' });
  assert.ok(await page.locator('[data-testid="cleanup-operation-cancel"]').isVisible());
  // Cooperative cancel: current item finishes, the remainder stays continuable.
  await page.locator('[data-testid="cleanup-operation-cancel"]').getByRole('button', { name: '取消', exact: true }).click();
  await page.waitForFunction(() => window.__toastShows.some((t) => t.message.startsWith('清理已取消')));
  await page.locator('[data-testid="cleanup-remaining"]').waitFor({ state: 'visible' });
  const state = await fx(() => ({
    items: window.fixture.items.map((i) => i.agentId),
    audit: window.fixture.auditLog.filter((e) => e.kind === 'cleanup').length,
    cancelToasts: window.__toastShows.filter((t) => t.message.startsWith('清理已取消')).map((t) => t.message),
  }));
  assert.ok(state.items.length > 0 && state.items.length < 6, `cancel must keep a remainder: ${JSON.stringify(state)}`);
  assert.equal(state.audit, 6 - state.items.length, 'processed items keep their audit entries');
  assert.match(state.cancelToasts[0], /剩余 \d+ 项可继续清理/);
  // Continue cleans exactly the remainder.
  await page.locator('[data-testid="cleanup-remaining"]').getByRole('button', { name: '继续清理', exact: true }).click();
  await page.waitForFunction(() => window.__toastShows.some((t) => t.message === '已删除已归档会话'));
  await page.locator('[data-testid="cleanup-remaining"]').waitFor({ state: 'detached' });
  assert.equal(await fx(() => window.fixture.items.length), 0);
  assert.equal(await fx(() => window.fixture.auditLog.filter((e) => e.kind === 'cleanup').length), 6);
});

test('unmount during a running task stops polling without late setState errors', async () => {
  await fx(() => {
    window.fixture.reset();
    window.fixture.seedItems(4, 'u');
    window.fixture.seedRunning({ kind: 'cleanup', agentIds: ['u1', 'u2', 'u3', 'u4'] }, { stepMs: 200 });
    window.fixture.mount();
  });
  await page.locator('[data-testid="batch-progress"]').waitFor({ state: 'visible' });
  await fx(() => window.fixture.unmount());
  await page.waitForTimeout(1300);
  assert.deepEqual(pageErrors, [], 'no page error after unmount');
  assert.deepEqual(consoleErrors, [], 'no late setState / console error after unmount');
});

test('390×844 移动窄屏：真实布局无横向溢出且完整点击流可用', async () => {
  // O7 (dispatch 137-A): the real host sets layout.compact on phones / narrow
  // windows; mount the REAL screen with compact:true at a phone viewport and
  // assert real geometry (no horizontal overflow, nothing clipped) plus a real
  // select → inline-confirm → cancel click flow.
  await page.setViewportSize({ width: 390, height: 844 });
  await resetAndMount({ count: 3, prefix: 'm' }, { compact: true });
  await page.waitForSelector('[data-testid="archived-session-m1"]');
  const layout = await fx(() => {
    const shell = document.querySelector('[data-testid="settings-detail-scroll-body"]');
    const content = document.querySelector('[data-testid="archived-session-content"]');
    const row = document.querySelector('[data-testid="archived-session-m1"]');
    const rContent = content.getBoundingClientRect();
    const rRow = row.getBoundingClientRect();
    return {
      docScrollWidth: document.documentElement.scrollWidth,
      shellScrollWidth: shell?.scrollWidth ?? 0,
      shellClientWidth: shell?.clientWidth ?? 0,
      contentRight: rContent.right,
      contentHeight: rContent.height,
      rowRight: rRow.right,
      rowHeight: rRow.height,
    };
  });
  assert.ok(layout.docScrollWidth <= 390, `document overflows horizontally: ${JSON.stringify(layout)}`);
  assert.ok(layout.shellScrollWidth <= layout.shellClientWidth + 1, `host scroll shell overflows: ${JSON.stringify(layout)}`);
  assert.ok(layout.contentHeight > 0 && layout.contentRight <= 391, `plugin content clipped: ${JSON.stringify(layout)}`);
  assert.ok(layout.rowHeight > 0 && layout.rowRight <= 391, `session row clipped: ${JSON.stringify(layout)}`);
  // Real click flow at the narrow viewport: select → inline confirm → cancel.
  await page.getByRole('checkbox', { name: '选择 归档会话 m1 以清理' }).click();
  await page.getByRole('button', { name: '永久删除 归档会话 m1' }).click();
  await rowByLabel('确认永久删除').waitFor({ state: 'visible' });
  const confirmRect = await fx(() => {
    const row = document.querySelector('[data-row-label="确认永久删除"]');
    const r = row.getBoundingClientRect();
    return { right: r.right, height: r.height };
  });
  assert.ok(confirmRect.height > 0 && confirmRect.right <= 391, `inline confirm clipped: ${JSON.stringify(confirmRect)}`);
  await actionButton('保留此会话', '取消').click();
  await rowByLabel('确认永久删除').waitFor({ state: 'detached' });
  assert.equal(await fx(() => window.fixture.items.length), 3, 'cancel keeps all data');
  assert.deepEqual(pageErrors, [], 'no page error at the mobile viewport');
  await page.setViewportSize({ width: 1200, height: 900 });
});
