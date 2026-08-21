// Renders whatever this module registers, with zero mff-core checkout
// present. Calls the module's REAL frontend/index.js register() (never a
// copy of it, reached via the ./module-frontend symlink -> ../../frontend)
// against the mock coreApi, then renders every dashboard tab and menu page
// it finds, each under its own heading - good enough for visual/manual dev,
// this isn't trying to reproduce Dashboard.js's tab bar or the sidebar's
// real chrome.
import React from 'react';
import mockCoreApi, { getDashboardTabs, getMenuPages } from './mockCoreApi.frontend';
import { register } from './module-frontend';

register(mockCoreApi);

function AppDev() {
  const tabs = getDashboardTabs();
  const pages = getMenuPages();
  const entries = [
    ...tabs.map((entry) => ({ ...entry, via: 'registerDashboardTab' })),
    ...pages.map((entry) => ({ ...entry, via: 'registerMenuPage' }))
  ];

  return (
    <div style={{ fontFamily: 'sans-serif', maxWidth: 900, margin: '40px auto', padding: '0 20px' }}>
      <header style={{ borderBottom: '2px solid #007bff', paddingBottom: 12, marginBottom: 24 }}>
        <h1 style={{ margin: 0, fontSize: 20 }}>Module — dev harness</h1>
        <p style={{ margin: '4px 0 0', color: '#666', fontSize: 13 }}>
          No mff-core checkout present. Logged in as devuser (roles: developer, from mockCoreApi.frontend.js).
        </p>
      </header>
      {entries.length > 0 ? (
        entries.map((entry) => (
          <section key={`${entry.via}:${entry.key}`} style={{ marginBottom: 32 }}>
            <h2 style={{ fontSize: 15, color: '#333', marginBottom: 8 }}>
              {entry.label} <span style={{ fontWeight: 400, color: '#999' }}>({entry.via})</span>
            </h2>
            <entry.component />
          </section>
        ))
      ) : (
        <p style={{ color: '#999' }}>
          Nothing registered yet — call coreApi.registerDashboardTab or coreApi.registerMenuPage
          from frontend/index.js's register().
        </p>
      )}
    </div>
  );
}

export default AppDev;
