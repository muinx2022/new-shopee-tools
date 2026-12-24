export type UiTheme = 'light' | 'dark';

export const UI_THEME_STORAGE_KEY = 'nst.ui.theme.v1';
export const DEFAULT_UI_THEME: UiTheme = 'light';

export function resolveUiTheme(stored?: string | null): UiTheme {
  return stored === 'dark' ? 'dark' : 'light';
}

export function readStoredUiTheme(storage?: Pick<Storage, 'getItem'> | null): UiTheme {
  try {
    return resolveUiTheme(storage?.getItem(UI_THEME_STORAGE_KEY));
  } catch {
    return DEFAULT_UI_THEME;
  }
}

export function persistUiTheme(
  theme: UiTheme,
  storage?: Pick<Storage, 'setItem'> | null
): void {
  try {
    storage?.setItem(UI_THEME_STORAGE_KEY, theme);
  } catch {
    // ignore storage errors
  }
}

export function applyUiThemeToDocument(
  theme: UiTheme,
  doc?: Pick<Document, 'documentElement'> | null
): void {
  if (!doc?.documentElement) return;
  doc.documentElement.dataset.theme = theme;
  doc.documentElement.style.colorScheme = theme;
}
