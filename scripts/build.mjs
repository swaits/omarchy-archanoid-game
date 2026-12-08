#!/usr/bin/env node
// Zero-dependency builder: inlines styles.css and bundles src/*.js (in topological DAG order)
// into a self-contained, file://-safe index.html.
// Usage:
//   node scripts/build.mjs          Build index.html in place
//   node scripts/build.mjs --check  Verify index.html matches built output byte-for-byte

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const checkOnly = process.argv.includes('--check');

const MODULES = [
  'src/config.js',
  'src/stages.js',
  'src/audio.js',
  'src/physics.js',
  'src/input.js',
  'src/vfx.js',
  'src/render.js',
  'src/main.js',
];

const STYLE_START = '<!-- build:styles -->';
const STYLE_END = '<!-- /build:styles -->';
const SCRIPT_START = '<!-- build:script -->';
const SCRIPT_END = '<!-- /build:script -->';

function assertAllSrcModulesListed() {
  const actual = fs.readdirSync(path.join(root, 'src'))
    .filter(f => f.endsWith('.js'))
    .map(f => `src/${f}`)
    .sort();
  const listed = [...MODULES].sort();
  if (actual.length !== listed.length || actual.some((f, i) => f !== listed[i])) {
    throw new Error(`MODULES list in scripts/build.mjs does not match src/*.js.\n  listed: ${listed.join(', ')}\n  actual: ${actual.join(', ')}`);
  }
}

function transformModule(relPath, source, seen) {
  const normalized = source.replace(/\r\n/g, '\n');

  // Strip static named imports and verify strict topological DAG ordering.
  const withoutImports = normalized.replace(
    /^import\s+([\s\S]*?)\s+from\s+['"]([^'"]+)['"];?\n?/gm,
    (match, clause, spec) => {
      if (!spec.startsWith('./') || !spec.endsWith('.js')) {
        throw new Error(`${relPath}: unsupported external import "${spec}"`);
      }
      const target = `src/${spec.slice(2)}`;
      if (!seen.has(target)) {
        throw new Error(`${relPath}: import "${spec}" must appear earlier in MODULES`);
      }
      if (!/^\{[\s\S]*\}$/.test(clause.trim()) || /\bas\b/.test(clause)) {
        throw new Error(`${relPath}: unsupported import clause "${clause.trim()}" (use unaliased named imports)`);
      }
      return '';
    },
  );

  // Strip top-level `export ` keyword from declarations.
  const withoutExports = withoutImports.replace(
    /^export\s+(?=(?:const|let|var|function|class)\b)/gm,
    '',
  );

  // Reject any leftover top-level import/export syntax rather than silently misbundling.
  if (/^\s*(?:import|export)\b/m.test(withoutExports)) {
    const offending = withoutExports.match(/^\s*(?:import|export)\b.*/m)?.[0] ?? '';
    throw new Error(`${relPath}: unsupported import/export statement: ${offending}`);
  }

  return `// ---- ${relPath} ----\n${withoutExports.trim()}\n`;
}

function buildBundle() {
  assertAllSrcModulesListed();

  const seen = new Set();
  const chunks = [];
  for (const relPath of MODULES) {
    const src = fs.readFileSync(path.join(root, relPath), 'utf8');
    chunks.push(transformModule(relPath, src, seen));
    seen.add(relPath);
  }

  const body = chunks.join('\n');
  if (/<\/script/i.test(body)) {
    throw new Error('Bundled JavaScript contains "</script" which would prematurely close the inline script tag');
  }
  if (!body.includes("const NAME = 'archanoid';")) {
    throw new Error("Bundled JavaScript must preserve \"const NAME = 'archanoid';\" verbatim");
  }

  const wrapped = `(() => {\n'use strict';\n\n${body}})();`;

  // Syntax & duplicate-identifier verification via Node's V8 parser.
  new vm.Script(wrapped, { filename: 'index.html' });

  return wrapped;
}

function replaceBlock(html, startMarker, endMarker, fallbackRegex, replacement, label) {
  const s = html.indexOf(startMarker);
  const e = html.indexOf(endMarker);
  if (s !== -1 && e !== -1 && e > s) {
    return `${html.slice(0, s)}${startMarker}\n${replacement}\n${endMarker}${html.slice(e + endMarker.length)}`;
  }
  if (fallbackRegex.test(html)) {
    return html.replace(fallbackRegex, () => `${startMarker}\n${replacement}\n${endMarker}`);
  }
  throw new Error(`Could not locate ${label} placeholder or build markers in index.html`);
}

function buildHtml() {
  const indexPath = path.join(root, 'index.html');
  const cssPath = path.join(root, 'styles.css');

  const html = fs.readFileSync(indexPath, 'utf8').replace(/\r\n/g, '\n');
  const css = fs.readFileSync(cssPath, 'utf8').replace(/\r\n/g, '\n').trimEnd();
  if (/<\/style/i.test(css)) {
    throw new Error('styles.css contains "</style" which would prematurely close the inline style tag');
  }

  const bundledJs = buildBundle();

  let out = replaceBlock(
    html,
    STYLE_START,
    STYLE_END,
    /<link\s+rel="stylesheet"\s+href="\.\/styles\.css"\s*\/?>/,
    `<style>\n${css}\n</style>`,
    'styles',
  );
  out = replaceBlock(
    out,
    SCRIPT_START,
    SCRIPT_END,
    /<script\s+type="module"\s+src="\.\/src\/main\.js"\s*><\/script>/,
    `<script>\n${bundledJs}\n</script>`,
    'script',
  );

  // Sanity: sole external script tag must be ../three.min.js (Omarchy Game Vibes convention).
  const externalScripts = [...out.matchAll(/<script\b[^>]*\bsrc="([^"]+)"[^>]*>/gi)].map(m => m[1]);
  if (externalScripts.length !== 1 || externalScripts[0] !== '../three.min.js') {
    throw new Error(`Expected sole external script "../three.min.js", found: ${JSON.stringify(externalScripts)}`);
  }

  return { indexPath, current: html, built: out };
}

const { indexPath, current, built } = buildHtml();

if (checkOnly) {
  if (current === built) {
    console.log('OK: index.html is up to date with styles.css and src/*.js');
    process.exit(0);
  }
  console.error('ERROR: index.html is out of date. Run: node scripts/build.mjs');
  process.exit(1);
}

fs.writeFileSync(indexPath, built, 'utf8');
console.log(`Built index.html (${built.length.toLocaleString()} bytes, ${MODULES.length} modules + styles.css inlined)`);
