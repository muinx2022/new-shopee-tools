import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { BrowserWindowApp } from './BrowserWindowApp';
import { applyUiThemeToDocument, readStoredUiTheme } from './theme';
import './styles.css';

interface ErrorBoundaryState {
  error: Error | null;
}

class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error('[UI ErrorBoundary]', error, info.componentStack);
  }

  render(): React.ReactNode {
    if (this.state.error) {
      return (
        <div
          style={{
            minHeight: '100vh',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 24,
            background: 'var(--bg-app, #111827)',
            color: 'var(--text-primary, #f9fafb)'
          }}
        >
          <div
            className="card"
            role="alert"
            style={{
              maxWidth: 520,
              width: '100%',
              padding: 20,
              borderRadius: 10,
              border: '1px solid var(--border, #374151)',
              background: 'var(--bg-panel, #1f2937)',
              display: 'flex',
              flexDirection: 'column',
              gap: 12
            }}
          >
            <h2 style={{ margin: 0, fontSize: 16, color: 'var(--fg-danger, #f87171)' }}>
              Giao diện gặp lỗi ngoài ý muốn
            </h2>
            <p style={{ margin: 0, fontSize: 13, wordBreak: 'break-word' }}>
              {this.state.error.message || 'Không rõ chi tiết lỗi.'}
            </p>
            <div>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => window.location.reload()}
              >
                Tải lại giao diện
              </button>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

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
    <ErrorBoundary>
      {isBrowserWindow ? <BrowserWindowApp /> : <App />}
    </ErrorBoundary>
  </React.StrictMode>
);
