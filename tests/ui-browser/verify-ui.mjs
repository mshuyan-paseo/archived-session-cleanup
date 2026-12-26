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
import { mkdirSync, readFileSync } from 'node:fs';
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
// 229-5 (dispatch 232 route C): optional screenshot directory for reviewers.
// Set VERIFY_UI_SCREENSHOT_DIR to persist real-browser captures of the cases
// below; the gate itself never depends on screenshots.
const screenshotDir = process.env.VERIFY_UI_SCREENSHOT_DIR || '';
if (screenshotDir) mkdirSync(screenshotDir, { recursive: true });
const snap = async (name) => {
  if (!screenshotDir) return;
  await page.screenshot({ path: join(screenshotDir, name) });
};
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

// ---------------------------------------------------------------------------
// 229-5 (dispatch 232 route C): residual ledger UI in the real browser.
// Desktop + mobile: long reason/path wrapping, busy + failure recovery of
// 重新检查, and selection kept across debounced list refreshes while polling.
// ---------------------------------------------------------------------------

const LEDGER_REF_A = { recordId: 'r-000007-aaaaaaaa-1111-4222-8333-944455556666', generation: 7 };
const LEDGER_REF_B = { recordId: 'r-000008-bbbbbbbb-2222-4333-8444-a55566667777', generation: 8 };
const LEDGER_REF_C = { recordId: 'r-000009-cccccccc-3333-4444-8555-b66677778888', generation: 9 };
const LONG_REASON =
  'Provider 状态数据库的 schema 与当前适配器不一致，只读查询无法确认会话行是否仍然存在，请刷新后重试或升级适配器。'.repeat(3);
const LONG_LOCATION = `conversations/${'very-long-redacted-segment/'.repeat(9)}<UUID>.db-wal`;

async function mountLedger(entries, { compact = false, viewport } = {}) {
  if (viewport) await page.setViewportSize(viewport);
  await fx(({ entries, compact }) => {
    window.fixture.reset();
    window.fixture.useLedger = true;
    window.fixture.ledger = entries;
    window.fixture.mount({ compact });
  }, { entries, compact });
  await page.waitForSelector('[data-testid="archived-session-content"]');
}

async function runResidualDesktopAndMobile({ tag, compact, viewport }) {
  const errorsBefore = pageErrors.length;
  const consoleBefore = consoleErrors.length;
  await mountLedger(
    [
      {
        ref: LEDGER_REF_A, agentId: 'res-u', provider: 'antigravity', state: 'needs_attention',
        reason: LONG_REASON, lastError: LONG_REASON,
        residueLocations: [
          { category: 'antigravity.conversation_file', location: LONG_LOCATION },
          { category: 'antigravity.summary_row', location: 'conversation_summaries.db' },
        ],
      },
      { ref: LEDGER_REF_B, agentId: 'res-p', provider: 'claude', state: 'pending', lastError: '上次清理失败：文件被占用，可重试' },
      { ref: LEDGER_REF_C, agentId: 'res-q', provider: 'codex', state: 'purging' },
    ],
    { compact, viewport },
  );
  await fx(() => {
    window.fixture.recheckDelayMs = 600;
    window.fixture.recheckFailuresRemaining = 1;
    window.fixture.recheckPlan = ['verified_absent'];
  });
  await page.getByRole('button', { name: '运行一致性体检' }).click();
  await page.waitForSelector('[data-testid="residual-list-summary"]', { state: 'visible' });
  await page.locator('[data-testid="residual-item-0"]').waitFor({ state: 'visible' });

  // Rows: needs_attention + pending + purging; only the U row offers 重新检查.
  assert.ok(await page.locator('[data-testid="residual-item-0"]').getByText('需处理 · antigravity').isVisible());
  assert.ok(await page.locator('[data-testid="residual-item-1"]').getByText('待清理 · claude').isVisible());
  assert.ok(await page.locator('[data-testid="residual-item-2"]').getByText('清理中 · codex').isVisible());
  assert.equal(await page.locator('[data-testid="residual-recheck-0"]').count(), 1);
  assert.equal(await page.locator('[data-testid="residual-recheck-1"]').count(), 0);
  assert.equal(await page.locator('[data-testid="residual-recheck-2"]').count(), 0);

  // Long reason + long redacted path: complete text, wrapped, no horizontal overflow.
  await page.locator('[data-testid="residual-item-0"]').scrollIntoViewIfNeeded();
  await snap(`${tag}-01-needs-attention-long-text.png`);
  const geometry = await fx(({ longReason, longLocation }) => {
    const errorEl = document.querySelector('[data-testid="residual-item-0"] [role="alert"]');
    const rowEl = document.querySelector('[data-testid="residual-item-0"]');
    const content = document.querySelector('[data-testid="archived-session-content"]');
    const shell = document.querySelector('[data-testid="settings-detail-scroll-body"]');
    const er = errorEl.getBoundingClientRect();
    const rr = rowEl.getBoundingClientRect();
    const cr = content.getBoundingClientRect();
    const style = getComputedStyle(errorEl);
    return {
      text: errorEl.textContent,
      fullReason: errorEl.textContent.includes(longReason),
      fullLocation: errorEl.textContent.includes(longLocation),
      errorRight: er.right, errorLeft: er.left, errorWidth: er.width, errorHeight: er.height,
      rowRight: rr.right, contentRight: cr.right,
      viewportWidth: window.innerWidth,
      docScrollWidth: document.documentElement.scrollWidth,
      shellScrollWidth: shell.scrollWidth, shellClientWidth: shell.clientWidth,
      whiteSpace: style.whiteSpace, overflowWrap: style.overflowWrap,
    };
  }, { longReason: LONG_REASON, longLocation: LONG_LOCATION });
  assert.equal(geometry.fullReason, true, 'the complete redacted reason must be rendered');
  assert.equal(geometry.fullLocation, true, 'the complete redacted path label must be rendered');
  assert.ok(geometry.errorHeight > 36, `${tag}: long reason + path must wrap onto multiple lines: ${JSON.stringify(geometry)}`);
  assert.ok(geometry.errorWidth > 0 && geometry.errorRight <= geometry.viewportWidth + 1, `${tag}: error text overflows viewport: ${JSON.stringify(geometry)}`);
  assert.ok(geometry.rowRight <= geometry.viewportWidth + 1 && geometry.contentRight <= geometry.viewportWidth + 1, `${tag}: residual row/content clipped: ${JSON.stringify(geometry)}`);
  assert.ok(geometry.docScrollWidth <= geometry.viewportWidth, `${tag}: document horizontal overflow: ${JSON.stringify(geometry)}`);
  assert.ok(geometry.shellScrollWidth <= geometry.shellClientWidth + 1, `${tag}: host scroll shell horizontal overflow: ${JSON.stringify(geometry)}`);

  // First 重新检查: real click → busy state while the RPC is pending.
  const recheckCta = page.locator('[data-testid="residual-recheck-0"]').getByRole('button', { name: '重新检查', exact: true });
  const versionBefore = await fx(() => window.fixture.dataVersion);
  await recheckCta.click();
  await page.locator('[data-testid="residual-recheck-0"]').getByText('正在检查…', { exact: true }).waitFor({ state: 'visible' });
  const busy = await fx(() => ({
    triggerDisabled: document.querySelector('[data-testid="residual-recheck-0"] [role="button"]')?.getAttribute('aria-disabled'),
    auditDisabled: document.querySelector('[data-testid="audit-repair-uncleanedNativeResiduals"]')?.getAttribute('aria-disabled'),
    recheckCalls: window.fixture.recheckCalls.length,
    dataVersion: window.fixture.dataVersion,
  }));
  assert.equal(busy.triggerDisabled, 'true', `${tag}: re-check button must be disabled while busy`);
  assert.equal(busy.auditDisabled, 'true', `${tag}: other actions must lock while re-check is in flight`);
  assert.equal(busy.recheckCalls, 1);
  assert.equal(busy.dataVersion, versionBefore, `${tag}: re-check must not mutate provider data`);
  await snap(`${tag}-02-recheck-busy.png`);

  // The delayed answer is a transport failure: surfaced, then the button recovers for retry.
  await page.waitForFunction(() => window.__toastErrors.some((m) => m === '重新检查失败：relay down'));
  await page.locator('[data-testid="residual-recheck-0"]').getByRole('button', { name: '重新检查', exact: true }).waitFor({ state: 'visible' });
  const recovered = await fx(() => ({
    triggerDisabled: document.querySelector('[data-testid="residual-recheck-0"] [role="button"]')?.getAttribute('aria-disabled'),
    auditDisabled: document.querySelector('[data-testid="audit-repair-uncleanedNativeResiduals"]')?.getAttribute('aria-disabled'),
    dataVersion: window.fixture.dataVersion,
    ledgerLength: window.fixture.ledger.length,
    recheckCalls: window.fixture.recheckCalls.length,
  }));
  assert.ok(recovered.triggerDisabled == null, `${tag}: re-check button must re-enable after failure: ${JSON.stringify(recovered)}`);
  assert.ok(recovered.auditDisabled == null, `${tag}: other actions must re-enable after failure`);
  assert.equal(recovered.dataVersion, versionBefore);
  assert.equal(recovered.ledgerLength, 3, `${tag}: a failed re-check must not remove or purge anything`);
  assert.equal(recovered.recheckCalls, 1);
  assert.ok(await page.locator('[data-testid="residual-item-0"]').isVisible(), `${tag}: the needs_attention row stays after a failed check`);
  await snap(`${tag}-03-recheck-failure.png`);

  // Retry for real: verified_absent removes the ledger record, silently refreshes the list, no purge.
  await page.locator('[data-testid="residual-recheck-0"]').getByRole('button', { name: '重新检查', exact: true }).click();
  await page.locator('[data-testid="residual-recheck-0"]').getByText('正在检查…', { exact: true }).waitFor({ state: 'visible' });
  await page.waitForFunction(() => window.__toastShows.some((t) => t.message === '重新检查完成：残留已不在，记录已移除'));
  await page.waitForFunction(() => {
    const el = document.querySelector('[data-testid="residual-list-summary"]');
    return el && el.getAttribute('data-row-label') === '原生残留（2）';
  });
  assert.equal(await page.locator('[data-testid="residual-item-0"]').getByText('待清理 · claude').isVisible(), true);
  const afterSuccess = await fx(() => ({
    recheckCalls: structuredClone(window.fixture.recheckCalls),
    confirmCalls: window.fixture.confirmCalls.length,
    ledger: window.fixture.ledger.map((entry) => entry.ref),
    purgeStarts: window.fixture.rpcCalls.filter((c) => c.name === 'archived-cleanup.op.start' && c.input.kind === 'repair').length,
    auditStarts: window.fixture.rpcCalls.filter((c) => c.name === 'archived-cleanup.op.start' && c.input.kind === 'audit').length,
    dataVersion: window.fixture.dataVersion,
    errorCount: window.__toastErrors.length,
  }));
  assert.equal(afterSuccess.recheckCalls.length, 2);
  assert.deepEqual(afterSuccess.recheckCalls[0], LEDGER_REF_A);
  assert.deepEqual(afterSuccess.recheckCalls[1], LEDGER_REF_A);
  assert.equal(afterSuccess.confirmCalls, 0, `${tag}: re-check must not confirm or purge anything`);
  assert.equal(afterSuccess.purgeStarts, 0, `${tag}: re-check must never start a purge operation`);
  assert.ok(afterSuccess.auditStarts >= 2, `${tag}: the ledger list refreshes from a read-only audit`);
  assert.deepEqual(afterSuccess.ledger, [LEDGER_REF_B, LEDGER_REF_C], `${tag}: only the verified-absent record leaves the ledger`);
  assert.equal(afterSuccess.dataVersion, versionBefore + 1, `${tag}: only the ledger removal bumped the fixture version`);
  assert.equal(afterSuccess.errorCount, 1, `${tag}: only the earlier simulated failure produced an error toast`);
  await snap(`${tag}-04-recheck-success.png`);

  // Polling + debounced list refresh must keep the user's selection.
  await fx(({ compact }) => {
    const f = window.fixture;
    f.reset();
    f.seedItems(4, 'sel');
    f.mount({ compact });
  }, { compact });
  await page.waitForSelector('[data-testid="archived-session-sel1"]');
  await page.getByRole('checkbox', { name: '选择 归档会话 sel1 以清理' }).click();
  await page.getByRole('checkbox', { name: '选择 归档会话 sel2 以清理' }).click();
  assert.ok(await rowByLabel('全选').getByText('已选择 2 / 4 项').isVisible());
  await fx(() => { window.fixture.opStepMs = 800; });
  await page.getByRole('button', { name: '永久删除已选会话' }).click();
  await actionButton('确认批量删除', '永久删除').click();
  await page.locator('[data-testid="batch-progress"]').waitFor({ state: 'visible' });
  assert.ok(await rowByLabel('全选').getByText('已选择 2 / 4 项').isVisible(), `${tag}: selection must stay once the task is running`);
  const callsBefore = await fx(() => window.fixture.listCalls);
  await fx(() => window.fixture.emitUpdate({ type: 'agent_update', payload: { kind: 'remove', agentId: 'ghost-agent' } }));
  await page.waitForFunction((n) => window.fixture.listCalls > n, callsBefore);
  // Let the debounce settle and wait for at least one progress poll.
  await page.waitForFunction(() => {
    const el = document.querySelector('[data-testid="batch-progress"]');
    return el && /正在清理 [1-9] \/ 2…/.test(el.getAttribute('data-row-label') ?? '');
  });
  assert.ok(await rowByLabel('全选').getByText('已选择 2 / 4 项').isVisible(), `${tag}: selection must survive the debounced refresh + progress poll`);
  assert.equal(await page.getByRole('checkbox', { name: '选择 归档会话 sel2 以清理' }).getAttribute('aria-disabled'), 'true');
  await snap(`${tag}-05-selection-kept-during-polling.png`);
  await fx(() => window.fixture.unmount());
  await page.setViewportSize({ width: 1280, height: 900 });
  assert.deepEqual(pageErrors.slice(errorsBefore), [], `${tag}: no page errors`);
  assert.deepEqual(consoleErrors.slice(consoleBefore), [], `${tag}: no console errors`);
}

test('229-5 桌面端：长原因/长路径换行、重新检查忙碌与失败恢复、轮询刷新保留选择', async () => {
  await runResidualDesktopAndMobile({ tag: 'desktop', compact: false, viewport: { width: 1280, height: 900 } });
});

test('229-5 移动端 390×844：长原因/长路径换行、重新检查忙碌与失败恢复、轮询刷新保留选择', async () => {
  await runResidualDesktopAndMobile({ tag: 'mobile', compact: true, viewport: { width: 390, height: 844 } });
});

test('229-5 桌面端：预览 A 后换代 B，旧确认被拒并提示重新预览，不静默重发；重新预览后用 B 的引用才清理', async () => {
  const errorsBefore = pageErrors.length;
  await mountLedger(
    [{ ref: LEDGER_REF_A, agentId: 'same-agent', provider: 'claude', state: 'pending' }],
    { compact: false, viewport: { width: 1280, height: 900 } },
  );
  await page.getByRole('button', { name: '运行一致性体检' }).click();
  await page.locator('[data-testid="residual-item-0"]').waitFor({ state: 'visible' });
  assert.ok(await page.locator('[data-testid="residual-item-0"]').getByText('待清理 · claude').isVisible());
  // Preview (wrench): planned row carries ref A.
  await page.locator('[data-testid="audit-repair-uncleanedNativeResiduals"]').click();
  await page.locator('[data-testid="hard-delete-confirm"]').waitFor({ state: 'visible' });
  assert.ok(await page.locator('[data-testid="hard-delete-confirm"]').getByText(/将永久删除 1 项/).isVisible());
  assert.equal(await fx(() => window.fixture.confirmCalls.length), 0, 'preview must not confirm anything');
  // Ledger changes between preview and confirm: A is replaced by B for the SAME agentId.
  await fx(({ refB }) => { window.fixture.ledger = [{ ref: refB, agentId: 'same-agent', provider: 'claude', state: 'pending' }]; }, { refB: LEDGER_REF_B });
  await page.locator('[data-testid="hard-delete-confirm"]').getByRole('button', { name: '确认删除', exact: true }).click();
  await page.waitForFunction(() => window.__toastShows.some((t) => t.message === '确认已失效，记录已变化，请刷新后重新预览确认'));
  await page.waitForFunction(() => {
    const el = document.querySelector('[data-testid="residual-list-summary"]');
    return el && el.getAttribute('data-row-label') === '原生残留（1）';
  });
  await page.locator('[data-testid="residual-item-0"]').getByText('待清理 · claude').waitFor({ state: 'visible' });
  await page.locator('[data-testid="residual-item-0"]').scrollIntoViewIfNeeded();
  await snap('desktop-06-stale-confirm-refused.png');
  // Give any accidental silent resend time to happen; none may.
  await page.waitForTimeout(700);
  const afterStale = await fx(() => ({
    confirmCalls: structuredClone(window.fixture.confirmCalls),
    executions: window.fixture.rpcCalls.filter((c) => c.name === 'archived-cleanup.op.start' && c.input.kind === 'repair' && c.input.dryRun === false).map((c) => structuredClone(c.input)),
    ledger: window.fixture.ledger.map((entry) => entry.ref),
    auditLog: window.fixture.auditLog.length,
    dataVersion: window.fixture.dataVersion,
    successToasts: window.__toastShows.filter((t) => t.message === '修复完成').length,
  }));
  assert.equal(afterStale.confirmCalls.length, 1);
  assert.deepEqual(afterStale.confirmCalls[0].refs, [LEDGER_REF_A]);
  assert.equal(afterStale.confirmCalls[0].legacyGenerations, undefined);
  assert.equal(afterStale.executions.length, 1, 'the stale confirmation is sent exactly once, never silently resent');
  assert.deepEqual(afterStale.executions[0].confirmResidualRefs, [LEDGER_REF_A]);
  assert.deepEqual(afterStale.ledger, [LEDGER_REF_B], 'B survives the stale A confirmation');
  assert.equal(afterStale.auditLog, 0);
  assert.equal(afterStale.dataVersion, 0);
  assert.equal(afterStale.successToasts, 0);

  // Re-preview now: the fresh ref B is shown and its own confirmation executes.
  await page.locator('[data-testid="audit-repair-uncleanedNativeResiduals"]').click();
  await page.locator('[data-testid="hard-delete-confirm"]').waitFor({ state: 'visible' });
  await page.locator('[data-testid="hard-delete-confirm"]').getByRole('button', { name: '确认删除', exact: true }).click();
  await page.waitForFunction(() => window.__toastShows.some((t) => t.message === '修复完成'));
  await page.waitForFunction(() => window.fixture.ledger.length === 0);
  const afterFresh = await fx(() => ({
    confirmCalls: structuredClone(window.fixture.confirmCalls),
    auditLog: structuredClone(window.fixture.auditLog),
    dataVersion: window.fixture.dataVersion,
  }));
  assert.equal(afterFresh.confirmCalls.length, 2);
  assert.deepEqual(afterFresh.confirmCalls[1].refs, [LEDGER_REF_B]);
  assert.equal(afterFresh.auditLog.length, 1);
  assert.equal(afterFresh.auditLog[0].kind, 'repair');
  assert.deepEqual(afterFresh.auditLog[0].ref, LEDGER_REF_B);
  assert.equal(afterFresh.dataVersion, 1);
  assert.equal(await page.locator('[data-testid="residual-list-summary"]').count(), 0);
  assert.deepEqual(pageErrors.slice(errorsBefore), []);
});

async function runNoticeScenario({ tag, compact, viewport }) {
  const notice = {
    code: 'deleted_with_ancillary_residue',
    message: '会话已删除，仍有附属数据',
    hint: '可在「一致性体检」入口查看；brain/jetbox 沿用现有带警告的确认清理，其余附属数据目前仅报告。',
    categories: ['brain', 'annotations'],
    residues: [
      { category: 'brain', location: `brain/${'aaaaaaaa-aaaa-4aaa-8aaa-'.repeat(4)}aaaaaaaaaaaa/` },
      { category: 'annotations', location: `annotations/${'very-long-redacted-segment-'.repeat(6)}<UUID>.pbtxt` },
    ],
  };
  await fx(({ compact, notice }) => {
    const f = window.fixture;
    f.reset();
    f.seedItems(3, 'n');
    f.cleanupOutcomes = {
      n1: { kind: 'deleted_with_notice', notice },
      n2: {
        kind: 'needs_attention',
        error: '状态数据库结构不认识',
        residues: [{ category: 'codex.state_db', location: 'state_5.sqlite' }],
      },
    };
    f.mount({ compact });
  }, { compact, notice });
  if (viewport) await page.setViewportSize(viewport);
  await page.waitForSelector('[data-testid="archived-session-n1"]');
  await page.getByRole('checkbox', { name: '全选已归档会话' }).click();
  await page.getByRole('button', { name: '永久删除已选会话' }).click();
  await actionButton('确认批量删除', '永久删除').click();
  await page.waitForFunction(() => window.__toastShows.some((t) => t.message === '已删除 2 项，1 项仍有附属数据，1 项需处理'));
  await page.locator('[data-testid="cleanup-notices"]').waitFor({ state: 'visible' });
  const state = await fx(() => {
    const notices = document.querySelector('[data-testid="cleanup-notices"]');
    const noticeRow = document.querySelector('[data-testid="cleanup-notice-0"]');
    const blockedRow = document.querySelector('[data-testid="archived-session-n2"]');
    const shell = document.querySelector('[data-testid="settings-detail-scroll-body"]');
    const nr = noticeRow.getBoundingClientRect();
    const br = blockedRow.getBoundingClientRect();
    return {
      items: window.fixture.items.map((item) => item.agentId),
      noticesLabel: notices.getAttribute('data-row-label'),
      noticeText: noticeRow.textContent,
      noticeRight: nr.right, blockedRight: br.right, blockedText: blockedRow.textContent,
      pendingRowGone: !document.querySelector('[data-testid="archived-session-n1"]'),
      plainRowGone: !document.querySelector('[data-testid="archived-session-n3"]'),
      viewportWidth: window.innerWidth,
      docScrollWidth: document.documentElement.scrollWidth,
      shellScrollWidth: shell.scrollWidth, shellClientWidth: shell.clientWidth,
      errors: [...window.__toastErrors],
    };
  });
  assert.deepEqual(state.items, ['n2'], `${tag}: only the blocked record stays`);
  assert.equal(state.pendingRowGone, true);
  assert.equal(state.plainRowGone, true);
  assert.equal(state.noticesLabel, '清理结果提示（1）');
  assert.ok(state.noticeText.includes('会话已删除，仍有附属数据'), `${tag}: truthful notice message`);
  assert.ok(state.noticeText.includes('一致性体检'), `${tag}: notice points at the existing audit entry`);
  assert.ok(state.noticeText.includes('brain、annotations'));
  assert.ok(state.noticeText.includes('aaaaaaaaaaaa/'), `${tag}: ancillary location is shown`);
  assert.ok(state.noticeText.includes('<UUID>.pbtxt'));
  assert.ok(state.blockedText.includes('需处理：'), `${tag}: blocked row labelled 需处理`);
  assert.ok(state.blockedText.includes('状态数据库结构不认识'));
  assert.ok(state.blockedText.includes('[codex.state_db] state_5.sqlite'));
  assert.ok(state.noticeRight <= state.viewportWidth + 1 && state.blockedRight <= state.viewportWidth + 1, `${tag}: rows clipped: ${JSON.stringify(state)}`);
  assert.ok(state.docScrollWidth <= state.viewportWidth, `${tag}: document horizontal overflow`);
  assert.ok(state.shellScrollWidth <= state.shellClientWidth + 1, `${tag}: host shell horizontal overflow`);
  assert.deepEqual(state.errors, []);
  await page.locator('[data-testid="cleanup-notices"]').scrollIntoViewIfNeeded();
  await snap(`${tag}-07-cleanup-notice.png`);
  await fx(() => window.fixture.unmount());
  await page.setViewportSize({ width: 1280, height: 900 });
}

test('229-5 桌面端：删除成功但仍有附属数据 → 持久提示“会话已删除，仍有附属数据”；需处理项保留并显示原因/位置', async () => {
  const errorsBefore = pageErrors.length;
  await runNoticeScenario({ tag: 'desktop', compact: false, viewport: { width: 1280, height: 900 } });
  assert.deepEqual(pageErrors.slice(errorsBefore), []);
});

test('229-5 移动端 390×844：删除成功但仍有附属数据 → 持久提示；需处理项保留并显示原因/位置，无横向溢出', async () => {
  const errorsBefore = pageErrors.length;
  await runNoticeScenario({ tag: 'mobile', compact: true, viewport: { width: 390, height: 844 } });
  assert.deepEqual(pageErrors.slice(errorsBefore), []);
});

test('229-5 桌面端：残余确认清理成功后附属提示常驻结果卡，不被折叠隐藏', async () => {
  const notice = {
    code: 'deleted_with_ancillary_residue',
    message: '会话已删除，仍有附属数据',
    hint: '可在「一致性体检」入口查看；brain/jetbox 沿用现有带警告的确认清理，其余附属数据目前仅报告。',
    categories: ['brain'],
    residues: [{ category: 'brain', location: 'brain/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/' }],
  };
  await mountLedger(
    [{ ref: LEDGER_REF_A, agentId: 'res-anti', provider: 'antigravity', state: 'pending', notice }],
    { compact: false, viewport: { width: 1280, height: 900 } },
  );
  await page.getByRole('button', { name: '运行一致性体检' }).click();
  await page.locator('[data-testid="residual-item-0"]').waitFor({ state: 'visible' });
  await page.locator('[data-testid="audit-repair-uncleanedNativeResiduals"]').click();
  await page.locator('[data-testid="hard-delete-confirm"]').waitFor({ state: 'visible' });
  await page.locator('[data-testid="hard-delete-confirm"]').getByRole('button', { name: '确认删除', exact: true }).click();
  await page.waitForFunction(() => window.__toastShows.some((t) => t.message === '修复完成，1 项仍有附属数据'));
  await page.locator('[data-testid="repair-result-0"]').waitFor({ state: 'visible' });
  const result = await fx(() => {
    const row = document.querySelector('[data-testid="repair-result-0"]');
    const shell = document.querySelector('[data-testid="settings-detail-scroll-body"]');
    const r = row.getBoundingClientRect();
    return {
      label: row.getAttribute('data-row-label'), text: row.textContent,
      right: r.right, height: r.height, viewportWidth: window.innerWidth,
      docScrollWidth: document.documentElement.scrollWidth,
      shellScrollWidth: shell.scrollWidth, shellClientWidth: shell.clientWidth,
      errors: [...window.__toastErrors],
      ledger: window.fixture.ledger.length,
    };
  });
  assert.ok(result.label.includes('已删除'), `unexpected label ${result.label}`);
  assert.ok(result.text.includes('会话已删除，仍有附属数据'));
  assert.ok(result.text.includes('一致性体检'));
  assert.ok(result.text.includes('brain/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/'));
  assert.ok(result.right <= result.viewportWidth + 1 && result.height > 0);
  assert.ok(result.docScrollWidth <= result.viewportWidth);
  assert.ok(result.shellScrollWidth <= result.shellClientWidth + 1);
  assert.deepEqual(result.errors, []);
  assert.equal(result.ledger, 0, 'the native session is gone and the ledger record is removed');
  await page.locator('[data-testid="repair-result-0"]').scrollIntoViewIfNeeded();
  await snap('desktop-08-repair-notice.png');
  await fx(() => window.fixture.unmount());
});

// R137 / ASC-1: provider data already permanently deleted while Paseo-side
// finish was cancelled / refused / failed. Real DOM, real clicks, desktop and
// 390x844 mobile: honest wording everywhere, retained Paseo rows, no overflow.
const R137_PARTIAL_PHRASE = '原生数据已永久删除，Paseo 记录保留，重试仅完成剩余收尾';

async function runPartialDeletionScenario({ tag, compact, viewport }) {
  await fx(({ compact }) => {
    const f = window.fixture;
    f.reset();
    f.seedItems(3, 'p');
    f.cleanupOutcomes = {
      p1: { kind: 'partial_cancelled' },
      p2: { kind: 'partial_refused' },
      p3: { kind: 'partial_failed' },
    };
    f.mount({ compact });
  }, { compact });
  if (viewport) await page.setViewportSize(viewport);
  await page.waitForSelector('[data-testid="archived-session-p1"]');
  await page.getByRole('checkbox', { name: '全选已归档会话' }).click();
  await page.getByRole('button', { name: '永久删除已选会话' }).click();
  await actionButton('确认批量删除', '永久删除').click();
  await page.waitForFunction(() => window.__toastErrors.some((message) => message.includes('原生数据已永久删除')));
  await page.locator('[data-testid="cleanup-partial-notices"]').waitFor({ state: 'visible' });
  const state = await fx(() => {
    const rect = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, height: r.height }; };
    const shell = document.querySelector('[data-testid="settings-detail-scroll-body"]');
    const card = document.querySelector('[data-testid="cleanup-partial-notices"]');
    const rows = ['p1', 'p2', 'p3'].map((id) => document.querySelector(`[data-testid="archived-session-${id}"]`));
    const partialRows = [0, 1, 2].map((index) => document.querySelector(`[data-testid="cleanup-partial-${index}"]`));
    return {
      items: window.fixture.items.map((item) => item.agentId),
      audit: window.fixture.auditLog.filter((entry) => entry.kind === 'cleanup').map((entry) => ({
        agentId: entry.agentId, providerDeleted: entry.providerDeleted, paseoDeleted: entry.paseoDeleted, partialDeletion: entry.partialDeletion,
      })),
      cardLabel: card.getAttribute('data-row-label'),
      cardText: card.textContent,
      cardRect: rect(card),
      partialTexts: partialRows.map((row) => row.textContent),
      partialRects: partialRows.map(rect),
      retainedTexts: rows.map((row) => row.textContent),
      retainedRects: rows.map(rect),
      toastErrors: [...window.__toastErrors],
      toastShows: window.__toastShows.map((toast) => toast.message),
      viewportWidth: window.innerWidth,
      docScrollWidth: document.documentElement.scrollWidth,
      shellScrollWidth: shell.scrollWidth, shellClientWidth: shell.clientWidth,
      nestedScrolls: document.querySelector('[data-testid="archived-session-content"]').querySelectorAll('[data-scrollview]').length,
    };
  });
  assert.deepEqual(state.items, ['p1', 'p2', 'p3'], `${tag}: Paseo records stay because finish did not complete`);
  assert.deepEqual(state.audit, [
    { agentId: 'p1', providerDeleted: true, paseoDeleted: false, partialDeletion: true },
    { agentId: 'p2', providerDeleted: true, paseoDeleted: false, partialDeletion: true },
    { agentId: 'p3', providerDeleted: true, paseoDeleted: false, partialDeletion: true },
  ]);
  const allVisibleText = [state.cardText, ...state.partialTexts, ...state.retainedTexts].join('\n');
  assert.ok(state.cardLabel.includes('部分删除提示（3）'), `${tag}: partial card label=${state.cardLabel}`);
  assert.ok(state.cardText.includes('原生数据已永久删除'), `${tag}: card states permanent native deletion`);
  for (let index = 0; index < 3; index += 1) {
    assert.ok(state.partialTexts[index].includes(R137_PARTIAL_PHRASE), `${tag}: partial row ${index} honest phrase: ${state.partialTexts[index]}`);
    assert.ok(state.retainedTexts[index].includes(R137_PARTIAL_PHRASE), `${tag}: retained row ${index} honest phrase: ${state.retainedTexts[index]}`);
    assert.ok(state.retainedTexts[index].includes('部分删除'), `${tag}: retained row ${index} labels 部分删除`);
  }
  assert.ok(state.partialTexts[2].includes('daemon denied'), `${tag}: failed branch keeps the redacted reason`);
  assert.ok(!allVisibleText.includes('已取消，未完成'), `${tag}: forbidden misleading cancellation wording`);
  const toastText = `${state.toastErrors.join('\n')}\n${state.toastShows.join('\n')}`;
  assert.ok(state.toastErrors.some((message) => message.includes('原生数据已永久删除 3 项')), `${tag}: terminal error toast honest: ${toastText}`);
  assert.ok(!toastText.includes('已取消，未完成') && !toastText.includes('清理已取消，已处理'), `${tag}: no generic cancel toast`);
  for (const [label, r] of [['card', state.cardRect], ...state.partialRects.map((r, i) => [`partial-${i}`, r]), ...state.retainedRects.map((r, i) => [`row-${i}`, r])]) {
    assert.ok(r.height > 0 && r.left >= -1 && r.right <= state.viewportWidth + 1, `${tag}: ${label} clipped: ${JSON.stringify(r)} in ${state.viewportWidth}`);
  }
  assert.ok(state.docScrollWidth <= state.viewportWidth, `${tag}: document horizontal overflow ${state.docScrollWidth} > ${state.viewportWidth}`);
  assert.ok(state.shellScrollWidth <= state.shellClientWidth + 1, `${tag}: host shell horizontal overflow`);
  assert.equal(state.nestedScrolls, 0, `${tag}: no nested ScrollView`);
  await page.locator('[data-testid="cleanup-partial-notices"]').scrollIntoViewIfNeeded();
  await snap(`${tag}-09-partial-deletion.png`);
  await fx(() => window.fixture.unmount());
  await page.setViewportSize({ width: 1280, height: 900 });
}

test('R137 ASC-1 桌面端：原生已永久删除但 Paseo 收尾取消/拒绝/失败 → 诚实部分删除提示、记录保留、无横向溢出', async () => {
  const errorsBefore = pageErrors.length;
  await runPartialDeletionScenario({ tag: 'desktop', compact: false, viewport: { width: 1280, height: 900 } });
  assert.deepEqual(pageErrors.slice(errorsBefore), []);
});

test('R137 ASC-1 移动端 390×844：原生已永久删除但 Paseo 收尾取消/拒绝/失败 → 诚实部分删除提示、记录保留、无横向溢出', async () => {
  const errorsBefore = pageErrors.length;
  await runPartialDeletionScenario({ tag: 'mobile', compact: true, viewport: { width: 390, height: 844 } });
  assert.deepEqual(pageErrors.slice(errorsBefore), []);
});

// R137 r2 / R137-3: recovery lands AFTER the settings screen mounted. The
// controlled server subscription signal must trigger an op.status refresh on
// the SAME mounted screen, and unmount must fully release the subscription.
test('R137 r2 / R137-3 真实浏览器：恢复晚到经受控订阅同屏实时显示，卸载清理订阅且迟到事件无副作用', async () => {
  const errorsBefore = pageErrors.length;
  await resetAndMount(null);
  await page.waitForSelector('[data-testid="archived-session-content"]');
  const before = await fx(() => ({
    observers: window.fixture.recoveryObservers.size,
    subscribes: window.fixture.recoverySubscribes,
    unsubscribes: window.fixture.recoveryUnsubscribes,
    statusCalls: window.fixture.rpcCalls.filter((call) => call.name === 'archived-cleanup.op.status').length,
    banner: Boolean(document.querySelector('[data-testid="archived-cleanup-recovery"]')),
  }));
  assert.equal(before.observers, 1, 'mounted screen must hold exactly one controlled recovery subscription');
  assert.ok(before.subscribes >= 1);
  assert.equal(before.banner, false, 'no recovery banner before the server recovery lands');
  const recovery = {
    operationId: 'op-r2-browser-late',
    state: 'purging',
    interrupted: true,
    reconciledAt: '2026-12-27T10:05:00.000Z',
    startedAt: '2026-12-27T10:00:00.000Z',
    knownProgress: { processed: 1, total: 2, succeeded: 1, skipped: 0, failed: 0 },
    targets: [
      {
        agentId: 'browser-a1', provider: 'dsh', nativeSessionId: 'native-browser-a1',
        journalState: 'purging', journalOutcome: null, providerDeleted: false, paseoDeleted: false, partialDeletion: false,
        paseoRecordPresent: true, nativeInspection: 'clean', assessment: 'partial_deletion',
        detail: '原生数据已核实不在（上次清理可能已永久删除），Paseo 记录仍在；未自动删除，重试仅完成剩余收尾',
      },
    ],
    warnings: [],
  };
  await fx(({ recovery }) => {
    const snapshot = {
      id: recovery.operationId, kind: 'cleanup', status: 'interrupted', startedAt: recovery.startedAt, finishedAt: null,
      cancelRequested: false,
      progress: { phase: 'finalizing', processed: 1, total: 2, succeeded: 1, skipped: 0, failed: 0, detail: '上次清理被中断，已完成只读对账（不会自动删除）' },
      error: null, auditReport: null, repairReport: null, cleanupResults: null, cleanupSummary: null,
      agentIds: ['browser-a1'], archivedCleanupRecovery: recovery,
    };
    window.fixture.operations.set(snapshot.id, snapshot);
    window.fixture.emitRecovery({ type: 'recovery_available', operationId: snapshot.id });
  }, { recovery });
  await page.locator('[data-testid="archived-cleanup-recovery"]').waitFor({ state: 'visible' });
  const state = await fx(() => {
    const banner = document.querySelector('[data-testid="archived-cleanup-recovery"]');
    const target = document.querySelector('[data-testid="archived-cleanup-recovery-target-0"]');
    const r = banner.getBoundingClientRect();
    return {
      bannerLabel: banner.getAttribute('data-row-label'), bannerText: banner.textContent,
      targetLabel: target.getAttribute('data-row-label'), targetText: target.textContent,
      bannerRight: r.right, bannerHeight: r.height, viewportWidth: window.innerWidth,
      docScrollWidth: document.documentElement.scrollWidth,
      statusCalls: window.fixture.rpcCalls.filter((call) => call.name === 'archived-cleanup.op.status').length,
      observers: window.fixture.recoveryObservers.size,
      toastErrors: [...window.__toastErrors], toastShows: window.__toastShows.map((toast) => toast.message),
      cancelButtons: document.querySelectorAll('[data-testid="cleanup-operation-cancel"]').length,
    };
  });
  assert.equal(state.bannerLabel, '上次清理被中断（已处理 1 / 2 项）');
  assert.ok(state.bannerText.includes('只读恢复与对账'));
  assert.ok(state.bannerText.includes('不会自动删除'));
  assert.ok(state.targetLabel.includes('browser-a1') && state.targetLabel.includes('部分删除'));
  assert.ok(state.targetText.includes('原生数据已核实不在') && state.targetText.includes('重试仅完成剩余收尾'));
  assert.ok(state.statusCalls > before.statusCalls, 'subscription event must perform a controlled op.status refresh');
  assert.equal(state.observers, 1);
  assert.ok(state.bannerHeight > 0 && state.bannerRight <= state.viewportWidth + 1, 'recovery banner clipped');
  assert.ok(state.docScrollWidth <= state.viewportWidth, 'recovery banner horizontal overflow');
  assert.deepEqual(state.toastErrors, []);
  assert.deepEqual(state.toastShows, []);
  assert.equal(state.cancelButtons, 0, 'recovery is not a running task');
  await page.locator('[data-testid="archived-cleanup-recovery"]').scrollIntoViewIfNeeded();
  await snap('desktop-10-late-recovery.png');
  const callsBeforeUnmount = state.statusCalls;
  await fx(() => window.fixture.unmount());
  const afterUnmount = await fx(() => ({
    observers: window.fixture.recoveryObservers.size,
    unsubscribes: window.fixture.recoveryUnsubscribes,
    statusCalls: window.fixture.rpcCalls.filter((call) => call.name === 'archived-cleanup.op.status').length,
    toastErrors: [...window.__toastErrors],
  }));
  assert.equal(afterUnmount.observers, 0, 'unmount must remove the recovery subscription listener');
  assert.ok(afterUnmount.unsubscribes >= 1, 'unmount must run the subscription cleanup');
  // Racy late signal after unmount: no listeners remain and nothing may refresh/toast.
  await fx(({ recovery }) => window.fixture.emitRecovery({ type: 'recovery_available', operationId: recovery.operationId }), { recovery });
  await page.waitForTimeout(80);
  const afterLate = await fx(() => ({
    statusCalls: window.fixture.rpcCalls.filter((call) => call.name === 'archived-cleanup.op.status').length,
    toastErrors: [...window.__toastErrors],
  }));
  assert.equal(afterLate.statusCalls, callsBeforeUnmount, 'late event after unmount must not call op.status');
  assert.deepEqual(afterLate.toastErrors, []);
  assert.deepEqual(pageErrors.slice(errorsBefore), []);
});
