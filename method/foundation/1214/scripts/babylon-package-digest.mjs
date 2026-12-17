import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

// Include transitive JS and package resolution metadata. A same-version patch
// can otherwise hide behind an unchanged re-exporting module.
export function babylonPackageDigest(root) {
    const files = [];
    function visit(directory) {
        for (const entry of readdirSync(directory, { withFileTypes: true })) {
            const file = join(directory, entry.name);
            if (entry.isSymbolicLink()) throw new Error('Unexpected link in Babylon package');
            if (entry.isDirectory()) visit(file);
            else if (entry.isFile() && /\.(?:[cm]?js|json)$/.test(entry.name)) files.push(relative(root, file).split(sep).join('/'));
        }
    }
    visit(root);
    const hash = createHash('sha256');
    for (const path of files.sort()) {
        const bytes = readFileSync(join(root, path));
        hash.update(JSON.stringify([path, bytes.length]) + '\n').update(bytes);
    }
    return hash.digest('hex');
}
