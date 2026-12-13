import esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';

// Clean entire dist before bundling
if (fs.existsSync('dist')) fs.rmSync('dist', { recursive: true });

// Every import of node-machine-id resolves to src/machine-id.ts, which adds
// the ORDERFOOD_KEY override and falls back to the real package.
const machineIdShim = {
  name: 'machine-id-shim',
  setup(build) {
    const shim = path.resolve('src/machine-id.ts');
    build.onResolve({ filter: /^node-machine-id$/ }, (args) =>
      args.importer === shim ? undefined : { path: shim },
    );
  },
};

const shared = {
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  packages: 'bundle',
  external: ['node:*'],
  plugins: [machineIdShim],
  // node-machine-id is CommonJS and calls require('child_process'); give the
  // ESM bundles a require so each one is a single self-contained file.
  banner: {
    js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
  },
};

await Promise.all([
  esbuild.build({
    ...shared,
    entryPoints: ['src/index.ts'],
    outfile: 'dist/index.js',
  }),
  esbuild.build({
    ...shared,
    entryPoints: ['src/http.ts'],
    outfile: 'dist/http.js',
  }),
  esbuild.build({
    ...shared,
    entryPoints: ['src/setup.ts'],
    outfile: 'dist/setup.js',
    // shebang already in setup.ts line 1
  }),
]);

console.log('bundled dist/index.js, dist/http.js, and dist/setup.js');
