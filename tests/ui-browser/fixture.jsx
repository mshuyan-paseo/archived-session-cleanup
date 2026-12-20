/**
 * verify:ui fixture entry (dispatch 82-B1): mounts the REAL ArchivedCleanupScreen
 * inside the faithful 0.22.1 PageLayout shell. Bundled by verify-ui.mjs with
 * react-native / @getpaseo/plugin* aliased to ./browser-host.jsx.
 */
import React from 'react';
import { createRoot } from 'react-dom/client';
// Import through the SAME aliased module the plugin code uses, so the fixture
// and the plugin share one host-double instance (one window.fixture).
import { PageLayout, ThemeContext, CompactContext, lightTheme, controls } from 'browser-test-host';
import { ArchivedCleanupScreen } from '../../client/cleanup-screen.tsx';

const host = { id: 'host-test', label: '测试主机' };
let root = null;

controls.mount = ({ compact = false, theme = lightTheme } = {}) => {
  // Unmount the previous root FIRST so its polling timers and subscriptions
  // never leak into the next scenario.
  controls.unmount();
  // A FRESH container per mount: React 19 warns when createRoot() sees a node
  // that was already passed to createRoot() before, even after unmount().
  const container = document.createElement('div');
  container.style.height = '100%';
  document.getElementById('root').replaceChildren(container);
  root = createRoot(container);
  root.render(
    <ThemeContext.Provider value={theme}>
      <CompactContext.Provider value={compact}>
        <div style={{ height: '100%', display: 'flex', flexDirection: 'column' }}>
          <PageLayout title="归档清理" testID="settings-detail-scroll-body">
            <ArchivedCleanupScreen theme={theme} host={host} layout={{ compact, platform: 'web' }} />
          </PageLayout>
        </div>
      </CompactContext.Provider>
    </ThemeContext.Provider>,
  );
};
controls.unmount = () => {
  if (root) { root.unmount(); root = null; }
};
controls.remount = (options) => { controls.unmount(); controls.mount(options); };
