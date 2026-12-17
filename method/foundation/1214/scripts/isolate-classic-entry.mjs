import MagicString from 'magic-string';

const prefix = ';(function(){\n';
const suffix = '\n}).call(globalThis);\n';
export const workerBaseIdentifier = '__loopitWorkerBaseUrl';

function isIsolated(program) {
    const body = program.body.filter(node => node.type !== 'EmptyStatement');
    const call = body[0]?.expression;
    const callee = call?.callee;
    return body.length === 1 && call?.type === 'CallExpression' &&
        callee?.type === 'MemberExpression' && !callee.computed && callee.property.name === 'call' &&
        callee.object.type === 'FunctionExpression' && !callee.object.async && !callee.object.generator &&
        callee.object.params.length === 0 && call.arguments.length === 1 &&
        call.arguments[0].type === 'Identifier' && call.arguments[0].name === 'globalThis';
}

export function isolateClassicGameEntry() {
    const selected = (options, chunk) => options.format === 'iife' && chunk.isEntry;
    return {
        name: 'loopit-isolate-classic-game-entry',
        renderChunk: {
            // Vite's normal post plugins still precede its esbuild output
            // transform. Wrap after that transform, before Rollup fixes [hash].
            order: 'post',
            handler(code, chunk, options) {
                if (!selected(options, chunk)) return null;
                // Snapshot the same document base the bootstrap used to load this entry.
                // Deferred Worker calls may run after a history navigation changes it.
                const workerBase = code.includes(workerBaseIdentifier)
                    ? `const ${workerBaseIdentifier} = document.baseURI;\n`
                    : '';
                const scoped = new MagicString(code).prepend(prefix + workerBase).append(suffix);
                return { code: scoped.toString(), map: scoped.generateMap({ hires: 'boundary' }) };
            },
        },
        generateBundle: {
            order: 'post',
            handler(options, bundle) {
                for (const chunk of Object.values(bundle)) {
                    if (chunk.type !== 'chunk' || !selected(options, chunk)) continue;
                    if (!isIsolated(this.parse(chunk.code))) {
                        this.error('Classic game entry ' + chunk.fileName + ' must keep all generated bindings inside its private scope.');
                    }
                }
            },
        },
    };
}
