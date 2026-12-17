import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { extname, join, relative, resolve, sep } from 'node:path';

export const CAPABILITY_SIDECAR_REL = '.vite/loopit-modules.json';

export const CAPABILITY_SIDECAR_LIMITS = Object.freeze({
  schemaVersion: 1,
  maxEntryChunks: 32,
  maxEmittedChunks: 128,
  maxEmittedStyles: 32,
  maxModules: 512,
  maxPackages: 64,
  maxRuntimeImports: 64,
  maxExternalSpecifiers: 64,
  maxPathLength: 256,
  maxPackageLength: 128,
  maxRuntimeImportLength: 128,
  maxSourceBytes: 2 * 1024 * 1024,
});

const CODE_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const STYLE_EXTS = new Set(['.css']);
const RUNTIME_PKG = '@seedleap/loopit-runtime';
const RUNTIME_PKGS = new Set([RUNTIME_PKG, '@seedleap-ai/loopit-runtime']);
const WORKER_PREFIX = 'assets/loopit-worker-';
const normalizePackageName = (pkg) => (RUNTIME_PKGS.has(pkg) ? RUNTIME_PKG : pkg);

const toPosix = (p) => (sep === '/' ? p : p.split(sep).join('/'));
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

function stripQuery(id) {
  const q = id.indexOf('?');
  const h = id.indexOf('#');
  let end = id.length;
  if (q !== -1 && q < end) end = q;
  if (h !== -1 && h < end) end = h;
  return id.slice(0, end);
}

function packageNameFromSpecifier(specifier) {
  if (!specifier || specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('\0')) return null;
  if (specifier.startsWith('node:') || specifier.startsWith('http://') || specifier.startsWith('https://')) return null;
  const parts = specifier.split('/');
  if (specifier.startsWith('@')) {
    return parts.length >= 2 && parts[1] ? `${parts[0]}/${parts[1]}` : null;
  }
  return parts[0] || null;
}

function packageNameFromNodeModulesPath(filePath) {
  const posixPath = toPosix(filePath);
  const marker = '/node_modules/';
  const idx = posixPath.lastIndexOf(marker);
  if (idx === -1) return null;
  const rest = posixPath.slice(idx + marker.length);
  return packageNameFromSpecifier(rest);
}

function canonicalDir(dir) {
  const abs = resolve(dir);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

function resolveWorkspaceRel(rawId, resolvedRoot) {
  const cleanId = stripQuery(rawId);
  if (!cleanId || cleanId.startsWith('\0')) return null;
  const ext = extname(cleanId).toLowerCase();
  const isCode = CODE_EXTS.has(ext);
  const isStyle = STYLE_EXTS.has(ext);
  if (!isCode && !isStyle) return null;
  const nmPkg = packageNameFromNodeModulesPath(cleanId);
  if (nmPkg) return { kind: 'pkg', pkg: nmPkg, cleanId, isCode, isStyle };

  let absPath;
  try {
    absPath = realpathSync(resolve(cleanId));
  } catch {
    return null;
  }
  if (!absPath.startsWith(resolvedRoot + sep)) return null;
  const relPosix = toPosix(relative(resolvedRoot, absPath));
  if (!relPosix || relPosix.startsWith('..') || relPosix.startsWith('node_modules/') || relPosix.includes('/node_modules/')) {
    return null;
  }
  return { kind: 'workspace', absPath, relPosix, cleanId, isCode, isStyle };
}

function collectRuntimeImportEntries(specifier, bindings, out) {
  for (const pkg of RUNTIME_PKGS) {
    if (specifier === pkg) {
      for (const binding of bindings) {
        if (typeof binding === 'string' && binding) out.add(binding);
      }
      return;
    }
    if (specifier.startsWith(`${pkg}/`)) {
      const subpath = specifier.slice(pkg.length + 1);
      if (subpath) out.add(`subpath:${subpath}`);
      for (const binding of bindings) {
        if (typeof binding === 'string' && binding && binding !== '*') {
          out.add(`${subpath}:${binding}`);
        }
      }
      return;
    }
  }
}

function recordWorkspaceHash(target, sourceHashes, destMap) {
  if (destMap.has(target.relPosix)) return;
  const recorded = sourceHashes.get(target.absPath);
  if (recorded) {
    destMap.set(target.relPosix, { path: target.relPosix, sha256: recorded.sha256, bytes: recorded.bytes });
    return;
  }
  try {
    const bytes = readFileSync(target.absPath);
    if (bytes.length > CAPABILITY_SIDECAR_LIMITS.maxSourceBytes) return;
    destMap.set(target.relPosix, { path: target.relPosix, sha256: sha256(bytes), bytes: bytes.length });
  } catch {
    // Skip unreadable file rather than failing the build.
  }
}

function collectBundleChunks(bundle, state, options) {
  const { isWorker, resolvedRoot, sourceHashes } = options;
  const chunkByFile = new Map();
  const entryChunks = [];
  for (const item of Object.values(bundle)) {
    if (!item || typeof item.fileName !== 'string') continue;
    if (!isWorker && item.type === 'asset' && /\.css$/i.test(item.fileName)) {
      state.emittedStyleFiles.add(item.fileName);
      continue;
    }
    if (item.type !== 'chunk') continue;
    if (!isWorker && item.fileName.startsWith(WORKER_PREFIX)) continue;
    chunkByFile.set(item.fileName, item);
    if (item.isEntry) entryChunks.push(item);
  }
  if (entryChunks.length === 0) return false;

  const visited = new Set();
  const queue = [...entryChunks];
  for (const chunk of entryChunks) visited.add(chunk.fileName);
  while (queue.length > 0) {
    const chunk = queue.shift();
    for (const dep of [...(chunk.imports || []), ...(chunk.dynamicImports || [])]) {
      if (chunkByFile.has(dep) && !visited.has(dep)) {
        visited.add(dep);
        queue.push(chunkByFile.get(dep));
      }
    }
  }

  for (const fileName of visited) {
    const chunk = chunkByFile.get(fileName);
    if (isWorker) state.workerChunkFiles.add(fileName);
    else {
      state.emittedChunkFiles.add(fileName);
      if (chunk.isEntry) state.entryChunkFiles.add(fileName);
    }

    // Authoritative Rollup external imports & post-tree-shaking runtime bindings (production LP_RUNTIME_MODE=external).
    // Embedded builds inline the SDK before generateBundle; they still record `@seedleap/loopit-runtime` in `packages`
    // and all rendered workspace `modules`, while leaving binding-level `runtime_imports` empty (matching requiresGameRendering).
    for (const imp of chunk.imports || []) {
      if (chunkByFile.has(imp)) continue;
      state.externalSpecifiers.add(imp);
      const pkg = packageNameFromSpecifier(imp);
      if (pkg) state.packages.add(normalizePackageName(pkg));
    }
    const importedBindings = chunk.importedBindings || {};
    for (const [specifier, bindings] of Object.entries(importedBindings)) {
      if (chunkByFile.has(specifier)) continue;
      state.externalSpecifiers.add(specifier);
      const pkg = packageNameFromSpecifier(specifier);
      if (pkg) state.packages.add(normalizePackageName(pkg));
      if (Array.isArray(bindings)) {
        collectRuntimeImportEntries(specifier, bindings, state.runtimeImports);
      }
    }

    for (const [rawId, mod] of Object.entries(chunk.modules || {})) {
      if (!rawId || rawId.startsWith('\0') || !mod) continue;
      const target = resolveWorkspaceRel(rawId, resolvedRoot);
      if (!target) continue;
      if (target.isCode && !(mod.renderedLength > 0)) continue;
      if (target.isStyle && !(mod.originalLength > 0)) continue;

      if (target.kind === 'pkg') {
        state.packages.add(normalizePackageName(target.pkg));
        continue;
      }

      recordWorkspaceHash(target, sourceHashes, state.moduleMap);
    }
  }
  return true;
}

function emptyState() {
  return {
    hasMain: false,
    entryChunkFiles: new Set(),
    emittedChunkFiles: new Set(),
    emittedStyleFiles: new Set(),
    workerChunkFiles: new Set(),
    moduleMap: new Map(),
    packages: new Set(),
    runtimeImports: new Set(),
    externalSpecifiers: new Set(),
  };
}

/**
 * Creates coordinated main + worker Vite plugins that record the rendered module graph,
 * bundled/external packages, and authoritative external Loopit runtime imports into
 * `dist/.vite/loopit-modules.json`.
 *
 * Strictly private: `publication-files.ts` and `checkpoint.ts` ignore `.vite/`, and `publicPath`
 * rejects dot-prefixed segments, so this file can never be published to the public CDN.
 * Fail-open: errors warn and never fail a build.
 */
export function createCapabilitySidecar(options = {}) {
  const runtimeMode = options.runtimeMode === 'external' ? 'external' : 'embedded';
  let resolvedRoot = canonicalDir(process.cwd());
  let resolvedOutDir = resolve(process.cwd(), 'dist');
  let state = emptyState();
  const sourceHashes = new Map();

  const makePreObserver = (name) => ({
    name,
    apply: 'build',
    enforce: 'pre',
    configResolved(config) {
      resolvedRoot = canonicalDir(config.root || process.cwd());
    },
    transform(code, id) {
      try {
        if (typeof code !== 'string' || !id || id.startsWith('\0') || id !== stripQuery(id)) return null;
        const target = resolveWorkspaceRel(id, resolvedRoot);
        if (!target || target.kind !== 'workspace' || sourceHashes.has(target.absPath)) return null;
        const bytes = Buffer.from(code, 'utf8');
        if (bytes.length <= CAPABILITY_SIDECAR_LIMITS.maxSourceBytes) {
          sourceHashes.set(target.absPath, { sha256: sha256(bytes), bytes: bytes.length });
        }
      } catch {
        // Never interfere with module loading.
      }
      return null;
    },
  });

  const mainPre = {
    ...makePreObserver('loopit-capability-sidecar-pre'),
    buildStart() {
      state = emptyState();
      sourceHashes.clear();
    },
  };

  const mainPost = {
    name: 'loopit-capability-sidecar',
    apply: 'build',
    enforce: 'post',
    configResolved(config) {
      resolvedRoot = canonicalDir(config.root || process.cwd());
      resolvedOutDir = resolve(config.root || process.cwd(), config.build?.outDir || 'dist');
    },
    generateBundle(_outputOptions, bundle) {
      try {
        if (collectBundleChunks(bundle, state, { isWorker: false, resolvedRoot, sourceHashes })) {
          state.hasMain = true;
        }
      } catch (error) {
        state.hasMain = false;
        console.warn(`[loopit-capability-sidecar] skipped: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
    closeBundle() {
      if (!state.hasMain) return;
      try {
        const L = CAPABILITY_SIDECAR_LIMITS;
        let truncated = false;
        const hashFiles = (files, maxCount) => {
          const hashed = [];
          for (const file of [...files].sort()) {
            const posixFile = toPosix(file);
            if (!posixFile || posixFile.length > L.maxPathLength) { truncated = true; continue; }
            const full = join(resolvedOutDir, file);
            if (!existsSync(full)) continue;
            hashed.push({ file: posixFile, sha256: sha256(readFileSync(full)) });
          }
          if (hashed.length > maxCount) { truncated = true; return hashed.slice(0, maxCount); }
          return hashed;
        };
        const boundStrings = (values, maxCount, maxLen) => {
          const kept = [];
          for (const v of [...values].sort()) {
            if (!v || v.length > maxLen) { truncated = true; continue; }
            kept.push(v);
          }
          if (kept.length > maxCount) { truncated = true; return kept.slice(0, maxCount); }
          return kept;
        };
        const entryChunks = hashFiles(state.entryChunkFiles, L.maxEntryChunks);
        if (entryChunks.length === 0) return;
        const emittedChunks = hashFiles(new Set([...state.emittedChunkFiles, ...state.workerChunkFiles]), L.maxEmittedChunks);
        const emittedStyles = hashFiles(state.emittedStyleFiles, L.maxEmittedStyles);
        const rawModules = [...state.moduleMap.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
        const modules = [];
        for (const m of rawModules) {
          if (!m.path || m.path.length > L.maxPathLength) { truncated = true; continue; }
          modules.push(m);
        }
        if (modules.length > L.maxModules) truncated = true;
        const packages = boundStrings(state.packages, L.maxPackages, L.maxPackageLength);
        const runtimeImports = boundStrings(state.runtimeImports, L.maxRuntimeImports, L.maxRuntimeImportLength);
        const externalSpecifiers = boundStrings(state.externalSpecifiers, L.maxExternalSpecifiers, L.maxPathLength);

        const sidecar = {
          schema_version: L.schemaVersion,
          built_at: new Date().toISOString(),
          mode: runtimeMode,
          entry_chunks: entryChunks,
          emitted_chunks: emittedChunks,
          emitted_styles: emittedStyles,
          modules: modules.slice(0, L.maxModules),
          packages,
          runtime_imports: runtimeImports,
          external_specifiers: externalSpecifiers,
          truncated,
        };
        const outPath = join(resolvedOutDir, CAPABILITY_SIDECAR_REL);
        mkdirSync(join(resolvedOutDir, '.vite'), { recursive: true });
        writeFileSync(outPath, JSON.stringify(sidecar, null, 2) + '\n', 'utf-8');
      } catch (error) {
        console.warn(`[loopit-capability-sidecar] write skipped: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        state = emptyState();
        sourceHashes.clear();
      }
    },
  };

  const workerPre = makePreObserver('loopit-capability-sidecar-worker-pre');
  const workerPost = {
    name: 'loopit-capability-sidecar-worker',
    apply: 'build',
    enforce: 'post',
    generateBundle(_outputOptions, bundle) {
      try {
        collectBundleChunks(bundle, state, { isWorker: true, resolvedRoot, sourceHashes });
      } catch (error) {
        console.warn(`[loopit-capability-sidecar] worker skipped: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
  };

  return {
    plugins: [mainPre, mainPost],
    workerPlugins: [workerPre, workerPost],
  };
}

export function capabilitySidecarPlugin(options = {}) {
  return createCapabilitySidecar(options).plugins;
}
