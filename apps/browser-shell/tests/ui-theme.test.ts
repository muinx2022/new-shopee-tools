import { describe, expect, it } from 'vitest';
import {
  applyUiThemeToDocument,
  DEFAULT_UI_THEME,
  persistUiTheme,
  readStoredUiTheme,
  resolveUiTheme,
  UI_THEME_STORAGE_KEY
} from '../src/renderer/src/theme';

describe('ui theme helpers', () => {
  it('resolveUiTheme defaults to light and only returns dark for exact "dark"', () => {
    expect(DEFAULT_UI_THEME).toBe('light');
    expect(resolveUiTheme(undefined)).toBe('light');
    expect(resolveUiTheme(null)).toBe('light');
    expect(resolveUiTheme('')).toBe('light');
    expect(resolveUiTheme('system')).toBe('light');
    expect(resolveUiTheme('DARK')).toBe('light');
    expect(resolveUiTheme('light')).toBe('light');
    expect(resolveUiTheme('dark')).toBe('dark');
  });

  it('readStoredUiTheme and persistUiTheme handle normal storage', () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      }
    };

    expect(readStoredUiTheme(storage)).toBe('light');

    persistUiTheme('dark', storage);
    expect(store.get(UI_THEME_STORAGE_KEY)).toBe('dark');
    expect(readStoredUiTheme(storage)).toBe('dark');

    persistUiTheme('light', storage);
    expect(store.get(UI_THEME_STORAGE_KEY)).toBe('light');
    expect(readStoredUiTheme(storage)).toBe('light');
  });

  it('readStoredUiTheme and persistUiTheme safely handle throwing or null storage', () => {
    const throwingStorage = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('quota exceeded');
      }
    };

    expect(readStoredUiTheme(throwingStorage)).toBe('light');
    expect(readStoredUiTheme(null)).toBe('light');
    expect(() => persistUiTheme('dark', throwingStorage)).not.toThrow();
    expect(() => persistUiTheme('dark', null)).not.toThrow();
  });

  it('applyUiThemeToDocument updates dataset.theme and style.colorScheme', () => {
    const doc = {
      documentElement: {
        dataset: {} as DOMStringMap,
        style: { colorScheme: '' } as CSSStyleDeclaration
      } as HTMLElement
    };

    applyUiThemeToDocument('dark', doc);
    expect(doc.documentElement.dataset.theme).toBe('dark');
    expect(doc.documentElement.style.colorScheme).toBe('dark');

    applyUiThemeToDocument('light', doc);
    expect(doc.documentElement.dataset.theme).toBe('light');
    expect(doc.documentElement.style.colorScheme).toBe('light');

    expect(() => applyUiThemeToDocument('light', null)).not.toThrow();
  });
});
