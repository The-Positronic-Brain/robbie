import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
// A desktop app should not ask the network for its typeface. The brand faces (§0.4) are
// bundled instead of linked from a CDN, so the window renders correctly with no connection
// and the strict CSP in tauri.conf.json needs no remote origins.
import '@fontsource-variable/inter';
import '@fontsource/ibm-plex-mono/400.css';
import '@fontsource/ibm-plex-mono/500.css';
import '@robbie-brain/ui/styles.css';
import './desktop.css';
import { HashRouter } from 'react-router-dom';
import { App } from './App';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {/* Hash routing: the WebView loads the bundle from a custom protocol, where history
        routing would break on reload. */}
    <HashRouter>
      <App />
    </HashRouter>
  </StrictMode>,
);
