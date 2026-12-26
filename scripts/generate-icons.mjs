import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sourceIcon = path.resolve(rootDir, '..', 'coora-frontend-web', 'public', 'icons', 'Icon-512.png');
const buildDir = path.resolve(rootDir, 'build');
const iconsDir = path.resolve(buildDir, 'icons');

if (!fs.existsSync(sourceIcon)) {
  console.error(`[generate-icons] Source icon not found: ${sourceIcon}`);
  process.exit(1);
}

fs.mkdirSync(iconsDir, { recursive: true });

const sizes = [16, 24, 32, 48, 64, 128, 256, 512];
const pngPaths = [];

for (const size of sizes) {
  const outPng = path.join(iconsDir, `${size}x${size}.png`);
  execFileSync('convert', [sourceIcon, '-resize', `${size}x${size}`, outPng]);
  pngPaths.push(outPng);
}

fs.copyFileSync(sourceIcon, path.join(buildDir, 'icon.png'));

const icoSizes = [16, 24, 32, 48, 64, 128, 256].map((s) => path.join(iconsDir, `${s}x${s}.png`));
execFileSync('convert', [...icoSizes, path.join(buildDir, 'icon.ico')]);

console.log(`[generate-icons] Generated build/icon.png, build/icon.ico, and ${sizes.length} sizes in build/icons/`);
