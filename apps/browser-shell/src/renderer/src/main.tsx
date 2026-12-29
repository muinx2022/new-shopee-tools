import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { BrowserWindowApp } from './BrowserWindowApp';
import { applyUiThemeToDocument, readStoredUiTheme } from './theme';
import './styles.css';

let storage: Storage | null = null;
try {
  storage = window.localStorage;
} catch {
  storage = null;
}
applyUiThemeToDocument(readStoredUiTheme(storage), document);

const container = document.getElementById('root');
if (!container) {
  throw new Error('Root container not found');
}

const isBrowserWindow =
  new URLSearchParams(window.location.search).get('window') === 'browser';

createRoot(container).render(
  <React.StrictMode>
    {isBrowserWindow ? <BrowserWindowApp /> : <App />}
  </React.StrictMode>
);
