import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

/** migrations/ lives at the repo root, next to src/ and dist/. */
export const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');
