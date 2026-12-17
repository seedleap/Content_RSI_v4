// The game still imports ESM. The generated core map records bindings that the
// pinned UMD actually exposes, keyed by their resolved npm module path.
import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { babylonPackageDigest } from './babylon-package-digest.mjs';

const pluginName = 'loopit-babylon-cdn';
const prefix = '\0' + pluginName + ':';
const bundleLocally = 'LOOPIT_BABYLON_BUNDLE_LOCALLY';
const fallback = () => ({ code: bundleLocally, message: 'Game uses Babylon outside the verified CDN adapters' });
const knownRegistrationVersion = '9.21.2';
const knownHavokVersion = '1.3.14';
const coreRegistrations = new Map([
    ['Culling/ray.js', 'b.Ray'],
    ['Physics/v2/physicsEngineComponent.js', 'b.Scene.prototype.enablePhysics'],
]);

function readCoreMap() {
    try {
        const map = JSON.parse(readFileSync(new URL('./babylon-core-cdn-map.json', import.meta.url), 'utf8'));
        if (/^\d+\.\d+\.\d+$/.test(map.version) && /^sha384-[A-Za-z0-9+/]{64}$/.test(map.integrity) &&
            /^[a-f0-9]{64}$/.test(map.packageSha256) &&
            map.modules && typeof map.modules === 'object' && !Array.isArray(map.modules)) return map;
    } catch { /* A missing or unreadable map leaves the npm packages bundled. */ }
    return null;
}

// A resolved disk path detects unrecognized subpaths (including imports reached
// through aliases or a third-party module) that would otherwise mix ESM and UMD.
const isBabylon = (id) => /(?:^|[/\\]node_modules[/\\])(?:@babylonjs[/\\]|babylonjs(?:-[^/\\]+)?(?:[/\\]|$))/.test(id);

function importsBabylonDynamically(node) {
    if (!node || typeof node !== 'object') return false;
    if (node.type === 'ImportExpression' && typeof node.source?.value === 'string' && isBabylon(node.source.value)) return true;
    return Object.values(node).some(importsBabylonDynamically);
}

export function shouldBundleBabylonLocally(error) {
    return (error?.plugin === pluginName && error.pluginCode === bundleLocally) ||
        (error?.code === 'MISSING_EXPORT' && error.exporter?.startsWith(prefix));
}

// The WASM pin supplies the default factory's binary. A custom factory argument
// or an escaped reference can alter how Havok instantiates WASM, so keep it local.
function usesDefaultHavokOnly(node, names, parent) {
    if (!node || typeof node !== 'object') return true;
    if (Array.isArray(node)) return node.every(child => usesDefaultHavokOnly(child, names, parent));
    if (node.type === 'ImportDeclaration') return true;
    if (node.type === 'Identifier' && names.has(node.name)) {
        return parent?.type === 'CallExpression' && parent.callee === node &&
            !parent.optional && parent.arguments.length === 0;
    }
    return Object.values(node).every(child => usesDefaultHavokOnly(child, names, node));
}

export function babylonCdnCandidate() {
    let root;
    let verifiedCore;
    let unmappedBabylonSource = false;
    const byImporter = new Map();
    const resolvedAdapters = new Map();
    const packageRoots = new Map();
    const packageOwners = new Map();
    const refs = new Set();
    const coreMap = readCoreMap();
    // Registrations and the Havok factory are exercised separately in the browser,
    // so a new core map alone does not qualify a new loader or physics version.
    const extrasVerified = coreMap?.version === knownRegistrationVersion;
    const versions = { core: coreMap?.version, loaders: extrasVerified ? knownRegistrationVersion : null,
        havok: extrasVerified ? knownHavokVersion : null };
    const core = 'babylon@' + versions.core;
    const loaders = 'babylon-loaders@' + knownRegistrationVersion;
    const havok = 'havok@' + knownHavokVersion;
    const wasm = 'havok-wasm@' + knownHavokVersion;
    const pinOrder = [core, loaders, havok, wasm];

    function packageRoot(pkg) {
        if (!versions[pkg]) return undefined;
        if (!packageRoots.has(pkg)) {
            let directory;
            try {
                const candidate = realpathSync(join(root, 'node_modules', '@babylonjs', pkg));
                const json = JSON.parse(readFileSync(join(candidate, 'package.json'), 'utf8'));
                if (json.name === '@babylonjs/' + pkg && json.version === versions[pkg]) directory = candidate;
            } catch { /* An unavailable or different package stays bundled. */ }
            packageRoots.set(pkg, directory);
        }
        return packageRoots.get(pkg);
    }

    function coreAdapter(file) {
        const exports = Object.hasOwn(coreMap.modules, file) ? coreMap.modules[file] : null;
        const effect = extrasVerified ? coreRegistrations.get(file) : undefined;
        if (!exports && !effect) return null;
        if (exports && (!Array.isArray(exports) || !exports.length ||
            exports.some(name => typeof name !== 'string' || name === 'default' || !/^[A-Za-z_$][\w$]*$/.test(name)))) return null;
        return { exports: exports ?? [], refs: [core], effect };
    }

    function matchesCorePackage() {
        if (verifiedCore === undefined) {
            const directory = packageRoot('core');
            try {
                verifiedCore = Boolean(directory && babylonPackageDigest(directory) === coreMap.packageSha256);
            } catch { verifiedCore = false; }
        }
        return verifiedCore;
    }

    function ownerIsBabylon(directory) {
        if (packageOwners.has(directory)) return packageOwners.get(directory);
        let name;
        try { name = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')).name; } catch {}
        const parent = dirname(directory);
        const result = typeof name === 'string' ? isBabylon(name) : parent !== directory && ownerIsBabylon(parent);
        packageOwners.set(directory, result);
        return result;
    }
    function isLocalBabylonModule(id) {
        if (isBabylon(id)) return true;
        const file = id.split('?', 1)[0];
        return isAbsolute(file) && ownerIsBabylon(dirname(file));
    }

    /** @type {import('vite').Plugin} */
    const plugin = {
        name: pluginName,
        apply: 'build',
        enforce: 'pre',
        configResolved(config) { root = config.root; },
        async resolveId(source, importer) {
            const pkg = /^@babylonjs\/(core|loaders|havok)(?:\/|$)/.exec(source)?.[1];
            if (!pkg || !importer) return null;
            const directory = packageRoot(pkg);
            if (!directory) return null;
            const resolved = await this.resolve(source, importer, { skipSelf: true });
            if (!resolved || resolved.external) return null;
            let adapter;
            try {
                const path = realpathSync(resolved.id);
                const file = relative(directory, path);
                if (!file || file.startsWith('..') || isAbsolute(file)) return null;
                const id = prefix + pkg + '/' + file;
                adapter = resolvedAdapters.get(id);
                if (!adapter) {
                    const spec = pkg === 'core' ? coreAdapter(file)
                        : pkg === 'loaders' && file === 'glTF/index.js'
                            ? { exports: [], refs: [core, loaders], effect: 'b.SceneLoader.IsPluginForExtensionAvailable(".glb")' }
                            : pkg === 'havok' && file === 'lib/esm/HavokPhysics_es.js'
                                ? { exports: [], refs: [core, havok, wasm] }
                                : null;
                    if (!spec || !matchesCorePackage()) return null;
                    if (pkg === 'loaders') {
                        // The bundled loader would resolve its own core peer.
                        // Do not replace registration against a different copy.
                        const peer = createRequire(path).resolve('@babylonjs/core');
                        if (realpathSync(peer) !== join(packageRoot('core'), 'index.js')) return null;
                    }
                    adapter = { ...spec, pkg, id, sideEffects: Boolean(spec.effect) || resolved.moduleSideEffects !== false };
                    resolvedAdapters.set(id, adapter);
                }
            } catch { return null; }
            if (!byImporter.has(importer)) byImporter.set(importer, new Map());
            byImporter.get(importer).set(source, adapter);
            return { id: adapter.id, moduleSideEffects: adapter.sideEffects };
        },
        load(id) {
            const adapter = resolvedAdapters.get(id);
            if (!adapter) return null;
            if (adapter.pkg === 'havok') {
                return 'export default function HavokPhysics() { return globalThis.__loopitInitHavokPhysics(); }';
            }
            let namespace = 'const b = globalThis.__vendor_Babylon;\n';
            if (adapter.effect) {
                namespace += `if (!(${adapter.effect})) throw new Error('Babylon registration is unavailable');\n`;
            } else if (adapter.sideEffects) {
                namespace += "if (!b) throw new Error('Babylon core is unavailable');\n";
            }
            return namespace + adapter.exports.map((name, index) =>
                `const e${index} = b.${name}; export { e${index} as ${name} };`).join('\n');
        },
        moduleParsed(info) {
            if (info.dynamicallyImportedIds.some(id => id.startsWith(prefix))) this.error(fallback());
            if (info.dynamicallyImportedIds.length && importsBabylonDynamically(info.ast)) unmappedBabylonSource = true;
            const mapped = info.importedIds.filter(id => id.startsWith(prefix));
            const seen = new Set();
            const havokNames = new Set();
            const imports = byImporter.get(info.id);
            for (const node of info.ast?.body ?? []) {
                const source = node.source?.value;
                const adapter = imports?.get(source);
                if (!adapter) {
                    // An alias can resolve away from a node_modules path. Keep
                    // the original edge as evidence that this group cannot mix.
                    if (typeof source === 'string' && isBabylon(source)) unmappedBabylonSource = true;
                    continue;
                }
                if (node.type !== 'ImportDeclaration') this.error(fallback());
                if (!node.specifiers.length && !adapter.effect) this.error(fallback());
                for (const spec of node.specifiers) {
                    if (adapter.pkg === 'havok') {
                        if (spec.type !== 'ImportDefaultSpecifier') this.error(fallback());
                        havokNames.add(spec.local.name);
                    } else if (spec.type !== 'ImportSpecifier' || !adapter.exports.includes(spec.imported.name ?? spec.imported.value)) {
                        this.error(fallback());
                    }
                }
                seen.add(adapter.id);
            }
            if (mapped.some(id => !seen.has(id)) ||
                (havokNames.size && !usesDefaultHavokOnly(info.ast, havokNames))) this.error(fallback());
        },
        buildEnd(error) {
            if (!error && resolvedAdapters.size && (unmappedBabylonSource || [...this.getModuleIds()].some(isLocalBabylonModule))) {
                this.error(fallback());
            }
        },
        generateBundle(_options, output) {
            if (!resolvedAdapters.size) return;
            for (const item of Object.values(output)) {
                if (item.type !== 'chunk') continue;
                for (const [id, module] of Object.entries(item.modules)) {
                    if (!module.renderedLength) continue;
                    for (const ref of resolvedAdapters.get(id)?.refs ?? []) refs.add(ref);
                }
            }
        },
    };

    return { plugin, required: () => pinOrder.filter(ref => refs.has(ref)) };
}
