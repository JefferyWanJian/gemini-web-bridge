import { execSync } from 'node:child_process';
import { build } from 'esbuild';
import { copyFileSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(process.cwd());
const distDir = resolve(root, 'dist');

function resolveBuildRevision() {
  try {
    const rev = execSync('git rev-parse --short=12 HEAD', {
      cwd: root,
      stdio: ['ignore', 'pipe', 'ignore']
    })
      .toString('utf8')
      .trim();
    return /^[a-f0-9]{7,40}$/i.test(rev) ? rev.toLowerCase() : 'dev';
  } catch {
    return 'dev';
  }
}

const buildRevision = resolveBuildRevision();

rmSync(distDir, { recursive: true, force: true });
mkdirSync(distDir, { recursive: true });

const entries = [
  { in: 'src/background/index.ts', out: 'dist/background.js', format: 'esm' },
  { in: 'src/content/chatgpt/index.ts', out: 'dist/content-chatgpt.js', format: 'iife' },
  { in: 'src/content/gemini/index.ts', out: 'dist/content-gemini.js', format: 'iife' },
  { in: 'src/popup/popup.ts', out: 'dist/popup.js', format: 'iife' }
];

for (const entry of entries) {
  await build({
    entryPoints: [resolve(root, entry.in)],
    outfile: resolve(root, entry.out),
    bundle: true,
    format: entry.format,
    target: ['chrome120'],
    platform: 'browser',
    define: {
      __GWB_REVISION__: JSON.stringify(buildRevision)
    },
    sourcemap: false,
    minify: false
  });
}

copyFileSync(resolve(root, 'manifest.json'), resolve(distDir, 'manifest.json'));
copyFileSync(resolve(root, 'src/popup/popup.html'), resolve(distDir, 'popup.html'));

// Static safety gate: enforce zero innerHTML / outerHTML / insertAdjacentHTML / eval
const forbiddenPatterns = [
  { name: 'innerHTML', regex: /\.innerHTML\b/ },
  { name: 'outerHTML', regex: /\.outerHTML\b/ },
  { name: 'insertAdjacentHTML', regex: /\.insertAdjacentHTML\b/ },
  { name: 'eval(', regex: /\beval\s*\(/ }
];

for (const entry of entries) {
  const code = readFileSync(resolve(root, entry.out), 'utf8');
  for (const rule of forbiddenPatterns) {
    if (rule.regex.test(code)) {
      throw new Error(`Static security gate failed: forbidden ${rule.name} found in ${entry.out}`);
    }
  }
}

console.log('Build succeeded and passed static Trusted-Types/CSP safety scan.');
