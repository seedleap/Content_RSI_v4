import { createRequire } from 'node:module'
import { defineConfig, loadEnv, normalizePath, type Plugin } from 'vite'
import react from '@vitejs/plugin-react-swc'
import { loopitCodegen, loopitRuntimeDefines } from '@seedleap/loopit-codegen/vite'
import { babylonCdnCandidate } from './scripts/babylon-vendors.mjs'
import { isolateClassicGameEntry, workerBaseIdentifier } from './scripts/isolate-classic-entry.mjs'
import { pruneCharacterGlb } from './scripts/prune-character-glb.mjs'
import { createCapabilitySidecar } from './scripts/capability-sidecar.mjs'

const workerEntryPrefix = 'assets/loopit-worker-'

// ─────────────────────────────────────────────────────────────────────────
// Hot-update plugin chain ported from leap_flow.channel
// services/loopit/core/scaffold/templates/vite.config.ts (v7 unified
// manifest era, contract @0.1.3). Keep this file in lockstep with that
// source AND with templates/loopit-lite/scaffold/templates/vite.config.ts
// (same content; only the vendorBase default differs — lite uses the
// __VENDOR_CDN_BASE_DEFAULT__ scaffold placeholder, standard hardcodes the
// US CDN since it is cp-deployed without a scaffold pass).
//
// carmack deltas vs leap_flow (intentional, documented):
//  - no pruneAssetIntermediates plugin — carmack prunes via the agent-side
//    distAssetPrune tool instead (src/tools/distAssetPrune.ts).
//  - stampMetadata additionally stamps `contractPkgVersionLock` (from
//    LP_CONTRACT_PKG_LOCK) and `runtimeMode` (from LP_RUNTIME_MODE):
//    leap_flow stamps those at scaffold time, carmack's standard template
//    is cp-based with no scaffold pass, so the template metadata ships
//    valid-JSON neutral defaults and EVERY env-dependent field is stamped
//    at build time.
// ─────────────────────────────────────────────────────────────────────────

declare const process: {
  cwd(): string
  env: Record<string, string | undefined>
}

const normalizeAssetRefs = (content: string) =>
  content.replace(/(["'`])\.?\/assets\//g, '$1assets/')

const pruneCharacterGlbPlugin = (): Plugin => {
  const nodeRequire = createRequire(import.meta.url)
  const path = nodeRequire('node:path') as any
  let resolvedOutDir = 'dist'
  let resolvedRoot = process.cwd()
  let resolvedPublicDir = path.resolve(process.cwd(), 'public')
  let copyPublicDir = true
  let wroteBundle = false
  const bundledModules = new Set<string>()
  const virtualModules: Array<{ id: string; code: string | null }> = []
  const bundledHtml: string[] = []
  let hasUnanalyzedJsAssets = false
  return {
    name: 'loopit-prune-character-glb',
    apply: 'build',
    enforce: 'post',
    configResolved(config: { root: string; publicDir: string; build: { outDir: string; copyPublicDir?: boolean } }) {
      resolvedOutDir = path.resolve(config.root, config.build.outDir)
      resolvedRoot = config.root
      resolvedPublicDir = config.publicDir ? path.resolve(config.root, config.publicDir) : path.resolve(config.root, 'public')
      copyPublicDir = config.build.copyPublicDir !== false
    },
    buildStart() {
      wroteBundle = false
      bundledModules.clear()
      virtualModules.length = 0
      bundledHtml.length = 0
      hasUnanalyzedJsAssets = false
    },
    generateBundle(_, bundle) {
      for (const file of Object.values(bundle)) {
        if (file.type === 'chunk') {
          for (const [id, mod] of Object.entries(file.modules ?? {})) {
            if (id.startsWith('\0')) {
              if ((mod?.renderedLength ?? 0) > 0) {
                const info = typeof this.getModuleInfo === 'function' ? this.getModuleInfo(id) : null
                virtualModules.push({ id, code: typeof info?.code === 'string' ? info.code : null })
              }
            } else {
              bundledModules.add(id)
            }
          }
        } else if (file.type === 'asset') {
          if (file.fileName.endsWith('.html') && typeof file.source === 'string') {
            bundledHtml.push(file.source)
          } else if (/\.[cm]?js$/i.test(file.fileName)) {
            // Emitted JS assets (such as Vite Web Workers) have separate module graphs; fail open.
            hasUnanalyzedJsAssets = true
          }
        }
      }
    },
    writeBundle() { wroteBundle = true },
    closeBundle() {
      if (!wroteBundle || !copyPublicDir) return
      try {
        const res = pruneCharacterGlb({
          rootDir: resolvedRoot,
          outDir: resolvedOutDir,
          publicDir: resolvedPublicDir,
          moduleFiles: [...bundledModules],
          virtualModules,
          htmlContents: bundledHtml,
          hasUnanalyzedJsAssets,
        })
        if (res.pruned) {
          // eslint-disable-next-line no-console
          console.info(
            `[loopit-prune-character-glb] kept ${res.keptClips.length} clips, dropped ${res.droppedCount} (${res.originalBytes} -> ${res.prunedBytes} bytes)`
          )
        }
      } catch (error) {
        // Fail open: never block a game build if optional animation pruning cannot run.
        // eslint-disable-next-line no-console
        console.warn(`[loopit-prune-character-glb] skipped: ${(error as Error).message}`)
      }
    },
  }
}

const stripLeadingSlashFromAssets = (): Plugin => {
  let shouldStrip = true
  return {
    name: 'strip-leading-slash-from-assets',
    enforce: 'post',
    configResolved(config) {
      const base = config.base ?? './'
      shouldStrip = base === './' || base === '' || base === '/'
    },
    transformIndexHtml(html: string) {
      return shouldStrip ? normalizeAssetRefs(html) : html
    },
    generateBundle(_, bundle) {
      if (!shouldStrip) return
      Object.values(bundle).forEach((file) => {
        if (file.type === 'chunk') {
          file.code = normalizeAssetRefs(file.code)
        } else if (file.type === 'asset' && typeof file.source === 'string') {
          file.source = normalizeAssetRefs(file.source)
        }
      })
    },
  }
}

const normalizeAssetRequestAtSign = (url: string): string => {
  const [pathname, query = ''] = url.split('?', 2)
  const isAssetsPath = pathname.startsWith('/assets/') || pathname.startsWith('assets/')
  if (!isAssetsPath || !/%40/i.test(pathname)) return url
  const normalizedPath = pathname.replace(/%40/gi, '@')
  return query ? `${normalizedPath}?${query}` : normalizedPath
}

const decodeEncodedAtInAssetsPath = (): Plugin => ({
  name: 'decode-encoded-at-in-assets-path',
  configureServer(server) {
    server.middlewares.use((req: any, _res, next) => {
      if (typeof req.url === 'string') {
        req.url = normalizeAssetRequestAtSign(req.url)
      }
      next()
    })
  },
  configurePreviewServer(server) {
    server.middlewares.use((req: any, _res, next) => {
      if (typeof req.url === 'string') {
        req.url = normalizeAssetRequestAtSign(req.url)
      }
      next()
    })
  },
})

// Single source of truth for hot-update loading: the project ships ONE HTML
// template used by both dev and prod. The bootstrap shell logic lives in
// `loopit-bootstrap-loader.html` (a snippet, NOT a complete HTML), which this
// plugin reads and INLINES into the HTML's <head> at transformIndexHtml time.
// The IIFE is gated on `__LP_RUNTIME_MODE__`:
//
//   - 'external' → IIFE engages: fetch manifest → SRI-load vendor + runtime
//                   IIFE → inject project entry. Plugin also strips vendor
//                   <script data-lp-vendor> tags and vite's emitted entry
//                   <script type="module" src="..."> tag (bootstrap loads
//                   them via manifest).
//   - 'embedded'/'dev' → IIFE early-returns. Vendor scripts + vite entry
//                        script load normally.
//
// Activation:
//   - vite build with LP_RUNTIME_MODE=external (set by package.json build
//     script) → external mode (production hot-update flow).
//   - vite dev (default) → embedded mode (HMR via vite entry).
//   - vite dev with LP_DEV_BOOTSTRAP=1 → external mode (test bootstrap flow
//     locally; HMR disabled in that path).
const loopitBootstrapInject = (
  externalizeRuntime: boolean,
  loadedEnv?: Record<string, string | undefined>,
): Plugin => {
  const nodeRequire = createRequire(import.meta.url)
  const fs = nodeRequire('node:fs') as any
  const path = nodeRequire('node:path') as any
  const readEnv = (key: string): string => (process.env[key] || loadedEnv?.[key] || '').trim()

  // Cache loader source so dev mode doesn't re-read the file on every
  // transformIndexHtml call (vite invokes per request in dev).
  let loaderSrcCache: string | null = null
  const readLoader = (cwd: string): string | null => {
    if (loaderSrcCache !== null) return loaderSrcCache
    const loaderPath = path.resolve(cwd, 'loopit-bootstrap-loader.html')
    if (!fs.existsSync(loaderPath)) return null
    loaderSrcCache = fs.readFileSync(loaderPath, 'utf-8') as string
    return loaderSrcCache
  }

  const escapeHtmlAttr = (value: string): string =>
    value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

  const serializeJsString = (value: string): string =>
    JSON.stringify(value).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')

  const resolveManifestPreloadUrl = (root: string): string | null => {
    let candidate = readEnv('LP_MANIFEST_URL')
    if (!candidate) {
      try {
        const metaPath = path.resolve(root, 'public/loopit-project-metadata.json')
        if (fs.existsSync(metaPath)) {
          const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8')) as { manifestUrl?: unknown }
          if (typeof meta.manifestUrl === 'string') candidate = meta.manifestUrl.trim()
        }
      } catch { /* ignore malformed template metadata */ }
    }
    if (!candidate || candidate.startsWith('__LP_')) return null
    try {
      const parsed = new URL(candidate)
      if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password) {
        return null
      }
      return parsed.href
    } catch {
      return null
    }
  }

  let resolvedRoot = process.cwd()
  let isServe = false

  return {
    name: 'loopit-bootstrap-inject',
    enforce: 'post',
    configResolved(config: { root: string; command?: string }) {
      resolvedRoot = config.root
      isServe = config.command === 'serve'
    },
    transformIndexHtml(html, { path: htmlPath, chunk }) {
      const effectiveExternal = externalizeRuntime || (isServe && readEnv('LP_DEV_BOOTSTRAP') === '1')
      const mode: 'external' | 'embedded' = effectiveExternal ? 'external' : 'embedded'
      const loaderSrc = readLoader(resolvedRoot)
      if (loaderSrc == null) {
        if (effectiveExternal) {
          throw new Error(
            'loopit-bootstrap-loader.html missing at workspace root but external mode ' +
            'is active. The agent build tool self-heals this from the project template; ' +
            'if you hit this manually, copy the file from the template root.'
          )
        }
        // Local dev without the template file (e.g. standalone testing) — skip.
        return html
      }
      const manifestUrl = mode === 'external' ? resolveManifestPreloadUrl(resolvedRoot) : null
      // Strip the loader's HTML comment header first so the production HTML
      // doesn't ship design notes and placeholder replacements target only code.
      const stampedStripped = loaderSrc
        .replace(/^<!--[\s\S]*?-->\s*/, '')
        .replace(/__LP_RUNTIME_MODE__/g, mode)
        .replace(/"__LP_FALLBACK_RUNTIME_URL__"/g, () => serializeJsString(
          readEnv('LP_FALLBACK_RUNTIME_URL') ||
          'https://cdn-cf.loopit.me/loopit/hot-update/baseline/0.6.0-af9bc75ba54b/loopit-runtime.baseline.global.js'))
        .replace(/"__LP_DEFAULT_CHANNEL__"/g, () => serializeJsString(readEnv('LP_DEFAULT_CHANNEL') || 'stable'))
        .replace(/"__LP_MANIFEST_URL__"/g, () => serializeJsString(manifestUrl || ''))

      // Only a built external game whose entry includes the managed Room Kit
      // opts in. A custom Colyseus client can have the same deployment file.
      const kit = normalizePath(path.resolve(process.cwd(), 'src/room/managedSession.ts'))
      const usesKit = externalizeRuntime && htmlPath === '/index.html' && (chunk?.modules[kit]?.renderedLength ?? 0) > 0
      let managedColyseus = false
      if (usesKit) {
        try {
          const marker = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'public/colyseus.json'), 'utf-8'))
          managedColyseus = marker.version === 1 && marker.provider === 'loopit-colyseus-platform' &&
            (marker.serverDir === 'server' || marker.serverDir === 'src/server') && Object.keys(marker).length === 3
        } catch { /* Not a standard Colyseus deployment. */ }
      }
      const standardKit = managedColyseus && chunk?.modules[kit]?.renderedExports.includes('createStandardRoomKitSession') === true
      const managedMarker = managedColyseus
        ? '<script>globalThis.__LoopitManagedColyseus__ = true;</script>\n' +
          (standardKit ? '<meta name="loopit-standard-room-kit" content="1">\n' : '')
        : ''

      // Let the HTML preload scanner fetch the game's classic IIFE entry script
      // at t=0, instead of waiting for metadata -> manifest -> vendors -> runtime.
      // Cache-key parity: stripLeadingSlashFromAssets rewrites `./assets/...` to
      // `assets/...` (resolving to the same URL as stampMetadata's `meta.entry.js`)
      // and stampMetadata omits `meta.entry.integrity`, matching `as="script"
      // crossorigin="anonymous"` so Chromium and WebKit reuse this preload cleanly.
      // (manifest.json is fetched in parallel from JS via __LP_MANIFEST_URL__ to
      // avoid WebKit's same-origin <link rel="preload" as="fetch"> duplicate bug.)
      let entryPreload = ''
      if (mode === 'external' && chunk && typeof chunk.fileName === 'string' && chunk.fileName) {
        const entryHref = `./${chunk.fileName.replace(/^\.?\/+/, '')}`
        entryPreload = `<link rel="preload" href="${escapeHtmlAttr(entryHref)}" as="script" crossorigin="anonymous">\n`
      }

      // Inject before </head>. The closing tag may have whitespace variations.
      let result = html.replace(/<\/head>/i, () => managedMarker + entryPreload + stampedStripped + '\n</head>')

      if (mode === 'external') {
        // Strip vendor scripts marked by injectVendorScripts (data-lp-vendor).
        // In external mode, vendors load via manifest, not inline.
        result = result.replace(/\s*<script\b[^>]*\bdata-lp-vendor\b[^>]*><\/script>/gi, '')
        // Strip vite's emitted entry script. In external mode, bootstrap IIFE
        // injects the entry via manifest. Match both dev-mode (/src/...) and
        // built (/assets/...) shapes.
        result = result.replace(
          /\s*<script\b[^>]*\btype="module"[^>]*\bsrc="[^"]+"[^>]*><\/script>/gi, ''
        )
      }
      return result
    },
  }
}

// Single owner of dist/loopit-project-metadata.json's variable fields at
// vite closeBundle (the final hook).
//
// 1) Per-request env-dependent (runtimeAPILevel / authoringAPILevel /
//    bridgeAPILevel / manifestUrl / manifestChannel / referenceRuntimeVersion
//    / contractPkgVersionLock / runtimeMode). Sourced from process.env LP_*
//    which the agent build tool injects per session (src/hot-update/env.ts).
//
// 2) Publish-time facts (entry.js / entry.css[] / projectId). Sourced from
//    vite's `.vite/manifest.json` (entry chunk filename + css list) and
//    workspace `.env` (`project_id`). Filename-only, no SRI hash compute on
//    bundle-local resources — entry.js and CSS are served from the same
//    origin as the bootstrap HTML. Vendor + runtime SRI (in the manifest)
//    stay — those are cross-origin and SRI is genuine defense there.
//
// public/loopit-project-metadata.json is intentionally NOT mutated — that's
// the template's input copy, gets re-stamped each build via this plugin.
// Anyone debugging should look at dist/ for the shipping values.
type EmergencySdkScript = { url: string; integrity: string }
type EmergencyFallbackManifest = {
  apiLevel?: number
  runtime: EmergencySdkScript
  vendor: Record<string, EmergencySdkScript>
  scene3d?: EmergencySdkScript
}

const SRI_SHA384_RE = /^sha384-[A-Za-z0-9+/]{64}$/

function parseEmergencySdkScript(raw: unknown, label: string): EmergencySdkScript {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`[loopit-stamp-metadata] Invalid ${label}: expected object`)
  }
  const { url, integrity } = raw as { url?: unknown; integrity?: unknown }
  if (typeof url !== 'string' || !url.startsWith('https://')) {
    throw new Error(`[loopit-stamp-metadata] Invalid ${label}.url: expected https:// URL`)
  }
  let normalizedUrl: string
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
      throw new Error('disallowed-url')
    }
    normalizedUrl = parsed.href
  } catch {
    throw new Error(`[loopit-stamp-metadata] Invalid ${label}.url: malformed or disallowed URL`)
  }
  if (typeof integrity !== 'string' || !SRI_SHA384_RE.test(integrity)) {
    throw new Error(`[loopit-stamp-metadata] Invalid ${label}.integrity: expected sha384 SRI`)
  }
  return { url: normalizedUrl, integrity }
}

function resolveFallbackManifestEnv(
  processEnv: Record<string, string | undefined>,
  fileEnv: Record<string, string | undefined>,
): { value: string | undefined; envKey: string } {
  for (const [source, key] of [
    [processEnv, 'LP_FALLBACK_MANIFEST'],
    [fileEnv, 'LP_FALLBACK_MANIFEST'],
    [processEnv, 'LP_GAME_RENDERING_FALLBACK'],
    [fileEnv, 'LP_GAME_RENDERING_FALLBACK'],
  ] as const) {
    const raw = source[key]?.trim()
    if (!raw) continue
    if (raw === 'none' || raw === 'off') return { value: undefined, envKey: key }
    return { value: raw, envKey: key }
  }
  return { value: undefined, envKey: 'LP_FALLBACK_MANIFEST' }
}

function parseFallbackManifest(rawBase64: string | undefined, envKey: string): EmergencyFallbackManifest | undefined {
  const trimmed = rawBase64?.trim()
  if (!trimmed || trimmed === 'none' || trimmed === 'off') return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(trimmed, 'base64url').toString('utf8'))
  } catch (e) {
    throw new Error(`[loopit-stamp-metadata] Failed to decode ${envKey}: ${(e as Error).message}`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`[loopit-stamp-metadata] Invalid ${envKey}: expected JSON object`)
  }
  const record = parsed as { apiLevel?: unknown; runtime?: unknown; vendor?: unknown; scene3d?: unknown }
  let apiLevel: number | undefined
  if (record.apiLevel !== undefined) {
    if (typeof record.apiLevel !== 'number' || !Number.isInteger(record.apiLevel) || record.apiLevel <= 0) {
      throw new Error(`[loopit-stamp-metadata] Invalid ${envKey}.apiLevel: expected positive integer`)
    }
    apiLevel = record.apiLevel
  }
  const runtime = parseEmergencySdkScript(record.runtime, `${envKey}.runtime`)
  if (!record.vendor || typeof record.vendor !== 'object' || Array.isArray(record.vendor)) {
    throw new Error(`[loopit-stamp-metadata] Invalid ${envKey}.vendor: expected object`)
  }
  const vendor: Record<string, EmergencySdkScript> = {}
  for (const [name, spec] of Object.entries(record.vendor as Record<string, unknown>)) {
    if (!name || name === '__proto__' || name === 'constructor' || name === 'prototype') {
      throw new Error(`[loopit-stamp-metadata] Invalid ${envKey}.vendor key: ${name}`)
    }
    vendor[name] = parseEmergencySdkScript(spec, `${envKey}.vendor.${name}`)
  }
  const result: EmergencyFallbackManifest = { runtime, vendor }
  if (apiLevel !== undefined) result.apiLevel = apiLevel
  if (record.scene3d !== undefined) {
    result.scene3d = parseEmergencySdkScript(record.scene3d, `${envKey}.scene3d`)
  }
  return result
}

function assertFallbackManifestCovers(
  manifest: EmergencyFallbackManifest,
  requiredVendors: string[],
  requiresScene3d: boolean,
  envKey: string,
  expectedApiLevel?: number,
): void {
  if (expectedApiLevel != null) {
    const manifestApiLevel = manifest.apiLevel ?? 1
    if (manifestApiLevel !== expectedApiLevel) {
      throw new Error(
        `[loopit-stamp-metadata] ${envKey} targets API Level ${manifestApiLevel}, ` +
        `but build targets runtimeAPILevel=${expectedApiLevel}`
      )
    }
  }
  for (const name of requiredVendors) {
    if (!Object.prototype.hasOwnProperty.call(manifest.vendor, name)) {
      throw new Error(`[loopit-stamp-metadata] ${envKey} missing required vendor: ${name}`)
    }
  }
  if (requiresScene3d && !manifest.scene3d) {
    throw new Error(`[loopit-stamp-metadata] ${envKey} missing required scene3d bundle`)
  }
}

const stampMetadata = (
  opts: {
    getRequiredVendors: () => string[]
    getRequiredOptionalVendors: () => string[]
    getRequiresScene3d: () => boolean
    runtimeMode: 'embedded' | 'external'
    fallbackManifestBase64?: string
    fallbackManifestEnvKey?: string
    loadedEnv?: Record<string, string | undefined>
  },
): Plugin => {
  const nodeRequire = createRequire(import.meta.url)
  const fs = nodeRequire('node:fs') as any
  const path = nodeRequire('node:path') as any
  let resolvedOutDir = 'dist'
  let resolvedRoot = process.cwd()
  let wroteBundle = false
  let requiresGameRendering = false
  return {
    name: 'loopit-stamp-metadata',
    apply: 'build',
    enforce: 'post',
    configResolved(config: { root: string; build: { outDir: string } }) {
      resolvedOutDir = path.resolve(config.root, config.build.outDir)
      resolvedRoot = config.root
    },
    generateBundle(_, bundle) {
      requiresGameRendering = opts.runtimeMode === 'external' && Object.values(bundle).some(file =>
        file.type === 'chunk' && file.importedBindings['@seedleap/loopit-runtime']?.includes('gameRendering'))
    },
    writeBundle() { wroteBundle = true },
    closeBundle() {
      if (!wroteBundle) return
      const metaPath = path.join(resolvedOutDir, 'loopit-project-metadata.json')
      if (!fs.existsSync(metaPath)) return
      let meta: Record<string, any>
      try {
        meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'))
      } catch (e) {
        // eslint-disable-next-line no-console
        console.warn(`[loopit-stamp-metadata] could not parse ${metaPath}: ${(e as Error).message}`)
        return
      }
      const env = process.env
      const loadedEnv = opts.loadedEnv ?? {}
      const readEnv = (key: string) => env[key] || loadedEnv[key]

      // (1) Env-dependent fields. Guard against 0/empty so we never overwrite
      // a valid template value with 0 (would later trip downstream consumers).
      const parseLevel = (raw: string | undefined) => {
        const n = raw != null ? Number.parseInt(raw, 10) : NaN
        return Number.isFinite(n) && n > 0 ? n : 0
      }
      const runtimeLevel = parseLevel(readEnv('LP_RUNTIME_API_LEVEL'))
      const authLevel = parseLevel(readEnv('LP_AUTHORING_API_LEVEL'))
      const bridgeLevel = parseLevel(readEnv('LP_BRIDGE_API_LEVEL'))
      if (runtimeLevel > 0) meta.runtimeAPILevel = runtimeLevel
      if (authLevel > 0) meta.authoringAPILevel = authLevel
      if (bridgeLevel > 0) meta.bridgeAPILevel = bridgeLevel
      if (readEnv('LP_MANIFEST_URL')) meta.manifestUrl = readEnv('LP_MANIFEST_URL')
      // meta.manifestChannel is what the bootstrap IIFE reads to pick a
      // channel out of the unified manifest's channels{} map. Source: env
      // LP_MANIFEST_CHANNEL (hot-update/env.ts: LOOPIT_ENV_CHANNEL >
      // LP_DEFAULT_CHANNEL > "stable"). Falls back to the template-written
      // value (itself "stable") if the env isn't set.
      if (readEnv('LP_MANIFEST_CHANNEL')) meta.manifestChannel = readEnv('LP_MANIFEST_CHANNEL')
      if (readEnv('LP_RUNTIME_SDK_VERSION')) meta.referenceRuntimeVersion = readEnv('LP_RUNTIME_SDK_VERSION')
      // carmack delta — leap_flow stamps these two at scaffold time; carmack
      // has no scaffold pass for the standard template, so stamp here.
      // runtimeMode comes from the build's RESOLVED mode (not raw env): an
      // embedded prod build must not ship metadata claiming "external".
      if (readEnv('LP_CONTRACT_PKG_LOCK')) meta.contractPkgVersionLock = readEnv('LP_CONTRACT_PKG_LOCK')
      meta.runtimeMode = opts.runtimeMode

      // (2) Publish-time fields: filename-only (no hash compute).
      // CSS may live nested under the entry chunk (entryVal.css = [...]) OR
      // as a separate top-level manifest entry (key 'style.css', value.file
      // ends in '.css'). Scan BOTH to cover vite's variations.
      const viteManifestPath = path.join(resolvedOutDir, '.vite/manifest.json')
      if (fs.existsSync(viteManifestPath)) {
        try {
          const vm = JSON.parse(fs.readFileSync(viteManifestPath, 'utf-8'))
          const entries = Object.keys(vm).filter((k) => vm[k] && vm[k].isEntry)
          if (entries.length === 1) {
            const entryVal = vm[entries[0]]
            const entryFilename = entryVal.file as string
            meta.entry = meta.entry || {}
            meta.entry.js = `./${entryFilename}`
            // Drop integrity if present — same-origin doesn't need SRI.
            if ('integrity' in meta.entry) delete meta.entry.integrity

            const cssRels: string[] = []
            for (const r of (entryVal.css || [])) {
              if (!cssRels.includes(r)) cssRels.push(r)
            }
            for (const k of Object.keys(vm)) {
              const v = vm[k]
              if (v && typeof v.file === 'string' && v.file.endsWith('.css') && !cssRels.includes(v.file)) {
                cssRels.push(v.file)
              }
            }
            meta.entry.css = cssRels.map((cssRel) => ({ href: `./${cssRel}` }))
          } else if (entries.length > 1) {
            // eslint-disable-next-line no-console
            console.warn(
              `[loopit-stamp-metadata] vite manifest has ${entries.length} entries (expected 1): ${entries.join(', ')}`
            )
          }
        } catch (e) {
          // eslint-disable-next-line no-console
          console.warn(`[loopit-stamp-metadata] vite manifest parse failed: ${(e as Error).message}`)
        }
      }

      // (3) projectId — canonical source is workspace `.env`'s `project_id`
      // line (written per request by the agent harness / injected by the
      // build tool). Env override wins if both are set, for ops/debug rebuilds.
      if (!meta.projectId || meta.projectId === '__LP_PROJECT_ID__') {
        let projectId: string | null = null
        const envFile = path.join(resolvedRoot, '.env')
        if (fs.existsSync(envFile)) {
          const m = String(fs.readFileSync(envFile, 'utf-8')).match(/^project_id=(.+)$/m)
          if (m) projectId = m[1].trim()
        }
        if (env.LP_PROJECT_ID) projectId = env.LP_PROJECT_ID
        if (projectId) meta.projectId = projectId
      }

      // (4) requiredVendors: declare which vendor bundles this project needs,
      // so bootstrap loader can filter the unified manifest's shared vendor pack.
      // Evaluated HERE (closeBundle) so import-usage tracking is complete.
      // Empty array would be ambiguous (bootstrap interprets empty/missing as
      // "load all" for old metadata compat) — only stamp when non-empty.
      const requiredVendors = opts.getRequiredVendors()
      if (requiredVendors.length > 0) {
        meta.requiredVendors = requiredVendors.slice()
      }

      // (5) requiresScene3d: the bootstrap injects the separate scene3d
      // hot-update IIFE only when this is true. Set when the bundle externalized
      // @seedleap/loopit-runtime/scene3d (a 3D game in external mode). Always
      // write the boolean (true OR false) so the field is explicit — a stale
      // template default never leaks into a freshly-built 2D game.
      meta.requiresScene3d = opts.getRequiresScene3d()

      const optionalVendors = opts.getRequiredOptionalVendors()
      if (optionalVendors.length) meta.requiredOptionalVendors = optionalVendors
      else delete meta.requiredOptionalVendors

      if (opts.runtimeMode === 'external') {
        const effectiveApiLevel =
          typeof meta.runtimeAPILevel === 'number' && Number.isInteger(meta.runtimeAPILevel) && meta.runtimeAPILevel > 0
            ? meta.runtimeAPILevel
            : undefined
        const envKey = opts.fallbackManifestEnvKey ?? 'LP_FALLBACK_MANIFEST'
        const resolvedFallback = parseFallbackManifest(opts.fallbackManifestBase64, envKey)
        if (resolvedFallback) {
          assertFallbackManifestCovers(
            resolvedFallback,
            requiredVendors,
            meta.requiresScene3d === true,
            envKey,
            effectiveApiLevel,
          )
          meta.fallbackManifest = resolvedFallback
        } else {
          delete meta.fallbackManifest
        }
        if (requiresGameRendering) meta.requiresGameRendering = true
        else delete meta.requiresGameRendering
        // Keep gameRenderingFallback as a compatibility alias pointing to the
        // exact same resolved emergency manifest for requiresGameRendering builds.
        if (requiresGameRendering && resolvedFallback) {
          meta.gameRenderingFallback = resolvedFallback
        } else {
          delete meta.gameRenderingFallback
        }
      } else {
        delete meta.fallbackManifest
        delete meta.requiresGameRendering
        delete meta.gameRenderingFallback
      }

      fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2) + '\n', 'utf-8')
    },
  }
}

// ---- Vendor CDN bundle versions (update here when upgrading) ----
// MUST stay in sync with leap_lego packages/loopit-manifest/vendor-integrity.json
// — every key here must have a matching `<name>@<version>` entry there, and
// every bare name pushed by computeRequiredVendors() below must appear here.
const VENDOR_BUNDLES = {
  'react-stack': '1.0.1',
  'monitor-vendor': '2.0.0',
  'framer-motion': '11.0.0',
  'tone': '15.0.4',
  'qrcode': '1.5.4',
  'three-stack': '1.0.0',
  'rapier': '1.4.0',
} as const

const REACT_STACK_EXTERNAL = [
  'react',
  'react-dom',
  'react-dom/client',
  'react/jsx-runtime',
  '@tanstack/react-query',
]

const MONITOR_VENDOR_EXTERNAL = [
  '@sentry/react',
]

const OPTIONAL_VENDOR_EXTERNAL = [
  'framer-motion',
  'tone',
]

const THREE_VENDOR_EXTERNAL = [
  'three',
  '@react-three/fiber',
  '@react-three/drei',
  '@react-three/postprocessing',
  '@react-three/rapier',
]

// Single source-of-truth for "which vendors does this project need?" —
// decided by what the game code ACTUALLY IMPORTS, not by package.json deps
// (carmack templates pre-install the full 2D+3D stack so deps would always
// say "everything"; leap_flow distinguishes via 2d/3d package variants at
// scaffold time, carmack has no scaffold pass — see prompt.ts <Dimension>).
//
// Two tiers:
//   - FLOOR_VENDORS load unconditionally: the runtime IIFE itself references
//     these globals (measured against the live 0.6.4 blob on 2026-06-10:
//     __vendor_React/jsx/ReactQuery → react-stack, __vendor_Sentry →
//     monitor-vendor, __vendor_Tone → tone, __vendor_QRCode → qrcode).
//     Trimming them would break the runtime even for games that never
//     import them directly.
//   - TRIMMABLE bundles load only when the build's module graph requested
//     the mapped specifier (recorded by the rollup `external` function —
//     guaranteed to see every unresolved import). 2D games skip three-stack
//     (~3MB) + rapier (~2MB) + framer-motion this way.
//
// Consumed by:
//   - injectVendorScripts (embedded mode): which <script> tags to inline
//   - stampMetadata (external/hot-update mode): meta.requiredVendors, which
//     the bootstrap loader uses to filter the manifest's vendor pack
type VendorBundleName = keyof typeof VENDOR_BUNDLES
const FLOOR_VENDORS: VendorBundleName[] = ['react-stack', 'monitor-vendor', 'tone', 'qrcode']
const TRIMMABLE_MODULE_TO_BUNDLE: Record<string, VendorBundleName> = {
  'framer-motion': 'framer-motion',
  'three': 'three-stack',
  '@react-three/fiber': 'three-stack',
  '@react-three/drei': 'three-stack',
  '@react-three/postprocessing': 'three-stack',
  '@react-three/rapier': 'rapier',
}

// Mutable per-build record of trimmable bundles whose specifiers appeared in
// the module graph. Filled by the rollup `external` function during the
// build; read by injectVendorScripts at transformIndexHtml (runs after the
// module graph completes) and stampMetadata at closeBundle.
const usedTrimmableVendors = new Set<VendorBundleName>()

// scene3d hot-update gating. `@seedleap/loopit-runtime/scene3d` is externalized
// (RUNTIME_EXTERNAL) in external mode; the bootstrap loads its separate IIFE
// only when the game actually imports it. We record that import here (rollup
// `external` fn) and stamp meta.requiresScene3d so the bootstrap knows to inject
// scene3d. Mutable holder (mirrors usedTrimmableVendors) reset per build.
const SCENE3D_MODULE = '@seedleap/loopit-runtime/scene3d'
const scene3dUsage = { required: false }
const resolveRequiresScene3d = (): boolean => scene3dUsage.required

const resolveRequiredVendors = (): VendorBundleName[] =>
  (Object.keys(VENDOR_BUNDLES) as VendorBundleName[]).filter(
    (name) =>
      FLOOR_VENDORS.includes(name) ||
      usedTrimmableVendors.has(name) ||
      // When scene3d is externalized, the game no longer imports three directly
      // (those imports moved INTO the now-external scene3d IIFE), so the
      // usage-tracker can't see three-stack. But the scene3d IIFE depends on it.
      // Force three-stack in so the bootstrap loads it (before scene3d) — else a
      // 3D game boots scene3d against an undefined __vendor_THREE → white screen.
      (scene3dUsage.required && name === 'three-stack'),
  )

const injectVendorScripts = (
  vendorBase: string,
  getRequiredVendors: () => VendorBundleName[],
): Plugin => {
  const b = (name: VendorBundleName) => `${vendorBase}/bundles/${name}@${VENDOR_BUNDLES[name]}.js`

  return {
    name: 'inject-vendor-scripts',
    transformIndexHtml(html) {
      // Evaluated lazily: for builds this hook runs during generateBundle,
      // after the module graph is complete, so usage tracking is final.
      const vendorScripts = getRequiredVendors().map((name) => b(name))
      return {
        html,
        // `data-lp-vendor` marks these as injected-by-Loopit vendor CDN scripts
        // so `loopitBootstrapInject` can strip them in external mode (vendor
        // load via manifest there). Inert in dev/embedded — the attribute is
        // just a marker, browsers ignore it.
        tags: vendorScripts.map((src) => ({
          tag: 'script',
          attrs: { src, crossorigin: 'anonymous', 'data-lp-vendor': 'cdn' },
          injectTo: 'head-prepend' as const,
        })),
      }
    },
  }
}

// https://vite.dev/config/
export default defineConfig(({ mode }: { mode: string }) => {
  const isProd = mode === 'production'
  const useVendorCDN = isProd && process.env.VENDOR_LOCAL !== '1'
  const require = createRequire(import.meta.url)
  // Fresh usage record per config evaluation (vite re-evaluates the config
  // per build invocation; the set lives at module scope for plugin access).
  usedTrimmableVendors.clear()
  scene3dUsage.required = false
  const vendorBase =
    process.env.VENDOR_CDN_BASE ??
    'https://cdn-cf.loopit.me/public/static/loopit-vendors'

  // Read installed runtime SDK semver from node_modules for telemetry stamping.
  //
  // Telemetry semantics — two version fields, two meanings:
  //   - runtime_version: AUTHORING-time baseline (what vite saw in
  //     node_modules when it bundled the project). Frozen at build time.
  //   - runtime_actual_version: RUNTIME truth. In external mode the bootstrap
  //     loader overwrites this after the manifest-served IIFE attaches
  //     __LoopitRuntime__. Hot-update can serve a patch within the contract's
  //     compatibleRuntimeVersions caret without re-shipping the project
  //     bundle, so these two CAN legitimately differ — observability should
  //     prefer runtime_actual_version when present. In embedded mode the
  //     bootstrap loader doesn't run, so this stays null.
  // carmack delta: the runtime tgz's `exports` map does NOT expose
  // "./package.json", so `require('@seedleap/loopit-runtime/package.json')`
  // throws ERR_PACKAGE_PATH_NOT_EXPORTED. Read the file via its node_modules
  // path instead (readFileSync follows the pnpm symlink).
  let runtimeVersion = '0.0.0'
  try {
    const fs = require('node:fs') as any
    const path = require('node:path') as any
    const pkgPath = path.resolve(process.cwd(), 'node_modules/@seedleap/loopit-runtime/package.json')
    runtimeVersion = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')).version || '0.0.0'
  } catch {
    // runtime not installed yet; leave default
  }

  // API Level triple — sourced from the contract snapshot via LP_* env vars
  // injected by the agent build tool (src/hot-update/env.ts) or workspace
  // .env. Levels are integers; 0 = "unknown" (must not ship to prod).
  let envData: Record<string, unknown> = {
    x_app_version: '0.0.0',
    x_bridge_version: '0.0.0',
    project_id: '',
    runtime_version: runtimeVersion,
    runtime_actual_version: null,
    // scene3d hot-update IIFE version the bootstrap actually loaded (3D games);
    // null for 2D. Preserved by the banner allow-list below.
    scene3d_actual_version: null,
    runtime_api_level: 0,
    authoring_api_level: 0,
    bridge_api_level: 0,
    runtime_mode: 'embedded' as 'embedded' | 'external',
  }
  let loadedEnv: Record<string, string | undefined> = {}
  try {
    loadedEnv = loadEnv(mode, process.cwd(), '')
    const parseLevel = (raw: string | undefined) => {
      const n = raw != null ? Number.parseInt(raw, 10) : NaN
      return Number.isFinite(n) && n > 0 ? n : 0
    }
    envData = {
      ...envData,
      x_app_version: loadedEnv['x-app-version-number'] ?? envData.x_app_version,
      x_bridge_version: loadedEnv['x-bridge-version'] ?? envData.x_bridge_version,
      project_id: loadedEnv['project_id'] ?? envData.project_id,
      runtime_version: runtimeVersion,
      runtime_api_level: parseLevel(process.env.LP_RUNTIME_API_LEVEL || loadedEnv['LP_RUNTIME_API_LEVEL']),
      authoring_api_level: parseLevel(process.env.LP_AUTHORING_API_LEVEL || loadedEnv['LP_AUTHORING_API_LEVEL']),
      bridge_api_level: parseLevel(process.env.LP_BRIDGE_API_LEVEL || loadedEnv['LP_BRIDGE_API_LEVEL']),
    }
  } catch {
    // ignore
  }
  const resolvedFallbackEnv = resolveFallbackManifestEnv(process.env, loadedEnv)

  // Runtime delivery mode:
  //   'embedded' (default) — runtime bundled into project dist (legacy behavior)
  //   'external'           — runtime loaded at runtime from CDN via bootstrap;
  //                          project bundle reaches runtime via window.__LoopitRuntime__
  // Flip via LP_RUNTIME_MODE env var (package.json build script hardcodes
  // external; the agent build tool also injects it for legacy workspaces).
  // External mode ONLY applies to vite build (prod); dev always pulls runtime
  // from node_modules.
  const runtimeMode = (process.env.LP_RUNTIME_MODE ?? 'embedded') as 'embedded' | 'external'
  const externalizeRuntime = isProd && runtimeMode === 'external'
  const babylon = externalizeRuntime && useVendorCDN && process.env.LP_BABYLON_CDN === '1'
    ? babylonCdnCandidate()
    : null
  envData.runtime_mode = runtimeMode

  const RUNTIME_EXTERNAL = externalizeRuntime ? [
    '@seedleap/loopit-runtime',
    '@seedleap/loopit-runtime/capability',
    '@seedleap/loopit-runtime/social',
    '@seedleap/loopit-runtime/llm',
    '@seedleap/loopit-runtime/db',
    '@seedleap/loopit-runtime/audio',
    // scene3d ships as a SEPARATE hot-update IIFE (loopit-scene3d.global.js),
    // loaded only for 3D games by the bootstrap after three-stack + runtime.
    // Externalizing it here keeps scene3d OUT of the game bundle, so a scene3d
    // fix reaches already-shipped 3D games via hot-update instead of being
    // frozen in each build. The bootstrap gates injection on meta.requiresScene3d
    // (stamped below from whether this externalized module was actually imported).
    '@seedleap/loopit-runtime/scene3d',
  ] : []

  const RUNTIME_GLOBALS: Record<string, string> = externalizeRuntime ? {
    '@seedleap/loopit-runtime': '__LoopitRuntime__.exports',
    '@seedleap/loopit-runtime/capability': '__LoopitRuntime__.subpaths.capability',
    '@seedleap/loopit-runtime/social': '__LoopitRuntime__.subpaths.social',
    '@seedleap/loopit-runtime/llm': '__LoopitRuntime__.subpaths.llm',
    '@seedleap/loopit-runtime/db': '__LoopitRuntime__.subpaths.db',
    '@seedleap/loopit-runtime/audio': '__LoopitRuntime__.subpaths.audio',
    '@seedleap/loopit-runtime/scene3d': '__LoopitRuntime__.subpaths.scene3d',
  } : {}

  // Externalize the FULL vendor module set whenever the vendor CDN is in
  // play — externalizing a module the game never imports is a no-op, and
  // which bundles actually LOAD is decided by usage tracking (see
  // resolveRequiredVendors), not by this list. THREE_VENDOR_EXTERNAL no
  // longer gates on package.json's `three` dep.
  // NOTE: `qrcode` is intentionally NOT externalized — vendorGlobals has no
  // mapping for it (game-side qrcode imports stay bundled; the qrcode vendor
  // bundle exists to serve the RUNTIME's __vendor_QRCode global). Matches
  // leap_flow behavior.
  const vendorExternalSet = new Set(
    useVendorCDN
      ? [
          ...REACT_STACK_EXTERNAL,
          ...MONITOR_VENDOR_EXTERNAL,
          ...OPTIONAL_VENDOR_EXTERNAL,
          ...THREE_VENDOR_EXTERNAL,
          ...RUNTIME_EXTERNAL,
        ]
      : RUNTIME_EXTERNAL,
  )
  // Function-form rollup `external`: guaranteed to be consulted for every
  // unresolved import specifier, which makes it the one reliable place to
  // record which trimmable vendor modules the game code actually imports.
  const trackingExternal = (source: string): boolean => {
    const bundle = TRIMMABLE_MODULE_TO_BUNDLE[source]
    if (bundle) usedTrimmableVendors.add(bundle)
    const isExternal = vendorExternalSet.has(source)
    // Record scene3d only when it's actually externalized (external mode) AND
    // imported — so meta.requiresScene3d stays false for 2D games and for
    // embedded builds (which bundle scene3d and never use the bootstrap path).
    if (isExternal && source === SCENE3D_MODULE) scene3dUsage.required = true
    return isExternal
  }

  const vendorGlobals: Record<string, string> = useVendorCDN
    ? {
        react: '__vendor_React',
        'react-dom': '__vendor_ReactDOM',
        'react-dom/client': '__vendor_ReactDOMClient',
        'react/jsx-runtime': '__vendor_jsx',
        '@tanstack/react-query': '__vendor_ReactQuery',
        '@sentry/react': '__vendor_Sentry',
        'framer-motion': '__vendor_FramerMotion',
        tone: '__vendor_Tone',
        three: '__vendor_THREE',
        '@react-three/fiber': '__vendor_R3F',
        '@react-three/drei': '__vendor_Drei',
        '@react-three/postprocessing': '__vendor_Postprocessing',
        '@react-three/rapier': '__vendor_Rapier',
        ...RUNTIME_GLOBALS,
      }
    : { ...RUNTIME_GLOBALS }

  const capabilitySidecar = createCapabilitySidecar({ runtimeMode: externalizeRuntime ? 'external' : 'embedded' })
  return {
    // General '@' path alias → workspace root, so any module (at any depth) can import
    // root/src files with a stable specifier, e.g. `import declaration from '@/assets_declaration.json'`.
    // The matcher only rewrites `@/…` (a slash must follow), so scoped packages like
    // `@seedleap/*` / `@tanstack/*` are untouched. Additive — existing relative imports still work.
    resolve: { alias: { '@': process.cwd() } },
    base: './',
    worker: { plugins: () => capabilitySidecar.workerPlugins, ...(useVendorCDN ? { rollupOptions: { output: { entryFileNames: `${workerEntryPrefix}[name]-[hash].js` } } } : {}) },
    experimental: useVendorCDN ? {
      renderBuiltUrl(fileName, { type, hostType, hostId }) {
        if (type === 'asset' && hostType === 'js' &&
            fileName.startsWith(workerEntryPrefix) && !hostId.startsWith(workerEntryPrefix)) {
          // Vite's classic-script fallback reads currentScript after it has cleared.
          return { runtime: `new URL(${JSON.stringify(fileName)}, ${workerBaseIdentifier}).href` }
        }
      },
    } : undefined,
    build: {
      cssCodeSplit: false,
      // Emit .vite/manifest.json (input → output mapping). The
      // `loopit-stamp-metadata` plugin reads it at closeBundle to locate the
      // entry chunk + CSS filenames for loopit-project-metadata.json.
      manifest: true,
      rollupOptions: {
        external: trackingExternal,
        output: {
          assetFileNames: (assetInfo: { names?: string[]; name?: string }) => {
            const name = assetInfo.names?.[0] ?? assetInfo.name ?? ''
            if (name.endsWith('.css')) return 'assets/index-[hash][extname]'
            return 'assets/[name]-[hash][extname]'
          },
          ...(useVendorCDN
            ? {
                format: 'iife' as const,
                globals: vendorGlobals,
                inlineDynamicImports: true,
                plugins: [isolateClassicGameEntry()],
              }
            : {
                manualChunks: {
                  'vendor-react': ['react', 'react-dom'],
                  'vendor-query': ['@tanstack/react-query'],
                  'vendor-motion': ['framer-motion'],
                },
              }),
          // The entry JS executes AFTER bootstrap-loader.html stamps several
          // runtime-truth fields into `__ENV__` (verifyRuntime + the unified
          // manifest channel-resolved block). A naive `globalThis.__ENV__ =
          // {...}` here would clobber those stamps. Preserve the
          // bootstrap-stamped values if present; all other fields stay
          // authoring-time truth. Allow-list rather than spread so
          // authoring-time invariants (project_id, api levels) can't be
          // overridden at runtime by a compromised manifest.
          banner:
            `(function(){var e=globalThis.__ENV__||{};` +
            `globalThis.__ENV__=Object.assign({},${JSON.stringify(envData)},` +
            `{runtime_actual_version:e.runtime_actual_version||null,` +
            `scene3d_actual_version:e.scene3d_actual_version||null,` +
            `runtime_channel_resolved:e.runtime_channel_resolved||null,` +
            `runtime_version_resolved:e.runtime_version_resolved||null});})();`,
        },
      },
    },
    plugins: [
      loopitCodegen(),
      loopitRuntimeDefines(),
      react(),
      ...(babylon ? [babylon.plugin] : []),
      decodeEncodedAtInAssetsPath(),
      stripLeadingSlashFromAssets(),
      loopitBootstrapInject(externalizeRuntime, loadedEnv),
      stampMetadata({
        getRequiredVendors: resolveRequiredVendors,
        getRequiredOptionalVendors: () => babylon?.required() ?? [],
        getRequiresScene3d: resolveRequiresScene3d,
        runtimeMode: externalizeRuntime ? 'external' : 'embedded',
        fallbackManifestBase64: resolvedFallbackEnv.value,
        fallbackManifestEnvKey: resolvedFallbackEnv.envKey,
        loadedEnv,
      }),
      pruneCharacterGlbPlugin(),
      ...capabilitySidecar.plugins,
      ...(useVendorCDN ? [injectVendorScripts(vendorBase, resolveRequiredVendors)] : []),
    ],
    server: { host: true },
  }
})
