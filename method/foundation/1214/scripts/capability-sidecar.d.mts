export const CAPABILITY_SIDECAR_REL: '.vite/loopit-modules.json';

export const CAPABILITY_SIDECAR_LIMITS: Readonly<{
  schemaVersion: 1;
  maxEntryChunks: 32;
  maxEmittedChunks: 128;
  maxEmittedStyles: 32;
  maxModules: 512;
  maxPackages: 64;
  maxRuntimeImports: 64;
  maxExternalSpecifiers: 64;
  maxPathLength: 256;
  maxPackageLength: 128;
  maxRuntimeImportLength: 128;
  maxSourceBytes: 2097152;
}>;

export function createCapabilitySidecar(options?: { runtimeMode?: 'external' | 'embedded' }): {
  plugins: unknown[];
  workerPlugins: unknown[];
};
