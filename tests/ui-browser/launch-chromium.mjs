import { chromium } from 'playwright-core';

/**
 * Start one headless browser for the verify:ui gate (dispatch 82-B1).
 *
 * Pattern reused from session-workbench/tests/launch-chromium.mjs (read-only
 * reference): a clean checkout installs only playwright-core (no bundled
 * browser, PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1), so prefer a locally present
 * bundled Chromium and fall back to the system Microsoft Edge headless.
 * `CA_BROWSER_CHANNEL` pins an explicit channel (for example `chrome`).
 */
export async function launchHeadlessChromium() {
  const channel = process.env.CA_BROWSER_CHANNEL?.trim();
  if (channel) return chromium.launch({ channel, headless: true });
  try {
    return await chromium.launch({ headless: true });
  } catch (error) {
    const reason = error instanceof Error ? error.message.split('\n')[0] : String(error);
    console.warn(`[verify:ui] bundled Chromium unavailable (${reason}); falling back to msedge`);
    return chromium.launch({ channel: 'msedge', headless: true });
  }
}