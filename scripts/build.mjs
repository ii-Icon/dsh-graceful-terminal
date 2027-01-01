// Build script: copy the ESM source tree into lib/ so the DSH loader resolves
// `./lib/index.js`. Runs from apps/plugins without a bundler.
import { cpSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const lib = join(root, '..', 'lib');
rmSync(lib, { recursive: true, force: true });
mkdirSync(lib, { recursive: true });
cpSync(join(root, '..', 'src'), lib, { recursive: true });
console.log(`built ${lib}`);
