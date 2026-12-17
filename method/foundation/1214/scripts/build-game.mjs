import { build } from 'vite';
import { shouldBundleBabylonLocally } from './babylon-vendors.mjs';

const options = { mode: 'production', logLevel: 'error' };
const attemptCdn = process.env.LP_BABYLON_CDN !== '0';
process.env.LP_BABYLON_CDN = attemptCdn ? '1' : '0';
try {
    await build(attemptCdn ? { ...options, logLevel: 'silent' } : options);
} catch (error) {
    if (!attemptCdn || !shouldBundleBabylonLocally(error)) throw error;
    // The candidate was rejected before its assets were written. Rebuild the
    // entire game with Babylon's normal npm resolution, leaving other vendors alone.
    console.warn('[loopit-babylon-cdn] Unverified usage detected; building with bundled Babylon.');
    process.env.LP_BABYLON_CDN = '0';
    await build(options);
}
