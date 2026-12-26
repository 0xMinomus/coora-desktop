import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const srcDir = path.resolve(rootDir, '..', 'coora-frontend-web', 'dist');
const destDir = path.resolve(rootDir, 'renderer');

if (!fs.existsSync(path.join(srcDir, 'index.html'))) {
  console.error(`[sync-renderer] Missing ${path.join(srcDir, 'index.html')}. Run 'npm run build' in coora-frontend-web first.`);
  process.exit(1);
}

fs.rmSync(destDir, { recursive: true, force: true });
fs.cpSync(srcDir, destDir, { recursive: true });
console.log(`[sync-renderer] Synced ${srcDir} -> ${destDir}`);
