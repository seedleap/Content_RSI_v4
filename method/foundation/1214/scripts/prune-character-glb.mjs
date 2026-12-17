import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, lstatSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';

const GLB_MAGIC = 0x46546c67; // 'glTF'
const GLB_VERSION = 2;
const CHUNK_JSON = 0x4e4f534a; // 'JSON'
const CHUNK_BIN = 0x004e4942; // 'BIN\0'

// TODO(feed-shared-glb): Once the official unified default character GLB is finalized across
// Feed games, load it from a versioned shared CDN URL with local fallback for cross-game HTTP
// cache reuse instead of shipping duplicate per-game character bundles.
const DEFAULT_CHARACTER_REL_PATH = 'characters/quaternius-casual2-male.glb';
const JS_TS_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const TOP_LEVEL_SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'public', 'checks', 'backend', 'patches', '.agents',
  '.loopit', '.loopit-inputs', 'types',
]);
const BUILD_TOOL_SCRIPTS = new Set([
  'scripts/prune-character-glb.mjs',
  'scripts/build-game.mjs',
  'scripts/babylon-vendors.mjs',
  'scripts/babylon-package-digest.mjs',
  'scripts/babylon-core-cdn-map.json',
  'scripts/isolate-classic-entry.mjs', 'scripts/capability-sidecar.mjs',
  'scripts/tsc_diagnostics.mjs',
]);
const ROOT_CONFIG_SKIP_FILES = new Set([
  'package.json', 'pnpm-lock.yaml', 'tsconfig.json', 'tsconfig.app.json', 'tsconfig.node.json',
  'assets_declaration.json', 'assets_manifest.json', 'vite.config.ts', 'vite.config.js',
  'eslint.config.js', 'eslint.config.mjs', 'tailwind.config.js', 'postcss.config.js',
]);
const TEST_FILE_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/i;

const ALLOWED_GLTF_TOP_LEVEL_KEYS = new Set([
  'asset', 'scene', 'scenes', 'nodes', 'cameras', 'materials', 'meshes',
  'skins', 'textures', 'images', 'samplers', 'animations', 'accessors',
  'bufferViews', 'buffers',
]);

// Only destructuring `scene` and `animations` from a GLTF result is proven free of alternate
// accessors such as `parser.getDependency('animation', idx)` or `userData`.
const ALLOWED_GLTF_RESULT_BINDINGS = new Set(['scene', 'animations']);

const COMPONENT_BYTE_SIZES = new Map([
  [5120, 1], // BYTE
  [5121, 1], // UNSIGNED_BYTE
  [5122, 2], // SHORT
  [5123, 2], // UNSIGNED_SHORT
  [5125, 4], // UNSIGNED_INT
  [5126, 4], // FLOAT
]);

const ACCESSOR_TYPE_COMPONENTS = new Map([
  ['SCALAR', 1],
  ['VEC2', 2],
  ['VEC3', 3],
  ['VEC4', 4],
  ['MAT2', 4],
  ['MAT3', 9],
  ['MAT4', 16],
]);

const GLTF_LOADER_METHODS = new Set(['parseAsync', 'loadAsync', 'load', 'useGLTF']);
const THREE_GLTF_LOADER_SPECIFIERS = new Set([
  'three/addons/loaders/GLTFLoader.js',
  'three/examples/jsm/loaders/GLTFLoader.js',
]);

const pad4 = (n) => (n + 3) & ~3;

function loadTypeScript(rootDir) {
  const candidates = [];
  if (rootDir) candidates.push(join(resolve(rootDir), 'package.json'));
  candidates.push(import.meta.url);
  for (const anchor of candidates) {
    try {
      const req = createRequire(anchor);
      const ts = req('typescript');
      if (ts && typeof ts.createSourceFile === 'function') return ts;
    } catch {
      // Try next resolution anchor.
    }
  }
  return null;
}

function scriptKindForExt(ts, ext) {
  switch (ext) {
    case '.tsx': return ts.ScriptKind.TSX;
    case '.jsx': return ts.ScriptKind.JSX;
    case '.ts':
    case '.mts':
    case '.cts': return ts.ScriptKind.TS;
    default: return ts.ScriptKind.JS;
  }
}

function isSameOrInside(child, parent) {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && rel !== '..' && !rel.startsWith(sep));
}

function sameFileIdentity(statA, statB) {
  return Boolean(statA && statB && statA.dev === statB.dev && statA.ino === statB.ino);
}

function hasSymlinkBetween(rootDir, targetPath) {
  const resolvedRoot = resolve(rootDir);
  const resolvedTarget = resolve(targetPath);
  const rel = relative(resolvedRoot, resolvedTarget);
  if (rel.startsWith('..') || rel === '') return true;
  const parts = rel.split(sep).filter(Boolean);
  let cursor = resolvedRoot;
  try {
    if (lstatSync(cursor).isSymbolicLink()) return true;
    for (const part of parts) {
      cursor = join(cursor, part);
      if (lstatSync(cursor).isSymbolicLink()) return true;
    }
  } catch {
    return true;
  }
  return false;
}

/**
 * Verify that `targetPath` and none of its ancestors share a filesystem `(dev, ino)` identity
 * with `publicDir` or `publicTarget`. Defends against case-insensitive filesystems (e.g. macOS
 * APFS `public` vs `PUBLIC`), hard links, and overlapping build output configurations.
 */
function overlapsPublicByInode(resolvedOut, targetPath, resolvedPublic, characterRelPath) {
  let publicDirStat = null;
  let publicFileStat = null;
  try { publicDirStat = statSync(resolvedPublic); } catch { /* publicDir absent */ }
  try { publicFileStat = statSync(join(resolvedPublic, characterRelPath)); } catch { /* source GLB absent */ }
  if (!publicDirStat && !publicFileStat) return false;

  try {
    const targetStat = statSync(targetPath);
    if (publicFileStat && sameFileIdentity(targetStat, publicFileStat)) return true;
    if (publicDirStat) {
      let cur = resolve(targetPath);
      while (true) {
        const st = statSync(cur);
        if (sameFileIdentity(st, publicDirStat)) return true;
        const parent = dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
    }
  } catch {
    return true;
  }
  return false;
}

const INLINE_SCRIPT_FORBIDDEN_ALWAYS = new Set([
  'animations', 'GLTFLoader', 'eval', 'Function', 'XMLHttpRequest', 'Worker', 'SharedWorker',
]);
const INLINE_SCRIPT_FORBIDDEN_USER = new Set([
  'fetch', 'arrayBuffer', 'ArrayBuffer', 'Blob', 'createElement', 'atob', 'Reflect', 'Proxy',
  'prototype', '__proto__', 'defineProperty', 'setPrototypeOf',
]);
// Exact SHA-256 digests of trusted Loopit `template/loopit-bootstrap-loader.html` revisions
// (origin/main and PR #200 parallel-bootstrap revision). Any local modification to the bootstrap
// template fails open instead of exempting itself.
const TRUSTED_BOOTSTRAP_TEMPLATE_SHA256S = new Set([
  'a81da9ab95859a792a96c8a1586e37e1f3f93667e49c9eb6d0946b14bc5f816b',
  'c93fd0df4bb11ed7cefb0997aa653c82443bb24c3fc2a3d781f0e04950f5494e',
]);
const HTML_UNSUPPORTED_RAWTEXT_TAGS = new Set([
  'noscript', 'iframe', 'xmp', 'noembed', 'noframes', 'plaintext',
]);
const HTML_URL_ATTRS = new Set([
  'href', 'src', 'action', 'formaction', 'data', 'srcdoc', 'xlink:href', 'poster', 'cite', 'background',
]);
const SAFE_BUNDLER_VIRTUAL_MODULES = new Set([
  '\0vite/modulepreload-polyfill.js',
  '\0vite/preload-helper.js',
  '\0commonjsHelpers.js',
  '\0rollupPluginBabelHelpers.js',
  '\0@vite/env',
]);
const READ_ONLY_PROMISE_STATIC_METHODS = new Set([
  'all', 'allSettled', 'any', 'race', 'reject', 'resolve', 'withResolvers',
]);

function decodeHtmlEntities(value) {
  return value
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#(\d+);?/g, (_, dec) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&(colon|tab|newline|amp|lt|gt|quot|apos);/gi, (m, name) => {
      switch (name.toLowerCase()) {
        case 'colon': return ':';
        case 'tab': return '\t';
        case 'newline': return '\n';
        case 'amp': return '&';
        case 'lt': return '<';
        case 'gt': return '>';
        case 'quot': return '"';
        case 'apos': return "'";
        default: return m;
      }
    });
}

/**
 * Fail-open HTML `<script>` scanner (handles quoted `>` inside attributes, `data-src` vs `src`,
 * whitespace in `</script >`, HTML comments `<!-- ... -->`, inline `on*` event handler attributes,
 * `javascript:` URLs, and rejects rawtext containers like `<noscript>` / `<iframe>`).
 */
function parseHtmlScripts(html) {
  const scripts = [];
  let i = 0;
  const n = html.length;
  const isSpace = (ch) => ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
  const isTagNameEnd = (ch) => isSpace(ch) || ch === '>' || ch === '/';

  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt === -1) break;

    if (html.startsWith('<!--', lt)) {
      const endComment = html.indexOf('-->', lt + 4);
      if (endComment === -1) return { ok: false, reason: 'unclosed-html-comment' };
      i = endComment + 3;
      continue;
    }
    if (html[lt + 1] === '!' || html[lt + 1] === '?') {
      const gt = html.indexOf('>', lt + 2);
      if (gt === -1) return { ok: false, reason: 'unclosed-html-declaration' };
      i = gt + 1;
      continue;
    }
    if (html[lt + 1] === '/') {
      const gt = html.indexOf('>', lt + 2);
      if (gt === -1) return { ok: false, reason: 'unclosed-html-closing-tag' };
      i = gt + 1;
      continue;
    }

    let pos = lt + 1;
    let nameEnd = pos;
    while (nameEnd < n && !isTagNameEnd(html[nameEnd])) nameEnd++;
    const tagName = html.slice(pos, nameEnd).toLowerCase();
    if (!tagName || !/^[a-z]/.test(tagName)) {
      i = lt + 1;
      continue;
    }
    if (HTML_UNSUPPORTED_RAWTEXT_TAGS.has(tagName)) {
      return { ok: false, reason: `unsupported-html-tag:${tagName}` };
    }
    pos = nameEnd;

    const attrs = new Map();
    let tagClosed = false;
    while (pos < n) {
      while (pos < n && isSpace(html[pos])) pos++;
      if (pos >= n) break;
      if (html[pos] === '>') {
        pos++;
        tagClosed = true;
        break;
      }
      if (html[pos] === '/') {
        pos++;
        continue;
      }
      const attrStart = pos;
      while (pos < n && !isSpace(html[pos]) && html[pos] !== '=' && html[pos] !== '>' && html[pos] !== '/') {
        pos++;
      }
      const attrName = html.slice(attrStart, pos).toLowerCase();
      let attrValue = '';
      while (pos < n && isSpace(html[pos])) pos++;
      if (pos < n && html[pos] === '=') {
        pos++;
        while (pos < n && isSpace(html[pos])) pos++;
        if (pos < n && (html[pos] === '"' || html[pos] === "'")) {
          const quote = html[pos++];
          const valStart = pos;
          const endQuote = html.indexOf(quote, pos);
          if (endQuote === -1) return { ok: false, reason: 'unclosed-html-attr-quote' };
          attrValue = html.slice(valStart, endQuote);
          pos = endQuote + 1;
        } else {
          const valStart = pos;
          while (pos < n && !isSpace(html[pos]) && html[pos] !== '>') pos++;
          attrValue = html.slice(valStart, pos);
        }
      }
      if (attrName) {
        if (/^on[a-z]+$/.test(attrName)) {
          return { ok: false, reason: `html-inline-event-handler:${attrName}` };
        }
        if (HTML_URL_ATTRS.has(attrName) && (/&#|&colon;/i.test(attrValue))) {
          return { ok: false, reason: `html-encoded-url:${attrName}` };
        }
        const compactRaw = attrValue.replace(/[\x00-\x20]+/g, '').toLowerCase();
        const compactDecoded = decodeHtmlEntities(attrValue).replace(/[\x00-\x20]+/g, '').toLowerCase();
        for (const candidateVal of [compactRaw, compactDecoded]) {
          if (candidateVal.startsWith('javascript:') || candidateVal.startsWith('vbscript:') ||
              candidateVal.startsWith('data:text/html')) {
            return { ok: false, reason: `html-javascript-url:${attrName}` };
          }
        }
        if (!attrs.has(attrName)) attrs.set(attrName, attrValue);
      }
    }
    if (!tagClosed) return { ok: false, reason: 'unclosed-html-tag' };

    if (tagName === 'style' || tagName === 'textarea' || tagName === 'title') {
      const closeRe = new RegExp(`</${tagName}(?=[\\t\\n\\f\\r />])[^>]*>`, 'i');
      const rest = html.slice(pos);
      const m = closeRe.exec(rest);
      if (!m) return { ok: false, reason: `unclosed-html-${tagName}-tag` };
      i = pos + m.index + m[0].length;
      continue;
    }

    if (tagName !== 'script') {
      i = pos;
      continue;
    }

    const closeRe = /<\/script(?=[\t\n\f\r />])[^>]*>/i;
    const rest = html.slice(pos);
    const closeMatch = closeRe.exec(rest);
    if (!closeMatch) {
      return { ok: false, reason: 'unclosed-html-script-tag' };
    }
    scripts.push({ attrs, body: rest.slice(0, closeMatch.index) });
    i = pos + closeMatch.index + closeMatch[0].length;
  }

  return { ok: true, scripts };
}

function inspectInlineScriptWithAst(ts, scriptBody, modelFileName, { allowBootstrapFetch = false } = {}) {
  const sf = ts.createSourceFile('inline.js', scriptBody, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  if (sf.parseDiagnostics && sf.parseDiagnostics.length > 0) return { ok: false, reason: 'inline-script-parse-error' };
  let unsafeReason = null;
  function visit(node) {
    if (unsafeReason) return;
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      if (node.text.includes(modelFileName) || node.text === 'animations') {
        unsafeReason = 'inline-script-references-model-or-animations';
        return;
      }
    } else if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      if (node.text.includes(modelFileName) || node.text.includes('animations')) {
        unsafeReason = 'inline-script-references-model-or-animations';
        return;
      }
    } else if (ts.isIdentifier(node)) {
      if (INLINE_SCRIPT_FORBIDDEN_ALWAYS.has(node.text) ||
          (!allowBootstrapFetch && INLINE_SCRIPT_FORBIDDEN_USER.has(node.text))) {
        unsafeReason = `inline-script-uses-${node.text}`;
        return;
      }
    } else if (node.kind === ts.SyntaxKind.ImportKeyword) {
      unsafeReason = 'inline-script-uses-import';
      return;
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return unsafeReason ? { ok: false, reason: unsafeReason } : { ok: true };
}

/**
 * Build an exact full-body matcher for the Loopit bootstrap script stamped into built HTML from
 * `<rootDir>/loopit-bootstrap-loader.html`. The template file MUST match a pinned trusted SHA-256
 * digest so local template edits cannot exempt arbitrary injected scripts, and only the build-time
 * placeholders may vary in the stamped output.
 */
function buildInjectedBootstrapMatcher(ts, rootDir, modelFileName) {
  const loaderPath = join(resolve(rootDir), 'loopit-bootstrap-loader.html');
  let raw;
  try {
    raw = readFileSync(loaderPath, 'utf8');
  } catch {
    return null;
  }
  const digest = createHash('sha256').update(raw, 'utf8').digest('hex');
  if (!TRUSTED_BOOTSTRAP_TEMPLATE_SHA256S.has(digest)) return null;

  const parsed = parseHtmlScripts(raw);
  if (!parsed.ok || parsed.scripts.length !== 1) return null;
  const templateBody = parsed.scripts[0].body.trim();
  if (!templateBody || !templateBody.includes('__LP_RUNTIME_MODE__')) return null;

  const probeBody = templateBody
    .replace(/__LP_RUNTIME_MODE__/g, 'external')
    .replace(/__LP_FALLBACK_RUNTIME_URL__/g, 'https://example.invalid/runtime.js')
    .replace(/__LP_DEFAULT_CHANNEL__/g, 'stable')
    .replace(/__LP_MANIFEST_URL__/g, 'https://example.invalid/manifest.json');
  const astCheck = inspectInlineScriptWithAst(ts, probeBody, modelFileName, { allowBootstrapFetch: true });
  if (!astCheck.ok) return null;

  const placeholderPatterns = new Map([
    ['__LP_RUNTIME_MODE__', /(?:external|embedded)/y],
    ['__LP_FALLBACK_RUNTIME_URL__', /(?:https?:\/\/|\.?\/)[^\s"'<>\\]+/y],
    ['__LP_DEFAULT_CHANNEL__', /[a-zA-Z0-9_-]{1,64}/y],
    ['__LP_MANIFEST_URL__', /(?:(?:https?:\/\/|\.?\/)[^\s"'<>\\]+)?/y],
  ]);
  const parts = templateBody.split(
    /(__LP_RUNTIME_MODE__|__LP_FALLBACK_RUNTIME_URL__|__LP_DEFAULT_CHANNEL__|__LP_MANIFEST_URL__)/g,
  );
  return {
    test(candidate) {
      if (typeof candidate !== 'string') return false;
      let cursor = 0;
      for (const part of parts) {
        if (!part) continue;
        const placeholderRe = placeholderPatterns.get(part);
        if (placeholderRe) {
          placeholderRe.lastIndex = cursor;
          const m = placeholderRe.exec(candidate);
          if (!m) return false;
          cursor = placeholderRe.lastIndex;
        } else {
          if (!candidate.startsWith(part, cursor)) return false;
          cursor += part.length;
        }
      }
      return cursor === candidate.length;
    },
  };
}

function isAllowedExternalScript(attrs, src, isBundledHtml) {
  if (src.includes('&') || src.includes('..')) return false;
  if (isBundledHtml) {
    if (attrs.get('data-lp-vendor') === 'cdn' && /^https:\/\/[a-zA-Z0-9._/@:-]+$/i.test(src)) return true;
    return /^(?:\.?\/)?assets\/[a-zA-Z0-9._/@-]+$/.test(src);
  }
  return /^(?:\.?\/)?src\/[a-zA-Z0-9._/@-]+$/.test(src);
}

/**
 * Check HTML files and static scripts in `publicDir`. Scans `<script>` tags with fail-open rules,
 * restricts `<script type>` strictly to empty or `module` (so entity-encoded types or importmaps
 * never bypass inspection), verifies executable inline scripts with the TypeScript AST (exempting
 * ONLY a SHA-256-verified Loopit bootstrap script in emitted bundle HTML), and fails open if any
 * JS/HTML file exists in `publicDir`.
 */
function checkHtmlAndPublicScripts(ts, rootDir, publicDir, outDir, modelFileName, htmlContents = []) {
  const resolvedRoot = resolve(rootDir);
  const bootstrapMatcher = buildInjectedBootstrapMatcher(ts, resolvedRoot, modelFileName);

  const checkHtmlText = (content, label, isBundledHtml) => {
    if (content.includes(modelFileName)) {
      return { ok: false, reason: `model-referenced-in-html:${label}` };
    }
    const parsed = parseHtmlScripts(content);
    if (!parsed.ok) {
      return { ok: false, reason: `${parsed.reason}:${label}` };
    }
    for (const { attrs, body } of parsed.scripts) {
      if (attrs.has('type')) {
        const rawType = (attrs.get('type') ?? '').trim().toLowerCase();
        if (rawType !== '' && rawType !== 'module') {
          return { ok: false, reason: `unsupported-html-script-type:${label}` };
        }
      }
      const src = (attrs.get('src') ?? '').trim();
      if (src) {
        if (!isAllowedExternalScript(attrs, src, isBundledHtml)) {
          return { ok: false, reason: `external-html-script:${label}` };
        }
        continue;
      }
      const trimmed = body.trim();
      if (!trimmed) continue;
      if (isBundledHtml && bootstrapMatcher && bootstrapMatcher.test(trimmed)) {
        continue;
      }
      if (trimmed.includes('<!--')) {
        return { ok: false, reason: `html-script-comment-open:${label}` };
      }
      const check = inspectInlineScriptWithAst(ts, trimmed, modelFileName);
      if (!check.ok) return { ok: false, reason: `${check.reason}:${label}` };
    }
    return { ok: true };
  };

  for (const html of htmlContents) {
    if (typeof html !== 'string') continue;
    const res = checkHtmlText(html, 'bundle', true);
    if (!res.ok) return res;
  }
  const resolvedOut = outDir ? resolve(outDir) : null;
  function walkHtml(dir, isRoot) {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return { ok: false, reason: `html-scan-error:${relative(resolvedRoot, dir) || '.'}` };
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        if (isRoot && TOP_LEVEL_SKIP_DIRS.has(entry.name)) continue;
        if (entry.name === 'node_modules' || entry.name === '.git') continue;
        return { ok: false, reason: `symlink-in-html-scan:${relative(resolvedRoot, full)}` };
      }
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue;
        if (resolvedOut && isSameOrInside(full, resolvedOut)) continue;
        if (isRoot && TOP_LEVEL_SKIP_DIRS.has(entry.name)) continue;
        const sub = walkHtml(full, false);
        if (!sub.ok) return sub;
      } else if (entry.isFile() && extname(entry.name).toLowerCase() === '.html') {
        if (isRoot && entry.name === 'loopit-bootstrap-loader.html') continue;
        try {
          const content = readFileSync(full, 'utf8');
          const res = checkHtmlText(content, relative(resolvedRoot, full), false);
          if (!res.ok) return res;
        } catch {
          return { ok: false, reason: `html-read-error:${relative(resolvedRoot, full)}` };
        }
      }
    }
    return { ok: true };
  }
  const htmlRes = walkHtml(resolvedRoot, true);
  if (!htmlRes.ok) return htmlRes;

  const resolvedPublic = resolve(publicDir || join(resolvedRoot, 'public'));
  function walkPublic(dir) {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      if (err && err.code === 'ENOENT' && dir === resolvedPublic) return { ok: true };
      return { ok: false, reason: `unreadable-public-dir:${relative(resolvedRoot, dir)}` };
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) return { ok: false, reason: `symlink-in-public:${relative(resolvedRoot, full)}` };
      if (entry.isDirectory()) {
        const sub = walkPublic(full);
        if (!sub.ok) return sub;
      } else if (entry.isFile()) {
        const ext = extname(entry.name).toLowerCase();
        // Static scripts or HTML copied from public/ bypass Vite's module graph and may load the GLB
        // via escaped or dynamic URLs. Fail open whenever any such file exists in public/.
        if (JS_TS_EXTENSIONS.has(ext) || ext === '.html') {
          return { ok: false, reason: `public-script-present:${relative(resolvedRoot, full)}` };
        }
      }
    }
    return { ok: true };
  }

  return walkPublic(resolvedPublic);
}

/**
 * Collect files to analyze by taking the union of Vite's bundled `moduleFiles` (when provided)
 * AND the workspace source walk (so Web Workers, dynamic entries, and sibling modules are never
 * omitted). Fails open on unreadable directories or symlinks in scanned trees.
 */
function collectProjectFiles(rootDir, outDir, moduleFiles) {
  const resolvedRoot = resolve(rootDir);
  const resolvedOut = outDir ? resolve(outDir) : null;
  const seen = new Set();
  const files = [];

  const addFile = (filePath) => {
    const abs = resolve(filePath);
    if (seen.has(abs)) return;
    seen.add(abs);
    const ext = extname(abs).toLowerCase();
    if (ext === '.json' || JS_TS_EXTENSIONS.has(ext)) {
      files.push({ path: abs, ext });
    }
  };

  if (Array.isArray(moduleFiles)) {
    for (const rawId of moduleFiles) {
      if (typeof rawId !== 'string') continue;
      if (rawId.startsWith('\0')) {
        if (!SAFE_BUNDLER_VIRTUAL_MODULES.has(rawId)) {
          return { ok: false, reason: `unknown-virtual-module:${rawId.slice(1)}` };
        }
        continue;
      }
      const clean = rawId.split('?', 1)[0];
      if (!clean || clean.includes(`${sep}node_modules${sep}`) || clean.includes('/node_modules/')) continue;
      const ext = extname(clean).toLowerCase();
      if (!JS_TS_EXTENSIONS.has(ext) && ext !== '.json') continue;
      try {
        const st = lstatSync(clean);
        if (!st.isFile()) return { ok: false, reason: `non-file-module:${clean}` };
      } catch {
        return { ok: false, reason: `unreadable-module:${clean}` };
      }
      addFile(clean);
    }
  }

  function walk(dir, isRoot) {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return { ok: false, reason: `unreadable-dir:${relative(resolvedRoot, dir) || '.'}` };
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        if (isRoot && TOP_LEVEL_SKIP_DIRS.has(entry.name)) continue;
        if (entry.name === 'node_modules') continue;
        return { ok: false, reason: `symlink-in-source:${relative(resolvedRoot, full)}` };
      }
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue;
        if (resolvedOut && isSameOrInside(full, resolvedOut)) continue;
        if (isRoot && TOP_LEVEL_SKIP_DIRS.has(entry.name)) continue;
        const sub = walk(full, false);
        if (!sub.ok) return sub;
      } else if (entry.isFile()) {
        const relPosix = relative(resolvedRoot, full).split(sep).join('/');
        if (isRoot && ROOT_CONFIG_SKIP_FILES.has(entry.name)) continue;
        if (BUILD_TOOL_SCRIPTS.has(relPosix)) continue;
        const ext = extname(entry.name).toLowerCase();
        if (ext === '.json') {
          addFile(full);
        } else if (JS_TS_EXTENSIONS.has(ext) && !TEST_FILE_RE.test(entry.name)) {
          addFile(full);
        }
      }
    }
    return { ok: true };
  }

  const res = walk(resolvedRoot, true);
  if (!res.ok) return res;
  return { ok: true, files };
}

function unwrapExpression(ts, expr) {
  let current = expr;
  while (current) {
    if (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) ||
        ts.isTypeAssertionExpression(current) || ts.isNonNullExpression(current) ||
        (typeof ts.isSatisfiesExpression === 'function' && ts.isSatisfiesExpression(current))) {
      current = current.expression;
    } else {
      break;
    }
  }
  return current;
}

function getStaticStringValue(ts, node) {
  const expr = unwrapExpression(ts, node);
  if (!expr) return null;
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    return expr.text;
  }
  return null;
}

function isInTypePosition(ts, node) {
  let child = node;
  for (let cur = node.parent; cur; child = cur, cur = cur.parent) {
    // Class `extends expr` uses ExpressionWithTypeArguments whose `.expression` is runtime code.
    if (ts.isExpressionWithTypeArguments(cur)) {
      if (cur.expression === child && cur.parent && ts.isHeritageClause(cur.parent) &&
          cur.parent.token === ts.SyntaxKind.ExtendsKeyword &&
          cur.parent.parent && ts.isClassLike(cur.parent.parent)) {
        return false;
      }
      return true;
    }
    if (ts.isTypeNode(cur) || ts.isTypeAliasDeclaration(cur) || ts.isInterfaceDeclaration(cur) ||
        ts.isTypeParameterDeclaration(cur) || ts.isImportTypeNode(cur)) {
      return true;
    }
    if (ts.isImportSpecifier(cur) || ts.isImportClause(cur) || ts.isImportDeclaration(cur)) {
      return Boolean(cur.isTypeOnly);
    }
  }
  return false;
}

function isDeclarationName(ts, node) {
  const p = node.parent;
  if (!p) return false;
  if ((ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isFunctionDeclaration(p) ||
       ts.isFunctionExpression(p) || ts.isBindingElement(p) || ts.isClassDeclaration(p) ||
       ts.isClassExpression(p) || ts.isImportSpecifier(p) || ts.isImportClause(p) ||
       ts.isNamespaceImport(p) || ts.isImportEqualsDeclaration(p) ||
       ts.isEnumDeclaration(p) || ts.isModuleDeclaration(p)) &&
      p.name === node) {
    return true;
  }
  return false;
}

function isDirectThreeNamedImport(ts, declIdent, exportedName, allowedSpecifiers) {
  const p = declIdent.parent;
  if (!p || !ts.isImportSpecifier(p) || p.name !== declIdent) return false;
  const importedName = p.propertyName ? p.propertyName.text : p.name.text;
  if (importedName !== exportedName) return false;
  const importDecl = p.parent?.parent?.parent;
  if (!importDecl || !ts.isImportDeclaration(importDecl) || importDecl.importClause?.isTypeOnly) {
    return false;
  }
  const spec = getStaticStringValue(ts, importDecl.moduleSpecifier);
  return Boolean(spec && allowedSpecifiers.has(spec));
}

function isOfficialGltfLoaderDynamicImport(ts, expr) {
  const call = unwrapExpression(ts, expr);
  if (!call || !ts.isCallExpression(call) || call.expression.kind !== ts.SyntaxKind.ImportKeyword) {
    return false;
  }
  if (call.arguments.length !== 1) return false;
  const spec = getStaticStringValue(ts, call.arguments[0]);
  return Boolean(spec && THREE_GLTF_LOADER_SPECIFIERS.has(spec));
}

/**
 * Verify that `declIdent` binds the unmodified Three.js `GLTFLoader` class directly from
 * `three/addons/loaders/GLTFLoader.js` or `three/examples/jsm/loaders/GLTFLoader.js`
 * (via static import, `await import(...)`, or `await Promise.all([..., import(...), ...])`).
 */
function isDirectThreeGltfLoaderDeclaration(ts, declIdent, declCountsByName, allIdentifiersByName) {
  const p = declIdent.parent;
  if (!p) return false;

  if (isDirectThreeNamedImport(ts, declIdent, 'GLTFLoader', THREE_GLTF_LOADER_SPECIFIERS)) {
    return true;
  }

  if (ts.isBindingElement(p) && p.name === declIdent) {
    if (p.dotDotDotToken || p.initializer) return false;
    let propName = declIdent.text;
    if (p.propertyName) {
      if (ts.isIdentifier(p.propertyName) || ts.isStringLiteral(p.propertyName)) {
        propName = p.propertyName.text;
      } else {
        return false;
      }
    }
    if (propName !== 'GLTFLoader') return false;
    const objPat = p.parent;
    if (!objPat || !ts.isObjectBindingPattern(objPat)) return false;

    if (ts.isVariableDeclaration(objPat.parent) && objPat.parent.name === objPat && objPat.parent.initializer) {
      const declList = objPat.parent.parent;
      if (!declList || !ts.isVariableDeclarationList(declList) || (declList.flags & ts.NodeFlags.Const) === 0) {
        return false;
      }
      const init = unwrapExpression(ts, objPat.parent.initializer);
      if (!init || !ts.isAwaitExpression(init)) return false;
      return isOfficialGltfLoaderDynamicImport(ts, init.expression);
    }

    if (ts.isBindingElement(objPat.parent) && objPat.parent.name === objPat &&
        !objPat.parent.dotDotDotToken && !objPat.parent.initializer &&
        ts.isArrayBindingPattern(objPat.parent.parent)) {
      const arrPat = objPat.parent.parent;
      const elemIndex = arrPat.elements.indexOf(objPat.parent);
      if (elemIndex < 0) return false;
      if (!ts.isVariableDeclaration(arrPat.parent) || arrPat.parent.name !== arrPat || !arrPat.parent.initializer) {
        return false;
      }
      const declList = arrPat.parent.parent;
      if (!declList || !ts.isVariableDeclarationList(declList) || (declList.flags & ts.NodeFlags.Const) === 0) {
        return false;
      }
      if ((declCountsByName.get('Promise') ?? 0) !== 0) return false;
      const promiseRefs = allIdentifiersByName.get('Promise') ?? [];
      for (const ref of promiseRefs) {
        const prop = ref.parent;
        if (!prop || !ts.isPropertyAccessExpression(prop) || prop.expression !== ref || prop.name.text !== 'all') {
          return false;
        }
        const callParent = prop.parent;
        if (!callParent || !ts.isCallExpression(callParent) || callParent.expression !== prop) {
          return false;
        }
      }
      const init = unwrapExpression(ts, arrPat.parent.initializer);
      if (!init || !ts.isAwaitExpression(init)) return false;
      const call = unwrapExpression(ts, init.expression);
      if (!call || !ts.isCallExpression(call) || call.arguments.length !== 1) return false;
      const callee = unwrapExpression(ts, call.expression);
      if (!callee || !ts.isPropertyAccessExpression(callee) ||
          !ts.isIdentifier(callee.expression) || callee.expression.text !== 'Promise' ||
          callee.name.text !== 'all') {
        return false;
      }
      const arrArg = unwrapExpression(ts, call.arguments[0]);
      if (!arrArg || !ts.isArrayLiteralExpression(arrArg)) return false;
      for (let i = 0; i <= elemIndex && i < arrArg.elements.length; i++) {
        if (ts.isSpreadElement(arrArg.elements[i])) return false;
      }
      if (elemIndex >= arrArg.elements.length) return false;
      return isOfficialGltfLoaderDynamicImport(ts, arrArg.elements[elemIndex]);
    }
  }
  return false;
}

/**
 * Count how many times `varName` is declared (variable, parameter, destructuring, catch, function,
 * class, loop initializer) anywhere inside `rootNode`. Requiring count === 1 inside a `ForOfStatement`
 * proves no nested `case`, `for`, `for-in`, `catch`, or block can shadow the loop variable.
 */
function countDeclarationsInSubtree(ts, rootNode, varName) {
  let count = 0;
  function visit(n) {
    if (ts.isIdentifier(n) && n.text === varName && isDeclarationName(ts, n) && !isInTypePosition(ts, n)) {
      count++;
    }
    ts.forEachChild(n, visit);
  }
  visit(rootNode);
  return count;
}

/**
 * Scope-aware AST proof for a file that references `quaternius-casual2-male.glb`.
 * Guarantees that every runtime reference to `animations` and every GLTF load call is statically
 * bounded to decoded string literals or immutable static string-literal arrays.
 */
function verifyModelFileAst(ts, sourceFile, modelFileName) {
  const directClips = new Set();

  let hasUnsafeDynamicConstruct = false;
  let hasAnimationsStringLiteral = false;
  let hasLoaderPluginHook = false;
  let modelExported = false;

  const allIdentifiersByName = new Map();
  const declCountsByName = new Map();
  const staticArrays = new Map(); // name -> { declNode, values: string[] }
  const modelVarNames = new Set();
  const loaderCalls = [];
  const topLevelFnDecls = new Map(); // name -> FunctionDeclaration

  function recordIdent(id) {
    let list = allIdentifiersByName.get(id.text);
    if (!list) {
      list = [];
      allIdentifiersByName.set(id.text, list);
    }
    list.push(id);
  }

  function recordDecl(name) {
    declCountsByName.set(name, (declCountsByName.get(name) ?? 0) + 1);
  }

  function visitCollect(node) {
    if (ts.isWithStatement(node)) {
      hasUnsafeDynamicConstruct = true;
      return;
    }
    if (ts.isIdentifier(node) && !isInTypePosition(ts, node)) {
      recordIdent(node);
      if (node.text === 'defineProperty' || node.text === 'setPrototypeOf' ||
          node.text === 'Reflect' || node.text === 'Proxy') {
        hasUnsafeDynamicConstruct = true;
      }
      if (node.text === 'eval' || node.text === 'Function') {
        const p = node.parent;
        if ((ts.isCallExpression(p) && p.expression === node) ||
            (ts.isNewExpression(p) && p.expression === node)) {
          hasUnsafeDynamicConstruct = true;
        }
      }
      if (isDeclarationName(ts, node)) recordDecl(node.text);
    }

    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      if (node.text === 'animations') hasAnimationsStringLiteral = true;
    } else if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      if (node.text.includes('animations')) hasAnimationsStringLiteral = true;
    }

    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const str = getStaticStringValue(ts, node.initializer);
      if (str && str.includes(modelFileName)) {
        modelVarNames.add(node.name.text);
        const stmt = node.parent?.parent;
        if (stmt && ts.isVariableStatement(stmt) &&
            stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) {
          modelExported = true;
        }
      }
      const declList = node.parent;
      const declStmt = declList?.parent;
      const isExportedDecl = Boolean(declStmt && ts.isVariableStatement(declStmt) &&
        declStmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
      if (!isExportedDecl && declList && ts.isVariableDeclarationList(declList) &&
          (declList.flags & ts.NodeFlags.Const) !== 0) {
        const init = unwrapExpression(ts, node.initializer);
        if (init && ts.isArrayLiteralExpression(init) && init.elements.length > 0) {
          const values = [];
          let allStatic = true;
          for (const el of init.elements) {
            const v = getStaticStringValue(ts, el);
            if (v === null) {
              allStatic = false;
              break;
            }
            values.push(v);
          }
          if (allStatic) {
            staticArrays.set(node.name.text, { declNode: node, values });
          }
        }
      }
    }

    if (ts.isFunctionDeclaration(node) && node.parent === sourceFile && node.name) {
      topLevelFnDecls.set(node.name.text, node);
    }

    if (ts.isCallExpression(node)) {
      const callee = unwrapExpression(ts, node.expression);
      const methodName = ts.isPropertyAccessExpression(callee)
        ? callee.name.text
        : ts.isIdentifier(callee)
          ? callee.text
          : null;
      if (methodName === 'register') hasLoaderPluginHook = true;
      if (methodName && GLTF_LOADER_METHODS.has(methodName)) {
        loaderCalls.push({ node, methodName });
      }
    }

    ts.forEachChild(node, visitCollect);
  }

  visitCollect(sourceFile);

  if (hasUnsafeDynamicConstruct) return { safe: false, reason: 'dynamic-eval-or-with' };
  if (hasAnimationsStringLiteral) return { safe: false, reason: 'animations-string-key' };
  if (hasLoaderPluginHook) return { safe: false, reason: 'gltf-loader-plugin-register' };
  if (modelExported) return { safe: false, reason: 'exported-model-path' };

  // 2. Verify every GLTF loader call strictly runs on a fresh zero-arg `new GLTFLoader()`
  //    imported directly from Three.js (no factory wrappers, custom LoadingManager, or `.register()`
  //    plugins) and destructures only allowed bindings (`scene`, `animations`).
  const verifiedDestructuredAnimNodes = new Set();
  const verifiedLoaderCtorNames = new Set(['GLTFLoader']);

  function isSafeGltfDestructuring(varDecl) {
    if (!ts.isVariableDeclaration(varDecl)) return null;
    if (!ts.isObjectBindingPattern(varDecl.name)) return null;
    let animBinding = null;
    for (const el of varDecl.name.elements) {
      if (!ts.isBindingElement(el)) return null;
      if (el.dotDotDotToken || el.initializer) return null;
      let propKey = null;
      if (el.propertyName) {
        if (ts.isComputedPropertyName(el.propertyName)) return null;
        if (ts.isIdentifier(el.propertyName)) propKey = el.propertyName.text;
        else if (ts.isStringLiteral(el.propertyName)) propKey = el.propertyName.text;
        else return null;
      } else if (ts.isIdentifier(el.name)) {
        propKey = el.name.text;
      } else {
        return null;
      }
      if (!ALLOWED_GLTF_RESULT_BINDINGS.has(propKey)) return null;
      if (propKey === 'animations') {
        if (el.propertyName || !ts.isIdentifier(el.name) || el.name.text !== 'animations') return null;
        animBinding = el.name;
      }
    }
    return animBinding;
  }

  for (const { node: callNode, methodName } of loaderCalls) {
    if (methodName === 'load' || methodName === 'useGLTF') {
      return { safe: false, reason: `opaque-loader-call:${methodName}` };
    }
    const callee = unwrapExpression(ts, callNode.expression);
    if (!callee || !ts.isPropertyAccessExpression(callee)) {
      return { safe: false, reason: `unverified-gltf-loader-receiver:${methodName}` };
    }
    const receiver = unwrapExpression(ts, callee.expression);
    if (!receiver || !ts.isNewExpression(receiver) || (receiver.arguments && receiver.arguments.length > 0)) {
      return { safe: false, reason: `unverified-gltf-loader-receiver:${methodName}` };
    }
    const ctor = unwrapExpression(ts, receiver.expression);
    if (!ctor || !ts.isIdentifier(ctor)) {
      return { safe: false, reason: `unverified-gltf-loader-receiver:${methodName}` };
    }
    const ctorName = ctor.text;
    if (declCountsByName.get(ctorName) !== 1) {
      return { safe: false, reason: `unverified-gltf-loader-origin:${ctorName}` };
    }
    const declIdent = (allIdentifiersByName.get(ctorName) ?? []).find((id) => isDeclarationName(ts, id));
    if (!declIdent || !isDirectThreeGltfLoaderDeclaration(ts, declIdent, declCountsByName, allIdentifiersByName)) {
      return { safe: false, reason: `unverified-gltf-loader-origin:${ctorName}` };
    }
    verifiedLoaderCtorNames.add(ctorName);

    let container = callNode.parent;
    while (container && (ts.isParenthesizedExpression(container) || ts.isAwaitExpression(container) ||
           ts.isAsExpression(container) || ts.isNonNullExpression(container))) {
      container = container.parent;
    }
    const animIdent = isSafeGltfDestructuring(container);
    if (!animIdent) {
      return { safe: false, reason: `unverified-loader-binding:${methodName}` };
    }
    verifiedDestructuredAnimNodes.add(animIdent);
  }

  // Reject any GLTFLoader instantiation or alias reference that is not an immediate zero-arg
  // `new GLTFLoader().parseAsync/loadAsync(...)` so instances cannot register plugins or escape.
  for (const ctorName of verifiedLoaderCtorNames) {
    for (const id of allIdentifiersByName.get(ctorName) ?? []) {
      if (isDeclarationName(ts, id)) continue;
      if (id.parent && ts.isImportSpecifier(id.parent) && (id.parent.name === id || id.parent.propertyName === id)) {
        continue;
      }
      if (id.parent && ts.isBindingElement(id.parent) && id.parent.propertyName === id) {
        continue;
      }
      const newExpr = id.parent;
      if (!newExpr || !ts.isNewExpression(newExpr) || newExpr.expression !== id ||
          (newExpr.arguments && newExpr.arguments.length > 0)) {
        return { safe: false, reason: 'unverified-gltf-loader-use' };
      }
      const prop = newExpr.parent;
      if (!prop || !ts.isPropertyAccessExpression(prop) || prop.expression !== newExpr ||
          (prop.name.text !== 'parseAsync' && prop.name.text !== 'loadAsync')) {
        return { safe: false, reason: 'unverified-gltf-loader-instance' };
      }
    }
  }

  if (verifiedDestructuredAnimNodes.size === 0) {
    return { safe: false, reason: 'no-verified-gltf-destructuring' };
  }

  // 3. Verify static string-literal arrays: declared once and ONLY referenced as the `expression`
  //    of a `for (const v of ARR)` statement.
  const verifiedArrays = new Map(); // name -> string[]
  for (const [arrName, { declNode, values }] of staticArrays.entries()) {
    if (declCountsByName.get(arrName) !== 1) continue;
    const refs = (allIdentifiersByName.get(arrName) ?? []).filter((id) => id !== declNode.name);
    if (refs.length === 0) continue;
    const onlySafeForOf = refs.every((id) => {
      const p = id.parent;
      return ts.isForOfStatement(p) && p.expression === id &&
        ts.isVariableDeclarationList(p.initializer) &&
        (p.initializer.flags & ts.NodeFlags.Const) !== 0 &&
        p.initializer.declarations.length === 1 &&
        ts.isIdentifier(p.initializer.declarations[0].name);
    });
    if (onlySafeForOf) verifiedArrays.set(arrName, values);
  }

  // 4. Verify local same-file single-param `function foo(animations)` helpers.
  //    Arrow functions inherit lexical `arguments`/`this`, so recurse into arrows when checking!
  const verifiedHelpers = new Map();
  const verifiedHelperCallArgNodes = new Set();

  for (const [fnName, fnNode] of topLevelFnDecls.entries()) {
    if (declCountsByName.get(fnName) !== 1) continue;
    if (fnNode.modifiers?.some((m) =>
      m.kind === ts.SyntaxKind.ExportKeyword || m.kind === ts.SyntaxKind.AsyncKeyword)) continue;
    if (fnNode.asteriskToken || !fnNode.body) continue;
    if (fnNode.parameters.length !== 1) continue;
    const param = fnNode.parameters[0];
    if (!ts.isIdentifier(param.name) || param.name.text !== 'animations') continue;
    if (param.initializer || param.dotDotDotToken || param.questionToken) continue;

    let bodyUnsafe = false;
    function checkBody(n) {
      if (n.kind === ts.SyntaxKind.ThisKeyword || (ts.isIdentifier(n) && n.text === 'arguments')) {
        bodyUnsafe = true;
        return;
      }
      // Non-arrow function bodies establish their own `this`/`arguments`, EXCEPT their computed
      // property names (e.g. `{ [arguments[0]]() {} }`), which still evaluate in the enclosing scope.
      if (ts.isFunctionLike(n) && !ts.isArrowFunction(n) && n !== fnNode) {
        if ('name' in n && n.name && ts.isComputedPropertyName(n.name)) {
          checkBody(n.name.expression);
        }
        return;
      }
      ts.forEachChild(n, checkBody);
    }
    checkBody(fnNode.body);
    if (bodyUnsafe) continue;

    const refs = (allIdentifiersByName.get(fnName) ?? []).filter((id) => id !== fnNode.name);
    const callArgs = [];
    const allDirectSingleArgCalls = refs.length > 0 && refs.every((id) => {
      const p = id.parent;
      if (!ts.isCallExpression(p) || p.expression !== id || p.arguments.length !== 1) return false;
      const arg = p.arguments[0];
      if (!ts.isIdentifier(arg) || arg.text !== 'animations') return false;
      callArgs.push(arg);
      return true;
    });
    if (!allDirectSingleArgCalls) continue;

    verifiedHelpers.set(fnName, { fnNode, paramIdent: param.name });
    for (const arg of callArgs) verifiedHelperCallArgNodes.add(arg);
  }

  // Verify that `targetIdent` inside `lookupNode` resolves without any possible shadowing (including
  // `switch`/`case`, `for`, `for-in`, `catch`, or nested functions) to `for (const v of VERIFIED_ARR)`.
  function resolveScopedLoopArray(lookupNode, targetIdent) {
    const varName = targetIdent.text;
    let cur = lookupNode.parent;
    while (cur) {
      if (ts.isFunctionLike(cur) || ts.isClassLike(cur)) return null;
      if (ts.isForOfStatement(cur)) {
        if (ts.isVariableDeclarationList(cur.initializer) &&
            cur.initializer.declarations.length === 1) {
          const decl = cur.initializer.declarations[0];
          if (ts.isIdentifier(decl.name) && decl.name.text === varName) {
            if (!ts.isIdentifier(cur.expression) || !verifiedArrays.has(cur.expression.text)) {
              return null;
            }
            // Reject if `varName` is declared anywhere else inside this `for-of` subtree.
            if (countDeclarationsInSubtree(ts, cur, varName) !== 1) return null;
            return verifiedArrays.get(cur.expression.text);
          }
        }
      }
      cur = cur.parent;
    }
    return null;
  }

  function extractTargetClips(lookupNode, targetExpr) {
    const lit = getStaticStringValue(ts, targetExpr);
    if (lit !== null) return [lit];
    const expr = unwrapExpression(ts, targetExpr);
    if (expr && ts.isIdentifier(expr)) {
      return resolveScopedLoopArray(lookupNode, expr);
    }
    return null;
  }

  function verifyFindLookup(animIdent) {
    const propAccess = animIdent.parent;
    if (!propAccess || !ts.isPropertyAccessExpression(propAccess) || propAccess.expression !== animIdent) {
      return null;
    }
    if (propAccess.name.text !== 'find') return null;
    const call = propAccess.parent;
    if (!call || !ts.isCallExpression(call) || call.expression !== propAccess || call.arguments.length !== 1) {
      return null;
    }
    const cb = unwrapExpression(ts, call.arguments[0]);
    if (!cb || (!ts.isArrowFunction(cb) && !ts.isFunctionExpression(cb))) return null;
    if (cb.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword) || cb.asteriskToken) return null;
    if (cb.parameters.length !== 1) return null;
    const param = cb.parameters[0];
    if (!ts.isIdentifier(param.name) || param.initializer || param.dotDotDotToken) return null;
    const paramName = param.name.text;

    let expr = null;
    if (ts.isBlock(cb.body)) {
      if (cb.body.statements.length !== 1) return null;
      const only = cb.body.statements[0];
      if (!ts.isReturnStatement(only) || !only.expression) return null;
      expr = unwrapExpression(ts, only.expression);
    } else {
      expr = unwrapExpression(ts, cb.body);
    }
    if (!expr || !ts.isBinaryExpression(expr) || expr.operatorToken.kind !== ts.SyntaxKind.EqualsEqualsEqualsToken) {
      return null;
    }

    const isParamName = (n) => {
      const u = unwrapExpression(ts, n);
      return Boolean(u && ts.isPropertyAccessExpression(u) &&
        ts.isIdentifier(u.expression) && u.expression.text === paramName && u.name.text === 'name');
    };

    let targetExpr = null;
    if (isParamName(expr.left)) targetExpr = expr.right;
    else if (isParamName(expr.right)) targetExpr = expr.left;
    else return null;

    const unwrappedTarget = unwrapExpression(ts, targetExpr);
    if (unwrappedTarget && ts.isIdentifier(unwrappedTarget) && unwrappedTarget.text === paramName) {
      return null;
    }

    return extractTargetClips(call, targetExpr);
  }

  const THREE_CORE_SPECIFIERS = new Set(['three']);

  function isVerifiedThreeAnimationClip(clipCtorName) {
    if (declCountsByName.get(clipCtorName) !== 1) return false;
    const refs = allIdentifiersByName.get(clipCtorName) ?? [];
    const declIdent = refs.find((id) => isDeclarationName(ts, id));
    if (!declIdent || !isDirectThreeNamedImport(ts, declIdent, 'AnimationClip', THREE_CORE_SPECIFIERS)) {
      return false;
    }
    for (const id of refs) {
      if (isDeclarationName(ts, id)) continue;
      if (id.parent && ts.isImportSpecifier(id.parent) && (id.parent.name === id || id.parent.propertyName === id)) {
        continue;
      }
      if (id.parent && ts.isNewExpression(id.parent) && id.parent.expression === id) continue;
      if (id.parent && ts.isPropertyAccessExpression(id.parent) && id.parent.expression === id &&
          id.parent.name.text === 'findByName' &&
          id.parent.parent && ts.isCallExpression(id.parent.parent) && id.parent.parent.expression === id.parent) {
        continue;
      }
      return false;
    }
    return true;
  }

  function verifyFindByNameLookup(animIdent) {
    const call = animIdent.parent;
    if (!call || !ts.isCallExpression(call) || call.arguments.length !== 2 || call.arguments[0] !== animIdent) {
      return null;
    }
    const callee = unwrapExpression(ts, call.expression);
    if (!callee || !ts.isPropertyAccessExpression(callee) ||
        !ts.isIdentifier(callee.expression) || callee.name.text !== 'findByName') {
      return null;
    }
    if (!isVerifiedThreeAnimationClip(callee.expression.text)) {
      return null;
    }
    return extractTargetClips(call, call.arguments[1]);
  }

  // 5. Verify EVERY runtime `Identifier` named `animations` in the entire file.
  const animIdents = allIdentifiersByName.get('animations') ?? [];
  if (animIdents.length === 0) {
    return { safe: false, reason: 'no-animations-identifier' };
  }

  const verifiedHelperParamNodes = new Set([...verifiedHelpers.values()].map((h) => h.paramIdent));

  for (const id of animIdents) {
    if (verifiedDestructuredAnimNodes.has(id)) continue;
    if (verifiedHelperParamNodes.has(id)) continue;
    if (verifiedHelperCallArgNodes.has(id)) continue;

    if (id.parent && ts.isPropertyAccessExpression(id.parent) && id.parent.name === id) {
      return { safe: false, reason: 'property-access-animations' };
    }

    const fromFind = verifyFindLookup(id);
    if (fromFind) {
      for (const clip of fromFind) directClips.add(clip);
      continue;
    }

    const fromFindByName = verifyFindByNameLookup(id);
    if (fromFindByName) {
      for (const clip of fromFindByName) directClips.add(clip);
      continue;
    }

    return { safe: false, reason: 'unrecognized-animations-access' };
  }

  // 6. Verify `MODEL` variable (if declared) is not passed to an opaque helper outside URL/fetch/loader.
  for (const varName of modelVarNames) {
    const refs = allIdentifiersByName.get(varName) ?? [];
    for (const id of refs) {
      if (isDeclarationName(ts, id)) continue;
      let cur = id.parent;
      let okContext = false;
      while (cur) {
        if (ts.isNewExpression(cur) && ts.isIdentifier(cur.expression) && cur.expression.text === 'URL') {
          okContext = true;
          break;
        }
        if (ts.isCallExpression(cur)) {
          const callee = unwrapExpression(ts, cur.expression);
          const name = ts.isIdentifier(callee) ? callee.text
            : ts.isPropertyAccessExpression(callee) ? callee.name.text : null;
          if (name === 'fetch' || name === 'loadAsync' || name === 'parseAsync') {
            okContext = true;
            break;
          }
        }
        if (ts.isBinaryExpression(cur) || ts.isTemplateSpan(cur) || ts.isTemplateExpression(cur) ||
            ts.isParenthesizedExpression(cur)) {
          cur = cur.parent;
          continue;
        }
        break;
      }
      if (!okContext) {
        return { safe: false, reason: `opaque-model-var-use:${varName}` };
      }
    }
  }

  return { safe: true, clips: directClips };
}

function scanJsonValue(value, available, usedClips, modelFileName) {
  if (typeof value === 'string') {
    if (value.includes(modelFileName)) return { mentionsModel: true };
    if (available.has(value)) usedClips.add(value);
    return { mentionsModel: false };
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (scanJsonValue(item, available, usedClips, modelFileName).mentionsModel) {
        return { mentionsModel: true };
      }
    }
    return { mentionsModel: false };
  }
  if (value && typeof value === 'object') {
    for (const v of Object.values(value)) {
      if (scanJsonValue(v, available, usedClips, modelFileName).mentionsModel) {
        return { mentionsModel: true };
      }
    }
  }
  return { mentionsModel: false };
}

function isSafeNonModelPromiseRef(ts, node) {
  const p = node.parent;
  if (!p) return false;
  if (ts.isNewExpression(p) && p.expression === node) return true;
  if (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword && p.right === node) {
    return true;
  }
  if (ts.isPropertyAccessExpression(p) && p.expression === node &&
      READ_ONLY_PROMISE_STATIC_METHODS.has(p.name.text) &&
      p.parent && ts.isCallExpression(p.parent) && p.parent.expression === p) {
    return true;
  }
  return false;
}

function scanNonModelSourceFile(ts, sourceFile, available, usedClips, modelFileName) {
  let mentionsModel = false;
  let hasAnimationsRef = false;
  let referencesGltfLoader = false;
  let referencesAnimationClip = false;
  let unverifiedPromiseUse = false;

  function scanNode(node) {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      if (node.text.includes(modelFileName)) mentionsModel = true;
      if (node.text === 'animations') hasAnimationsRef = true;
      if (node.text.includes('GLTFLoader') || THREE_GLTF_LOADER_SPECIFIERS.has(node.text)) {
        referencesGltfLoader = true;
      }
      if (node.text === 'AnimationClip') referencesAnimationClip = true;
      if (node.text === 'Promise') unverifiedPromiseUse = true;
      if (available.has(node.text)) usedClips.add(node.text);
    } else if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      if (node.text.includes(modelFileName)) mentionsModel = true;
      if (node.text.includes('animations')) hasAnimationsRef = true;
      if (node.text.includes('GLTFLoader')) referencesGltfLoader = true;
      if (node.text.includes('AnimationClip')) referencesAnimationClip = true;
      if (node.text.includes('Promise')) unverifiedPromiseUse = true;
    } else if (ts.isIdentifier(node) && !isInTypePosition(ts, node)) {
      if (node.text === 'animations') hasAnimationsRef = true;
      if (node.text === 'GLTFLoader') referencesGltfLoader = true;
      if (node.text === 'AnimationClip') referencesAnimationClip = true;
      if (node.text === 'Promise' && !isSafeNonModelPromiseRef(ts, node)) {
        unverifiedPromiseUse = true;
      }
    }
    ts.forEachChild(node, scanNode);
  }
  scanNode(sourceFile);
  return { mentionsModel, hasAnimationsRef, referencesGltfLoader, referencesAnimationClip, unverifiedPromiseUse };
}

/**
 * Analyze the project workspace (or Vite's exact bundled module list) using the TypeScript compiler
 * AST to determine which clips from `quaternius-casual2-male.glb` can be safely kept. Always fails
 * open (`safe: false`) whenever animation usage cannot be proven statically bounded.
 */
export function detectUsedCharacterAnimations(
  projectDir,
  availableClipNames,
  {
    modelFileName = 'quaternius-casual2-male.glb',
    outDir,
    publicDir,
    moduleFiles,
    virtualModules,
    htmlContents,
    hasUnanalyzedJsAssets = false,
  } = {},
) {
  if (hasUnanalyzedJsAssets) return { safe: false, reason: 'emitted-worker-or-js-asset' };
  const ts = loadTypeScript(projectDir);
  if (!ts) return { safe: false, reason: 'typescript-parser-unavailable' };

  const htmlCheck = checkHtmlAndPublicScripts(ts, projectDir, publicDir, outDir, modelFileName, htmlContents);
  if (!htmlCheck.ok) return { safe: false, reason: htmlCheck.reason };

  const available = new Set(availableClipNames);
  const collected = collectProjectFiles(projectDir, outDir, moduleFiles);
  if (!collected.ok) return { safe: false, reason: collected.reason };
  if (!collected.files.length) return { safe: false, reason: 'no-source-files' };

  let modelFileCount = 0;
  const usedClips = new Set();

  if (Array.isArray(virtualModules)) {
    for (const vm of virtualModules) {
      const id = vm && typeof vm.id === 'string' ? vm.id : '';
      if (!SAFE_BUNDLER_VIRTUAL_MODULES.has(id)) {
        return { safe: false, reason: `unknown-virtual-module:${id.replace(/^\0/, '')}` };
      }
      if (typeof vm.code !== 'string') {
        return { safe: false, reason: `unreadable-virtual-module:${id.slice(1)}` };
      }
      const sf = ts.createSourceFile(id.slice(1), vm.code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
      if (sf.parseDiagnostics && sf.parseDiagnostics.length > 0) {
        return { safe: false, reason: `parse-error-virtual-module:${id.slice(1)}` };
      }
      const scanned = scanNonModelSourceFile(ts, sf, available, usedClips, modelFileName);
      if (scanned.mentionsModel || scanned.hasAnimationsRef || scanned.referencesGltfLoader ||
          scanned.referencesAnimationClip || scanned.unverifiedPromiseUse) {
        return { safe: false, reason: `unsafe-virtual-module:${id.slice(1)}` };
      }
    }
  }

  for (const { path: filePath, ext } of collected.files) {
    let raw;
    try {
      raw = readFileSync(filePath, 'utf8');
    } catch {
      return { safe: false, reason: `source-read-error:${relative(projectDir, filePath)}` };
    }

    if (ext === '.json') {
      let json;
      try {
        json = JSON.parse(raw);
      } catch {
        return { safe: false, reason: `json-parse-error:${relative(projectDir, filePath)}` };
      }
      if (scanJsonValue(json, available, usedClips, modelFileName).mentionsModel) {
        return { safe: false, reason: `model-referenced-in-json:${relative(projectDir, filePath)}` };
      }
      continue;
    }

    const sourceFile = ts.createSourceFile(
      filePath,
      raw,
      ts.ScriptTarget.Latest,
      true,
      scriptKindForExt(ts, ext),
    );
    if (sourceFile.parseDiagnostics && sourceFile.parseDiagnostics.length > 0) {
      return { safe: false, reason: `parse-error:${relative(projectDir, filePath)}` };
    }

    const scanned = scanNonModelSourceFile(ts, sourceFile, available, usedClips, modelFileName);

    if (scanned.unverifiedPromiseUse) {
      return { safe: false, reason: `unverified-promise-use:${relative(projectDir, filePath)}` };
    } else if (scanned.mentionsModel) {
      modelFileCount++;
      const check = verifyModelFileAst(ts, sourceFile, modelFileName);
      if (!check.safe) {
        return { safe: false, reason: `${check.reason}:${relative(projectDir, filePath)}` };
      }
      for (const clip of check.clips) {
        if (available.has(clip)) usedClips.add(clip);
      }
    } else if (scanned.hasAnimationsRef) {
      return { safe: false, reason: `animations-in-other-file:${relative(projectDir, filePath)}` };
    } else if (scanned.referencesGltfLoader) {
      return { safe: false, reason: `gltf-loader-in-other-file:${relative(projectDir, filePath)}` };
    } else if (scanned.referencesAnimationClip) {
      return { safe: false, reason: `animation-clip-in-other-file:${relative(projectDir, filePath)}` };
    }
  }

  if (modelFileCount === 0) return { safe: false, reason: 'model-not-referenced' };
  if (usedClips.size === 0) return { safe: false, reason: 'no-clips-detected' };
  if (usedClips.size >= available.size) return { safe: false, reason: 'all-clips-used' };

  return { safe: true, clips: usedClips };
}

/**
 * Parse a GLB binary buffer, enforcing glTF 2.0 header and 4-byte chunk alignment rules.
 */
export function parseGlb(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.byteLength < 20) {
    return { ok: false, reason: 'invalid-glb-header' };
  }
  const magic = buffer.readUInt32LE(0);
  const version = buffer.readUInt32LE(4);
  const totalLength = buffer.readUInt32LE(8);
  if (magic !== GLB_MAGIC || version !== GLB_VERSION || totalLength !== buffer.byteLength || totalLength % 4 !== 0) {
    return { ok: false, reason: 'invalid-glb-magic-or-length' };
  }

  const jsonChunkLength = buffer.readUInt32LE(12);
  const jsonChunkType = buffer.readUInt32LE(16);
  const jsonEnd = 20 + jsonChunkLength;
  if (jsonChunkType !== CHUNK_JSON || jsonChunkLength % 4 !== 0 || jsonEnd > buffer.byteLength) {
    return { ok: false, reason: 'invalid-json-chunk' };
  }

  let gltf;
  try {
    gltf = JSON.parse(buffer.toString('utf8', 20, jsonEnd));
  } catch {
    return { ok: false, reason: 'json-parse-failed' };
  }
  if (!gltf || typeof gltf !== 'object' || Array.isArray(gltf)) {
    return { ok: false, reason: 'invalid-gltf-root' };
  }

  if (jsonEnd === buffer.byteLength) {
    return { ok: false, reason: 'missing-bin-chunk' };
  }
  if (jsonEnd + 8 > buffer.byteLength) {
    return { ok: false, reason: 'truncated-bin-header' };
  }
  const binChunkLength = buffer.readUInt32LE(jsonEnd);
  const binChunkType = buffer.readUInt32LE(jsonEnd + 4);
  const binStart = jsonEnd + 8;
  const binEnd = binStart + binChunkLength;
  if (binChunkType !== CHUNK_BIN || binChunkLength % 4 !== 0 || binEnd !== buffer.byteLength) {
    return { ok: false, reason: 'unsupported-chunk-layout' };
  }

  return { ok: true, gltf, bin: buffer.subarray(binStart, binEnd) };
}

function accessorElementByteSize(componentSize, type) {
  if (type === 'MAT2' && componentSize < 4) return 2 * pad4(2 * componentSize);
  if (type === 'MAT3' && componentSize < 4) return 3 * pad4(3 * componentSize);
  const count = ACCESSOR_TYPE_COMPONENTS.get(type);
  return count ? count * componentSize : null;
}

function validateAccessorAgainstBufferView(acc, bv) {
  const componentSize = COMPONENT_BYTE_SIZES.get(acc.componentType);
  if (!componentSize) return false;
  const elemSize = accessorElementByteSize(componentSize, acc.type);
  if (!elemSize) return false;
  if (!Number.isInteger(acc.count) || acc.count < 0) return false;
  const accOffset = acc.byteOffset ?? 0;
  if (!Number.isInteger(accOffset) || accOffset < 0) return false;

  if (acc.bufferView === undefined) {
    return accOffset === 0;
  }
  if (!bv) return false;

  const bvOffset = bv.byteOffset ?? 0;
  if (accOffset % componentSize !== 0 || (bvOffset + accOffset) % componentSize !== 0) {
    return false;
  }

  const stride = bv.byteStride;
  if (stride !== undefined) {
    if (!Number.isInteger(stride) || stride < elemSize || stride % 4 !== 0) return false;
  }

  if (acc.count === 0) return accOffset <= bv.byteLength;
  const effectiveStride = stride ?? elemSize;
  const requiredEnd = accOffset + (acc.count - 1) * effectiveStride + elemSize;
  return requiredEnd <= bv.byteLength;
}

function verifyRemappedGltfIntegrity(gltf, expectedAnimCount, binByteLength) {
  if (!Array.isArray(gltf.animations) || gltf.animations.length !== expectedAnimCount) return false;
  if (!Array.isArray(gltf.buffers) || gltf.buffers.length !== 1) return false;
  const declaredLen = gltf.buffers[0]?.byteLength;
  if (!Number.isInteger(declaredLen) || declaredLen <= 0 || declaredLen > binByteLength) return false;
  if (!Array.isArray(gltf.bufferViews) || !Array.isArray(gltf.accessors)) return false;

  const bvCount = gltf.bufferViews.length;
  const accCount = gltf.accessors.length;
  const validAcc = (i) => Number.isInteger(i) && i >= 0 && i < accCount;
  const validBv = (i) => Number.isInteger(i) && i >= 0 && i < bvCount;

  for (const bv of gltf.bufferViews) {
    const off = bv.byteOffset ?? 0;
    if (bv.buffer !== 0 || !Number.isInteger(off) || off < 0 || off % 4 !== 0 ||
        !Number.isInteger(bv.byteLength) || bv.byteLength < 0 || off + bv.byteLength > declaredLen) {
      return false;
    }
  }
  for (const acc of gltf.accessors) {
    if (acc.bufferView !== undefined && !validBv(acc.bufferView)) return false;
    const bv = acc.bufferView !== undefined ? gltf.bufferViews[acc.bufferView] : undefined;
    if (!validateAccessorAgainstBufferView(acc, bv)) return false;
  }
  for (const mesh of gltf.meshes ?? []) {
    for (const prim of mesh.primitives ?? []) {
      if (prim.indices !== undefined && !validAcc(prim.indices)) return false;
      for (const idx of Object.values(prim.attributes ?? {})) if (!validAcc(idx)) return false;
      for (const t of prim.targets ?? []) {
        for (const idx of Object.values(t ?? {})) if (!validAcc(idx)) return false;
      }
    }
  }
  for (const skin of gltf.skins ?? []) {
    if (skin.inverseBindMatrices !== undefined && !validAcc(skin.inverseBindMatrices)) return false;
  }
  for (const image of gltf.images ?? []) {
    if (image.bufferView !== undefined && !validBv(image.bufferView)) return false;
  }
  for (const anim of gltf.animations) {
    for (const sampler of anim.samplers ?? []) {
      if (!validAcc(sampler.input) || !validAcc(sampler.output)) return false;
    }
  }
  return true;
}

/**
 * Pure zero-dependency glTF 2.0 GLB animation pruner.
 */
export function pruneGlbAnimations(buffer, keepClipNames) {
  const parsed = parseGlb(buffer);
  if (!parsed.ok) return { pruned: false, reason: parsed.reason };

  const { gltf, bin } = parsed;

  if (gltf.extensionsUsed?.length || gltf.extensionsRequired?.length) {
    return { pruned: false, reason: 'extensions-present' };
  }
  for (const key of Object.keys(gltf)) {
    if (!ALLOWED_GLTF_TOP_LEVEL_KEYS.has(key)) {
      return { pruned: false, reason: `unsupported-top-level-key:${key}` };
    }
  }
  if (!Array.isArray(gltf.buffers) || gltf.buffers.length !== 1 || gltf.buffers[0]?.uri) {
    return { pruned: false, reason: 'unsupported-buffers' };
  }
  const declaredBufferLength = gltf.buffers[0]?.byteLength;
  if (!Number.isInteger(declaredBufferLength) || declaredBufferLength <= 0 || declaredBufferLength > bin.byteLength) {
    return { pruned: false, reason: 'invalid-declared-buffer-length' };
  }
  if (!Array.isArray(gltf.bufferViews) || !Array.isArray(gltf.accessors) || !Array.isArray(gltf.animations)) {
    return { pruned: false, reason: 'missing-core-arrays' };
  }
  if (gltf.accessors.some((acc) => acc && acc.sparse !== undefined)) {
    return { pruned: false, reason: 'sparse-accessors-unsupported' };
  }
  if (gltf.animations.some((anim) => !anim || typeof anim.name !== 'string' || anim.name.length === 0)) {
    return { pruned: false, reason: 'unnamed-animation-clip' };
  }

  const keepSet = new Set(keepClipNames);
  const keptAnimations = [];
  const matchedNames = new Set();
  for (const anim of gltf.animations) {
    if (keepSet.has(anim.name)) {
      keptAnimations.push(anim);
      matchedNames.add(anim.name);
    }
  }
  if (matchedNames.size !== keepSet.size) {
    return { pruned: false, reason: 'missing-requested-clip' };
  }
  if (keptAnimations.length === 0 || keptAnimations.length >= gltf.animations.length) {
    return { pruned: false, reason: 'nothing-to-prune' };
  }

  const retainedAccessors = new Set();
  const markAccessor = (index) => {
    if (!Number.isInteger(index) || index < 0 || index >= gltf.accessors.length) return false;
    retainedAccessors.add(index);
    return true;
  };

  for (const mesh of gltf.meshes ?? []) {
    if (mesh?.extensions) return { pruned: false, reason: 'mesh-extensions-unsupported' };
    for (const prim of mesh?.primitives ?? []) {
      if (prim?.extensions) return { pruned: false, reason: 'primitive-extensions-unsupported' };
      if (prim?.indices !== undefined && !markAccessor(prim.indices)) {
        return { pruned: false, reason: 'invalid-indices-accessor' };
      }
      for (const accIndex of Object.values(prim?.attributes ?? {})) {
        if (!markAccessor(accIndex)) return { pruned: false, reason: 'invalid-attribute-accessor' };
      }
      for (const target of prim?.targets ?? []) {
        for (const accIndex of Object.values(target ?? {})) {
          if (!markAccessor(accIndex)) return { pruned: false, reason: 'invalid-target-accessor' };
        }
      }
    }
  }
  for (const skin of gltf.skins ?? []) {
    if (skin?.extensions) return { pruned: false, reason: 'skin-extensions-unsupported' };
    if (skin?.inverseBindMatrices !== undefined && !markAccessor(skin.inverseBindMatrices)) {
      return { pruned: false, reason: 'invalid-skin-accessor' };
    }
  }
  for (const anim of keptAnimations) {
    if (anim?.extensions) return { pruned: false, reason: 'animation-extensions-unsupported' };
    for (const sampler of anim?.samplers ?? []) {
      if (sampler?.extensions) return { pruned: false, reason: 'sampler-extensions-unsupported' };
      if (!markAccessor(sampler?.input) || !markAccessor(sampler?.output)) {
        return { pruned: false, reason: 'invalid-sampler-accessor' };
      }
    }
  }

  const retainedBufferViews = new Set();
  const markBufferView = (index) => {
    if (!Number.isInteger(index) || index < 0 || index >= gltf.bufferViews.length) return false;
    const bv = gltf.bufferViews[index];
    if (!bv || bv.buffer !== 0 || bv.extensions) return false;
    const byteOffset = bv.byteOffset ?? 0;
    const byteLength = bv.byteLength;
    if (!Number.isInteger(byteOffset) || byteOffset < 0 || !Number.isInteger(byteLength) || byteLength < 0) {
      return false;
    }
    if (byteOffset + byteLength > declaredBufferLength) return false;
    retainedBufferViews.add(index);
    return true;
  };

  for (const accIndex of retainedAccessors) {
    const acc = gltf.accessors[accIndex];
    if (!acc || acc.extensions) return { pruned: false, reason: 'accessor-extensions-unsupported' };
    if (acc.bufferView !== undefined && !markBufferView(acc.bufferView)) {
      return { pruned: false, reason: 'invalid-accessor-bufferview' };
    }
    const bv = acc.bufferView !== undefined ? gltf.bufferViews[acc.bufferView] : undefined;
    if (!validateAccessorAgainstBufferView(acc, bv)) {
      return { pruned: false, reason: 'accessor-out-of-bounds' };
    }
  }
  for (const image of gltf.images ?? []) {
    if (image?.extensions) return { pruned: false, reason: 'image-extensions-unsupported' };
    if (image?.bufferView !== undefined && !markBufferView(image.bufferView)) {
      return { pruned: false, reason: 'invalid-image-bufferview' };
    }
  }

  const sortedBufferViews = [...retainedBufferViews].sort((a, b) => a - b);
  const bvRemap = new Map();
  const newBufferViews = [];
  const binParts = [];
  let binCursor = 0;

  for (const oldIndex of sortedBufferViews) {
    const bv = gltf.bufferViews[oldIndex];
    const srcOffset = bv.byteOffset ?? 0;
    const slice = bin.subarray(srcOffset, srcOffset + bv.byteLength);
    const alignedOffset = pad4(binCursor);
    if (alignedOffset > binCursor) {
      binParts.push(Buffer.alloc(alignedOffset - binCursor, 0));
      binCursor = alignedOffset;
    }
    bvRemap.set(oldIndex, newBufferViews.length);
    newBufferViews.push({
      ...bv,
      buffer: 0,
      byteOffset: binCursor,
      byteLength: bv.byteLength,
    });
    binParts.push(slice);
    binCursor += bv.byteLength;
  }

  if (binCursor === 0) {
    return { pruned: false, reason: 'empty-retained-bin' };
  }

  const paddedBinLength = pad4(binCursor);
  if (paddedBinLength > binCursor) {
    binParts.push(Buffer.alloc(paddedBinLength - binCursor, 0));
  }
  const newBin = Buffer.concat(binParts, paddedBinLength);

  const sortedAccessors = [...retainedAccessors].sort((a, b) => a - b);
  const accRemap = new Map();
  const newAccessors = [];
  for (const oldIndex of sortedAccessors) {
    const acc = gltf.accessors[oldIndex];
    accRemap.set(oldIndex, newAccessors.length);
    const nextAcc = { ...acc };
    if (nextAcc.bufferView !== undefined) nextAcc.bufferView = bvRemap.get(nextAcc.bufferView);
    newAccessors.push(nextAcc);
  }

  const nextGltf = {
    ...gltf,
    buffers: [{ byteLength: binCursor }],
    bufferViews: newBufferViews,
    accessors: newAccessors,
    animations: keptAnimations.map((anim) => ({
      ...anim,
      samplers: (anim.samplers ?? []).map((sampler) => ({
        ...sampler,
        input: accRemap.get(sampler.input),
        output: accRemap.get(sampler.output),
      })),
    })),
  };

  if (Array.isArray(gltf.meshes)) {
    nextGltf.meshes = gltf.meshes.map((mesh) => ({
      ...mesh,
      primitives: (mesh.primitives ?? []).map((prim) => {
        const nextPrim = { ...prim };
        if (nextPrim.indices !== undefined) nextPrim.indices = accRemap.get(nextPrim.indices);
        if (nextPrim.attributes) {
          const nextAttrs = {};
          for (const [k, v] of Object.entries(nextPrim.attributes)) {
            nextAttrs[k] = accRemap.get(v);
          }
          nextPrim.attributes = nextAttrs;
        }
        if (Array.isArray(nextPrim.targets)) {
          nextPrim.targets = nextPrim.targets.map((target) => {
            const nextTarget = {};
            for (const [k, v] of Object.entries(target)) {
              nextTarget[k] = accRemap.get(v);
            }
            return nextTarget;
          });
        }
        return nextPrim;
      }),
    }));
  }

  if (Array.isArray(gltf.skins)) {
    nextGltf.skins = gltf.skins.map((skin) => (
      skin.inverseBindMatrices !== undefined
        ? { ...skin, inverseBindMatrices: accRemap.get(skin.inverseBindMatrices) }
        : { ...skin }
    ));
  }

  if (Array.isArray(gltf.images)) {
    nextGltf.images = gltf.images.map((image) => (
      image.bufferView !== undefined
        ? { ...image, bufferView: bvRemap.get(image.bufferView) }
        : { ...image }
    ));
  }

  const rawJson = Buffer.from(JSON.stringify(nextGltf), 'utf8');
  const paddedJsonLength = pad4(rawJson.byteLength);
  const jsonChunk = paddedJsonLength === rawJson.byteLength
    ? rawJson
    : Buffer.concat([rawJson, Buffer.alloc(paddedJsonLength - rawJson.byteLength, 0x20)], paddedJsonLength);

  const totalLength = 12 + 8 + jsonChunk.byteLength + 8 + newBin.byteLength;
  const output = Buffer.allocUnsafe(totalLength);
  output.writeUInt32LE(GLB_MAGIC, 0);
  output.writeUInt32LE(GLB_VERSION, 4);
  output.writeUInt32LE(totalLength, 8);
  output.writeUInt32LE(jsonChunk.byteLength, 12);
  output.writeUInt32LE(CHUNK_JSON, 16);
  jsonChunk.copy(output, 20);
  const binHeaderOffset = 20 + jsonChunk.byteLength;
  output.writeUInt32LE(newBin.byteLength, binHeaderOffset);
  output.writeUInt32LE(CHUNK_BIN, binHeaderOffset + 4);
  newBin.copy(output, binHeaderOffset + 8);

  const verify = parseGlb(output);
  if (!verify.ok || !verifyRemappedGltfIntegrity(verify.gltf, keptAnimations.length, verify.bin.byteLength)) {
    return { pruned: false, reason: 'self-verification-failed' };
  }
  if (output.byteLength >= buffer.byteLength) {
    return { pruned: false, reason: 'not-smaller' };
  }

  return {
    pruned: true,
    buffer: output,
    originalBytes: buffer.byteLength,
    prunedBytes: output.byteLength,
    keptClips: keptAnimations.map((a) => a.name),
    droppedCount: gltf.animations.length - keptAnimations.length,
  };
}

/**
 * Build-time entrypoint: prunes unused animations ONLY from a distinct built `dist/` copy of
 * `quaternius-casual2-male.glb`, never modifying `public/`. Always fails open on dynamic usage,
 * symlinked/overlapping paths (including case-insensitive filesystems), or any binary anomaly.
 */
export function pruneCharacterGlb({
  rootDir,
  outDir,
  publicDir,
  moduleFiles,
  virtualModules,
  htmlContents,
  hasUnanalyzedJsAssets = false,
  characterRelPath = DEFAULT_CHARACTER_REL_PATH,
  env = process.env,
} = {}) {
  const toggle = env?.LP_PRUNE_CHARACTER_GLB;
  if (toggle === '0' || toggle === 'false') {
    return { pruned: false, reason: 'disabled-by-env' };
  }
  if (!rootDir || !outDir) {
    return { pruned: false, reason: 'missing-paths' };
  }

  const resolvedRoot = resolve(rootDir);
  const resolvedOut = resolve(outDir);
  const resolvedPublic = resolve(publicDir || join(resolvedRoot, 'public'));
  const targetPath = resolve(resolvedOut, characterRelPath);
  const relFromOut = relative(resolvedOut, targetPath);
  if (relFromOut.startsWith('..') || relFromOut === '' || targetPath === resolvedOut) {
    return { pruned: false, reason: 'unsafe-target-path' };
  }

  if (hasSymlinkBetween(resolvedOut, targetPath)) {
    return { pruned: false, reason: 'target-or-parent-symlink' };
  }

  let stat;
  try {
    stat = lstatSync(targetPath);
  } catch {
    return { pruned: false, reason: 'target-absent' };
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    return { pruned: false, reason: 'target-not-regular-file' };
  }

  // Confirm target stays strictly inside real `outDir` and shares no path or inode with `publicDir`.
  let realOut, realTarget;
  try {
    realOut = realpathSync(resolvedOut);
    realTarget = realpathSync(targetPath);
  } catch {
    return { pruned: false, reason: 'realpath-failed' };
  }
  if (!isSameOrInside(realTarget, realOut)) {
    return { pruned: false, reason: 'target-escapes-outdir' };
  }
  try {
    const realPublic = realpathSync(resolvedPublic);
    if (isSameOrInside(realTarget, realPublic) || isSameOrInside(realOut, realPublic)) {
      return { pruned: false, reason: 'target-overlaps-public-dir' };
    }
  } catch {
    // publicDir does not exist.
  }
  if (overlapsPublicByInode(resolvedOut, targetPath, resolvedPublic, characterRelPath)) {
    return { pruned: false, reason: 'target-overlaps-public-dir' };
  }

  let originalBuffer;
  try {
    originalBuffer = readFileSync(targetPath);
  } catch {
    return { pruned: false, reason: 'target-read-failed' };
  }

  const parsed = parseGlb(originalBuffer);
  if (!parsed.ok) return { pruned: false, reason: parsed.reason };
  const rawAnimations = parsed.gltf.animations ?? [];
  if (!rawAnimations.length) return { pruned: false, reason: 'no-animations-in-glb' };
  if (rawAnimations.some((anim) => !anim || typeof anim.name !== 'string' || anim.name.length === 0)) {
    return { pruned: false, reason: 'unnamed-animation-clip' };
  }
  const availableClips = rawAnimations.map((anim) => anim.name);

  const usage = detectUsedCharacterAnimations(resolvedRoot, availableClips, {
    outDir: resolvedOut,
    publicDir: resolvedPublic,
    moduleFiles,
    virtualModules,
    htmlContents,
    hasUnanalyzedJsAssets,
  });
  if (!usage.safe) {
    return { pruned: false, reason: usage.reason };
  }

  const result = pruneGlbAnimations(originalBuffer, usage.clips);
  if (!result.pruned) return result;

  // Atomic replacement inside `outDir` using exclusive temp-file creation (`wx`), preserving exact
  // permission bits (including special bits and `0000`) independently of umask. Fail open if exact
  // mode preservation fails rather than silently dropping special bits.
  const fullMode = stat.mode & 0o7777;
  const basicMode = stat.mode & 0o777;
  const tempPath = join(dirname(targetPath), `.prune-${process.pid}-${randomBytes(8).toString('hex')}.glb.tmp`);
  try {
    writeFileSync(tempPath, result.buffer, { flag: 'wx', mode: basicMode });
    chmodSync(tempPath, fullMode);
    if ((lstatSync(tempPath).mode & 0o7777) !== fullMode) {
      throw new Error('mode-mismatch');
    }
    renameSync(tempPath, targetPath);
  } catch {
    try { rmSync(tempPath, { force: true }); } catch { /* ignore */ }
    return { pruned: false, reason: 'write-failed' };
  }

  return result;
}
