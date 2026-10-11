#!/usr/bin/env node
// tools/bundle-android.mjs — stage server/shared/data/public + production node_modules and
// compress them into android/app/src/main/assets/app_bundle.zip for the embedded Android runtime.
//
// Ported from the Paper-Yuan Android shell: the original shelled out to `python -c` with inline
// zipfile scripts. This machine has no Python, so the archive is written with the JDK's own `jar`
// tool (standard deflate ZIP, read back with `jar tf` for the license gate) and every gate is
// implemented in Node instead.
//
// Gates (all read-only: a build must never rewrite tracked files):
//   A  every file under public/assets/ is registered in data/assets.json  -> no strays ship silently
//   B  the license and third-party notices are inside the finished zip    -> GPL / Spine attribution
//   C  src/main/assets/ holds only what this tool writes                  -> nothing else leaks into the APK

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ANDROID_ASSETS_DIR = path.join(ROOT, 'android', 'app', 'src', 'main', 'assets');
const ZIP_TARGET = path.join(ANDROID_ASSETS_DIR, 'app_bundle.zip');
const VERSION_MARKER = path.join(ANDROID_ASSETS_DIR, 'bundle.sha256');
const STAGING_DIR = path.join(ROOT, '.cache', 'android-bundle-staging');

const PROD_MODULES = ['ws', 'preact', 'htm', 'pixi.js', 'pixi-spine', 'three'];
const REQUIRED_IN_ZIP = [
  'licenses/LICENSE.txt',
  'licenses/NOTICE.txt',
  'licenses/THIRD-PARTY-NOTICES.txt',
  'node_modules/ws/LICENSE',
  'node_modules/preact/LICENSE',
  'node_modules/htm/LICENSE',
  'node_modules/pixi.js/LICENSE',
  'node_modules/pixi-spine/SPINE-LICENSE',
  'node_modules/three/LICENSE',
];

const fail = (msg) => { console.error(`✘ [bundle-android] ${msg}`); process.exit(1); };

/** The JDK `jar` tool: next to the running java, or on PATH. */
function findJar() {
  const javaHome = process.env.JAVA_HOME;
  const names = process.platform === 'win32' ? ['jar.exe', 'jar'] : ['jar'];
  const dirs = javaHome ? [path.join(javaHome, 'bin'), path.join(javaHome, '..', 'bin')] : [];
  for (const dir of dirs) {
    for (const name of names) {
      const p = path.join(dir, name);
      if (fs.existsSync(p)) return p;
    }
  }
  for (const name of names) if (spawnSync(name, ['--version'], { shell: true }).status === 0) return name;
  return null;
}

function copyRecursive(src, dest) {
  if (!fs.existsSync(src)) return;
  if (fs.statSync(src).isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src)) copyRecursive(path.join(src, entry), path.join(dest, entry));
  } else {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
}

function walkFiles(dir, base = dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(abs, base, out);
    else if (entry.isFile()) out.push(path.relative(base, abs).split(path.sep).join('/'));
  }
  return out;
}

// ── Gate A: public/assets must be fully registered in the manifest ──────────────────────────────
console.log('[bundle-android] A/3 素材登记校验（只读）…');
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'assets.json'), 'utf8'));
const registered = new Set();
(function collect(node) {
  if (typeof node === 'string') { if (node.startsWith('/assets/')) registered.add(node); return; }
  if (Array.isArray(node)) { for (const v of node) collect(v); return; }
  if (node && typeof node === 'object') { for (const v of Object.values(node)) collect(v); }
})(manifest);

const onDisk = walkFiles(path.join(ROOT, 'public', 'assets'));
const strays = onDisk.filter((rel) => !registered.has(`/assets/${rel}`));
if (strays.length) {
  console.error(`✘ [bundle-android] 发现 ${strays.length} 个磁盘素材未登记在 data/assets.json，它们会被静默打进 APK：`);
  for (const s of strays.slice(0, 10)) console.error(`    - /assets/${s}`);
  if (strays.length > 10) console.error(`    … 其余 ${strays.length - 10} 个`);
  console.error('  打包器不会自动修改受跟踪文件。如确需收录，请改 tools/assets/ 的采集计划并重新 npm run setup。');
  process.exit(1);
}
console.log(`[bundle-android] 通过: ${onDisk.length} 个磁盘素材全部已登记（清单声明 ${manifest.stats?.files ?? '?'} 个）。`);

// ── Stage ───────────────────────────────────────────────────────────────────────────────────────
console.log('[bundle-android] 构建前端库 public/vendor…');
{
  const r = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'vendor.mjs')], { stdio: 'inherit' });
  if (r.status !== 0) fail('vendor.mjs 失败');
}

fs.rmSync(STAGING_DIR, { recursive: true, force: true });
fs.mkdirSync(STAGING_DIR, { recursive: true });

console.log('[bundle-android] 复制 server / shared / data / public / package.json…');
for (const dir of ['server', 'shared', 'data', 'public']) {
  copyRecursive(path.join(ROOT, dir), path.join(STAGING_DIR, dir));
}
copyRecursive(path.join(ROOT, 'package.json'), path.join(STAGING_DIR, 'package.json'));

console.log('[bundle-android] 收录许可证与第三方声明…');
fs.mkdirSync(path.join(STAGING_DIR, 'licenses'), { recursive: true });
const licenseFiles = [['LICENSE', 'LICENSE.txt'], ['NOTICE.md', 'NOTICE.txt'], ['THIRD-PARTY-NOTICES.md', 'THIRD-PARTY-NOTICES.txt']];
for (const [src, dest] of licenseFiles) {
  const from = path.join(ROOT, src);
  if (!fs.existsSync(from)) fail(`缺少 ${src}：许可证必须随包分发`);
  fs.copyFileSync(from, path.join(STAGING_DIR, 'licenses', dest));
}
// The client exposes the notices over HTTP too.
fs.mkdirSync(path.join(STAGING_DIR, 'public', 'licenses'), { recursive: true });
fs.copyFileSync(path.join(ROOT, 'THIRD-PARTY-NOTICES.md'), path.join(STAGING_DIR, 'public', 'licenses', 'THIRD-PARTY-NOTICES.txt'));

// The embedded runtime is Node 18 (ARM64 libnode.so); the repository requires >=22.
const stagedPkgPath = path.join(STAGING_DIR, 'package.json');
const stagedPkg = JSON.parse(fs.readFileSync(stagedPkgPath, 'utf8'));
stagedPkg.engines = { node: '>=18' };
fs.writeFileSync(stagedPkgPath, `${JSON.stringify(stagedPkg, null, 2)}\n`, 'utf8');

console.log(`[bundle-android] 复制生产依赖 (${PROD_MODULES.join(', ')})…`);
fs.mkdirSync(path.join(STAGING_DIR, 'node_modules'), { recursive: true });
for (const mod of PROD_MODULES) {
  const from = path.join(ROOT, 'node_modules', mod);
  if (!fs.existsSync(from)) fail(`node_modules/${mod} 不存在，先跑 npm install`);
  copyRecursive(from, path.join(STAGING_DIR, 'node_modules', mod));
}

// ── Zip with the JDK's jar tool ─────────────────────────────────────────────────────────────────
const jar = findJar();
if (!jar) fail('找不到 jar（需要 JDK），请设置 JAVA_HOME');

fs.rmSync(ZIP_TARGET, { force: true });
fs.mkdirSync(ANDROID_ASSETS_DIR, { recursive: true });
console.log(`[bundle-android] 正在压缩为 ${path.relative(ROOT, ZIP_TARGET)} …`);
{
  // `-c` create, `-f` file, `-M` no manifest; `.` walks the staging cwd so entry names stay relative.
  const r = spawnSync(jar, ['cfM', ZIP_TARGET, '-C', STAGING_DIR, '.'], { stdio: 'inherit' });
  if (r.status !== 0 || !fs.existsSync(ZIP_TARGET)) fail('jar 压缩失败');
}

// ── Gate B: the notices really are inside the archive ────────────────────────────────────────────
console.log('[bundle-android] B/3 许可证入包校验…');
{
  const listing = spawnSync(jar, ['tf', ZIP_TARGET], { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 });
  if (listing.status !== 0) fail('jar tf 读取归档失败');
  const names = new Set(String(listing.stdout).split(/\r?\n/).filter(Boolean));
  const missing = REQUIRED_IN_ZIP.filter((f) => !names.has(f));
  if (missing.length) fail(`归档内缺少许可证文件: ${missing.join(', ')}`);
  console.log(`[bundle-android] 通过: ${REQUIRED_IN_ZIP.length} 项许可证/声明已在归档内（归档共 ${names.size} 条）。`);
}

fs.rmSync(STAGING_DIR, { recursive: true, force: true });

// ── Extraction marker: a changed hash makes the app re-unpack on next launch ────────────────────
const zipBuffer = fs.readFileSync(ZIP_TARGET);
const hash = crypto.createHash('sha256').update(zipBuffer).digest('hex');
const rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const marker = `${rootPkg.version}-${hash.slice(0, 16)}`;
fs.writeFileSync(VERSION_MARKER, marker, 'utf8');
console.log(`[bundle-android] app_bundle.zip: ${(zipBuffer.length / 1024 / 1024).toFixed(2)} MB · bundle.sha256: ${marker}`);

// ── Gate C: nothing besides this tool's own output sits in src/main/assets ──────────────────────
console.log('[bundle-android] C/3 assets 白名单校验…');
{
  const allowed = new Set(['app_bundle.zip', 'bundle.sha256']);
  const strays = fs.readdirSync(ANDROID_ASSETS_DIR, { withFileTypes: true })
    .filter((e) => !allowed.has(e.name))
    .map((e) => e.name + (e.isDirectory() ? '/' : ''));
  if (strays.length) {
    console.error('✘ [bundle-android] src/main/assets 混入了非本工具生成的文件，会原样进 APK：');
    for (const s of strays) console.error(`    - ${s}`);
    process.exit(1);
  }
  console.log('[bundle-android] 通过: app_bundle.zip, bundle.sha256');
}

console.log('[bundle-android] Done!');
