import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const RENDERER_SRC = resolve(THIS_DIR, '../src/renderer/src');
const STYLES_PATH = join(RENDERER_SRC, 'styles.css');

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function getCssRuleBodies(css: string, targetSelector: string): string[] {
  const cleaned = stripCssComments(css);
  const bodies: string[] = [];
  let i = 0;

  while (i < cleaned.length) {
    const openIdx = cleaned.indexOf('{', i);
    if (openIdx === -1) break;

    const selector = cleaned.slice(i, openIdx).trim();
    let depth = 1;
    let j = openIdx + 1;

    while (j < cleaned.length && depth > 0) {
      if (cleaned[j] === '{') depth += 1;
      else if (cleaned[j] === '}') depth -= 1;
      j += 1;
    }

    const body = cleaned.slice(openIdx + 1, j - 1);
    if (selector === targetSelector) {
      bodies.push(body);
    }
    i = j;
  }

  return bodies;
}

function listTsxFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listTsxFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.tsx')) {
      results.push(fullPath);
    }
  }
  return results;
}

/**
 * Scan forward from right after `<tagName` until the matching unescaped `>`
 * at JSX brace depth 0, respecting strings, template literals, and JS comments.
 */
function findOpeningTagEnd(source: string, afterTagName: number): number {
  let i = afterTagName;
  let braceDepth = 0;
  let quote: "'" | '"' | '`' | null = null;

  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];

    if (quote) {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      i += 1;
      continue;
    }

    if (braceDepth > 0) {
      if (ch === '/' && next === '/') {
        const nl = source.indexOf('\n', i + 2);
        i = nl === -1 ? source.length : nl + 1;
        continue;
      }
      if (ch === '/' && next === '*') {
        const end = source.indexOf('*/', i + 2);
        i = end === -1 ? source.length : end + 2;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === '`') {
        quote = ch;
        i += 1;
        continue;
      }
      if (ch === '{') braceDepth += 1;
      else if (ch === '}') braceDepth -= 1;
      i += 1;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === '{') {
      braceDepth += 1;
      i += 1;
      continue;
    }
    if (ch === '>') {
      return i;
    }
    i += 1;
  }

  return -1;
}

function getLineNumber(source: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (source[i] === '\n') line += 1;
  }
  return line;
}

interface JsxTagMatch {
  start: number;
  end: number;
  raw: string;
  selfClosing: boolean;
}

function findOpeningTags(source: string, tagName: string): JsxTagMatch[] {
  const tags: JsxTagMatch[] = [];
  const prefix = `<${tagName}`;
  let i = 0;

  while (i < source.length) {
    const idx = source.indexOf(prefix, i);
    if (idx === -1) break;

    const afterName = idx + prefix.length;
    const nextChar = source[afterName] ?? '';
    if (!/[\s/>]/.test(nextChar)) {
      i = afterName;
      continue;
    }

    const end = findOpeningTagEnd(source, afterName);
    if (end === -1) break;

    const raw = source.slice(idx, end + 1);
    const selfClosing = source.slice(idx, end).trimEnd().endsWith('/');
    tags.push({ start: idx, end, raw, selfClosing });
    i = end + 1;
  }

  return tags;
}

function extractInlineStyleAttr(openingTag: string): string | null {
  const match = /\bstyle\s*=\s*\{/.exec(openingTag);
  if (!match) return null;

  const start = match.index + match[0].length - 1;
  let depth = 0;
  let quote: "'" | '"' | '`' | null = null;

  for (let i = start; i < openingTag.length; i += 1) {
    const ch = openingTag[i];
    if (quote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return openingTag.slice(start, i + 1);
      }
    }
  }

  return null;
}

function findDirectChildButtons(source: string, divOpenEnd: number): number[] {
  const buttonOffsets: number[] = [];
  let depth = 0;
  let i = divOpenEnd + 1;

  while (i < source.length && depth >= 0) {
    const ch = source[i];
    const next = source[i + 1];

    // Skip JSX comments `{/* ... */}`
    if (ch === '{' && next === '/' && source[i + 2] === '*') {
      const end = source.indexOf('*/}', i + 3);
      i = end === -1 ? source.length : end + 3;
      continue;
    }

    if (ch === '<') {
      if (next === '/') {
        const closeEnd = source.indexOf('>', i + 2);
        if (closeEnd === -1) break;
        depth -= 1;
        i = closeEnd + 1;
        continue;
      }

      // Fragment `<>`
      if (next === '>') {
        depth += 1;
        i += 2;
        continue;
      }

      const nameMatch = /^<([A-Za-z][A-Za-z0-9_.:-]*)/.exec(source.slice(i));
      if (!nameMatch) {
        i += 1;
        continue;
      }

      const tagName = nameMatch[1];
      const tagEnd = findOpeningTagEnd(source, i + nameMatch[0].length);
      if (tagEnd === -1) break;

      const selfClosing = source.slice(i, tagEnd).trimEnd().endsWith('/');
      if (depth === 0 && tagName === 'button') {
        buttonOffsets.push(i);
      }
      if (!selfClosing) {
        depth += 1;
      }
      i = tagEnd + 1;
      continue;
    }

    i += 1;
  }

  return buttonOffsets;
}

const STRETCH_STYLE_PATTERNS = [
  /\bflex\s*:\s*['"]?1\b/,
  /\bflexGrow\s*:\s*['"]?1\b/,
  /\bwidth\s*:\s*['"]100%['"]/
];

describe('button layout guardrails', () => {
  const styles = readFileSync(STYLES_PATH, 'utf8');
  const tsxFiles = listTsxFiles(RENDERER_SRC);

  it('.btn uses intrinsic sizing without global align-self: flex-start', () => {
    const btnRules = getCssRuleBodies(styles, '.btn');
    expect(btnRules.length).toBeGreaterThan(0);

    const combined = btnRules.join('\n');
    expect(combined).toMatch(/\bflex\s*:\s*0\s+0\s+auto\b/);
    expect(combined).toMatch(/\bwidth\s*:\s*fit-content\b/);
    expect(combined).not.toMatch(/\balign-self\s*:\s*flex-start\b/);
  });

  it('.panel-tab uses flex: 0 0 auto instead of flex: 1 0 auto', () => {
    const tabRules = getCssRuleBodies(styles, '.panel-tab');
    expect(tabRules.length).toBeGreaterThan(0);

    const combined = tabRules.join('\n');
    expect(combined).toMatch(/\bflex\s*:\s*0\s+0\s+auto\b/);
    expect(combined).not.toMatch(/\bflex\s*:\s*1\s+0\s+auto\b/);
  });

  it('.panel-tabs and .panel-tab define top module menu bar styling', () => {
    const tabsRules = getCssRuleBodies(styles, '.panel-tabs');
    expect(tabsRules.length).toBeGreaterThan(0);
    const tabsCombined = tabsRules.join('\n');
    expect(tabsCombined).toMatch(/\bgap\s*:/);
    expect(tabsCombined).toMatch(/\bpadding\s*:/);
    expect(tabsCombined).toContain('background: var(--bg-menubar)');

    const tabRules = getCssRuleBodies(styles, '.panel-tab');
    expect(tabRules.length).toBeGreaterThan(0);
    const tabCombined = tabRules.join('\n');
    expect(tabCombined).toMatch(/\bborder-radius\s*:/);
    expect(tabCombined).toContain('border: 1px solid');

    const activeTabRules = getCssRuleBodies(styles, '.panel-tab.active');
    expect(activeTabRules.length).toBeGreaterThan(0);
    const activeTabCombined = activeTabRules.join('\n');
    expect(activeTabCombined).toContain('background: var(--bg-menutab-active)');
  });

  it('.mkt-footer-actions does not use justify-content: space-between', () => {
    const footerRules = getCssRuleBodies(styles, '.mkt-footer-actions');
    expect(footerRules.length).toBeGreaterThan(0);

    const combined = footerRules.join('\n');
    expect(combined).not.toMatch(/\bjustify-content\s*:\s*space-between\b/);
  });

  it('no <button> has width-stretching inline styles and no .grid-2 directly wraps <button>', () => {
    expect(tsxFiles.length).toBeGreaterThan(0);

    const violations: string[] = [];

    for (const file of tsxFiles) {
      const content = readFileSync(file, 'utf8');
      const rel = relative(RENDERER_SRC, file).replace(/\\/g, '/');

      for (const btn of findOpeningTags(content, 'button')) {
        const styleAttr = extractInlineStyleAttr(btn.raw);
        if (!styleAttr) continue;

        for (const pattern of STRETCH_STYLE_PATTERNS) {
          if (pattern.test(styleAttr)) {
            violations.push(
              `${rel}:${getLineNumber(content, btn.start)} <button> has stretching style: ${styleAttr.replace(/\s+/g, ' ')}`
            );
            break;
          }
        }
      }

      for (const div of findOpeningTags(content, 'div')) {
        if (div.selfClosing) continue;
        if (!/\bclassName\s*=\s*(?:"grid-2"|'grid-2'|\{\s*['"]grid-2['"]\s*\})/.test(div.raw)) {
          continue;
        }

        const directButtons = findDirectChildButtons(content, div.end);
        for (const btnOffset of directButtons) {
          violations.push(
            `${rel}:${getLineNumber(content, btnOffset)} <div className="grid-2"> directly wraps <button>`
          );
        }
      }
    }

    expect(violations).toEqual([]);
  });
});
