import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

/**
 * Start one headless browser for the verify:ui gate (dispatch 82-B1).
 *
 * Pattern reused from session-workbench/tests/launch-chromium.mjs (read-only
 * reference): a clean checkout installs only playwright-core (no bundled
 * browser, PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1), so prefer a locally present
 * bundled Chromium and fall back to the system Microsoft Edge headless.
 * `CA_BROWSER_CHANNEL` pins an explicit channel (for example `chrome`).
 *
 * Dispatch 220-A stage 2: Playwright on Windows can leave its temporary
 * `playwright-artifacts-*` / `playwright_chromiumdev_profile-*` directories
 * behind after the Edge child exits. Each launch therefore gets its own
 * private temp root (restored immediately after launch) and browser.close()
 * removes ONLY that root. Pre-existing/historical Playwright temp dirs are
 * never enumerated or deleted by this helper.
 */
async function launchWithPrivateTemp(launch) {
  const privateTemp = mkdtempSync(join(tmpdir(), 'paseo-verify-ui-'));
  const keys = ['TEMP', 'TMP', 'TMPDIR'];
  const previous = new Map(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) process.env[key] = privateTemp;
  let browser;
  try {
    browser = await launch();
  } finally {
    for (const key of keys) {
      const value = previous.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (!browser) {
      try { rmSync(privateTemp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); } catch { /* best effort */ }
    }
  }
  const originalClose = browser.close.bind(browser);
  browser.close = async (...args) => {
    try {
      return await originalClose(...args);
    } finally {
      try { rmSync(privateTemp, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 }); } catch { /* best effort */ }
    }
  };
  return browser;
}

export async function launchHeadlessChromium() {
  const channel = process.env.CA_BROWSER_CHANNEL?.trim();
  if (channel) return launchWithPrivateTemp(() => chromium.launch({ channel, headless: true }));
  try {
    return await launchWithPrivateTemp(() => chromium.launch({ headless: true }));
  } catch (error) {
    const reason = error instanceof Error ? error.message.split('\n')[0] : String(error);
    console.warn(`[verify:ui] bundled Chromium unavailable (${reason}); falling back to msedge`);
    return launchWithPrivateTemp(() => chromium.launch({ channel: 'msedge', headless: true }));
  }
}
