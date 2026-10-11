#!/usr/bin/env node
// scripts/build-android.mjs — build the Android APK: bundle the game tree, assemble with Gradle,
// then zipalign and sign outside Gradle so the release buildType needs no signingConfig and the
// keystore password never appears on a command line.
//
//   node scripts/build-android.mjs              debug APK (Gradle's own debug keystore)
//   node scripts/build-android.mjs --release    aligned + v2/v3 signed release APK into dist/
//
// Requires: JDK 17 on JAVA_HOME, Android SDK at android/local.properties sdk.dir.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ANDROID = path.join(ROOT, 'android');
const IS_WIN = process.platform === 'win32';
const RELEASE = process.argv.includes('--release');
const SKIP_BUNDLE = process.argv.includes('--skip-bundle');
const VARIANT = RELEASE ? 'release' : 'debug';
const OUT_DIR = path.join(ROOT, 'dist');

const die = (msg) => { console.error(`\n✘ ${msg}`); process.exit(1); };

/**
 * Windows note: `shell: true` lets cmd.exe re-split argv, and Node itself lives under a path with a
 * space here, so nothing goes through the shell. Batch files cannot be spawned directly (EINVAL since
 * Node 18), so they run as `cmd /c <batch> <args…>` — libuv quotes each argument on its own, and
 * hand-wrapping the batch path in quotes would just get it escaped a second time.
 */
function run(cmd, args, opts = {}) {
  const env = { ...process.env, ...opts.env };
  const bat = IS_WIN && /\.(bat|cmd)$/i.test(cmd);
  const file = bat ? (process.env.ComSpec || 'cmd.exe') : cmd;
  const argv = bat ? ['/c', cmd, ...args] : args;
  console.log(`\n$ ${path.basename(cmd)} ${args.join(' ')}`);
  const r = spawnSync(file, argv, { cwd: opts.cwd || ROOT, stdio: 'inherit', shell: false, ...opts, env });
  if (r.status !== 0) die(`${path.basename(cmd)} 失败（退出码 ${r.status}）`);
  return r;
}

/** `key=value` from android/local.properties, with Java-properties backslash unescaping. */
function localProps() {
  const file = path.join(ANDROID, 'local.properties');
  const out = {};
  if (!fs.existsSync(file)) return out;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = /^([A-Za-z_][\w.]*)=(.*)$/.exec(line);
    if (m && !line.startsWith('#')) out[m[1]] = m[2].replace(/\\(.)/g, '$1').trim();
  }
  return out;
}

const props = localProps();
const sdk = props['sdk.dir'] || process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
if (!sdk || !fs.existsSync(sdk)) die(`找不到 Android SDK：请在 android/local.properties 写 sdk.dir`);

const javaHome = process.env.JAVA_HOME;
if (!javaHome || !fs.existsSync(path.join(javaHome, 'bin'))) die('找不到 JDK：请设置 JAVA_HOME（需要 JDK 17）');
const java = path.join(javaHome, 'bin', IS_WIN ? 'java.exe' : 'java');

// ── 1. Stage + zip the game tree into src/main/assets ───────────────────────────────────────────
if (SKIP_BUNDLE) {
  if (!fs.existsSync(path.join(ANDROID, 'app', 'src', 'main', 'assets', 'app_bundle.zip'))) {
    die('--skip-bundle 但 app_bundle.zip 不存在，请先不带该参数跑一次');
  }
  console.log('[1/3] 跳过打包（--skip-bundle），沿用现有 app_bundle.zip');
} else {
  run(process.execPath, [path.join(ROOT, 'tools', 'bundle-android.mjs')]);
}

// ── 2. Gradle assemble ─────────────────────────────────────────────────────────────────────────
// The shell ships a 22-line gradlew.bat shim that only *finds* an installed Gradle (it expects one
// under a hardcoded wrapper dist hash) and never downloads it, so resolve a real Gradle ourselves.
function findGradle() {
  const exe = IS_WIN ? 'gradle.bat' : 'bin/gradle';
  const fromEnv = process.env.GRADLE_HOME ? path.join(process.env.GRADLE_HOME, exe) : null;
  const local = path.resolve(ANDROID, '..', '..', '.tools', 'gradle-8.0.2', IS_WIN ? 'bin/gradle.bat' : 'bin/gradle');
  const shim = path.join(ANDROID, IS_WIN ? 'gradlew.bat' : 'gradlew');
  for (const p of [fromEnv, local, shim]) if (p && fs.existsSync(p)) return p;
  return null;
}

const gradleCmd = findGradle();
if (!gradleCmd) die('找不到 Gradle：设置 GRADLE_HOME，或把 gradle-8.0.2 放进 .tools/');
console.log(`\n使用 Gradle: ${path.relative(ROOT, gradleCmd)}`);
run(gradleCmd, [`assemble${VARIANT[0].toUpperCase()}${VARIANT.slice(1)}`], { cwd: ANDROID });

// AGP names the unsigned variant `app-release-unsigned.apk` and the debug one `app-debug.apk`;
// scan the output dir instead of guessing, preferring an unsigned build (we sign it ourselves).
const apkDir = path.join(ANDROID, 'app', 'build', 'outputs', 'apk', VARIANT);
const apks = fs.existsSync(apkDir) ? fs.readdirSync(apkDir).filter((f) => f.endsWith('.apk')) : [];
const pick = (re) => apks.find((f) => re.test(f));
const builtApk = (RELEASE && pick(/^app-release-unsigned\.apk$/)) || pick(new RegExp(`^app-${VARIANT}\\.apk$`)) || apks[0];
if (!builtApk) die(`Gradle 产物不存在。目录 ${path.relative(ROOT, apkDir)} 里有: ${apks.join(', ') || '(空)'}`);
console.log(`\nGradle 产物: ${path.relative(ROOT, path.join(apkDir, builtApk))}`);
const srcApk = path.join(apkDir, builtApk);

fs.mkdirSync(OUT_DIR, { recursive: true });
let finalApk = path.join(OUT_DIR, `Stronghold-Protocol-v${props.version || '0.0.0'}-android.apk`);

// ── 3. zipalign, then sign with build-tools apksigner (jar form: the .bat wrapper is brittle) ────
const btRoot = path.join(sdk, 'build-tools');
if (!fs.existsSync(btRoot)) die('SDK 里没有 build-tools');
const btVersion = fs.readdirSync(btRoot).sort().at(-1);
const bt = path.join(btRoot, btVersion);
const zipalign = path.join(bt, IS_WIN ? 'zipalign.exe' : 'zipalign');
const apksignerJar = path.join(bt, 'lib', 'apksigner.jar');
if (!fs.existsSync(zipalign) || !fs.existsSync(apksignerJar)) die(`build-tools ${btVersion} 缺 zipalign 或 lib/apksigner.jar`);

const aligned = path.join(OUT_DIR, 'aligned.unsigned.apk');
run(zipalign, ['-f', '4', srcApk, aligned]);

if (RELEASE) {
  const storeFile = props.SP_STORE_FILE || process.env.SP_STORE_FILE;
  const alias = props.SP_KEY_ALIAS || process.env.SP_KEY_ALIAS || 'stronghold';
  const passFile = path.join(ANDROID, '.sp-pass');
  const storePass = process.env.SP_STORE_PASSWORD || (fs.existsSync(passFile) ? fs.readFileSync(passFile, 'utf8').trim() : null);
  if (!storeFile || !storePass) die('release 签名需要 SP_STORE_FILE 与口令（android/.sp-pass 或环境变量 SP_STORE_PASSWORD）');

  finalApk = path.join(OUT_DIR, `Stronghold-Protocol-v0.2.4-android.apk`);
  const env = { ...process.env, SP_STORE_PASSWORD: storePass, SP_KEY_PASSWORD: storePass };
  run(java, ['-jar', apksignerJar, 'sign',
    '--ks', path.resolve(ANDROID, storeFile), '--ks-key-alias', alias,
    '--ks-pass', 'env:SP_STORE_PASSWORD', '--key-pass', 'env:SP_KEY_PASSWORD',
    '--out', finalApk, aligned], { env });
  fs.rmSync(aligned, { force: true });
  run(java, ['-jar', apksignerJar, 'verify', '--print-certs', finalApk], { env: { ...process.env, SP_STORE_PASSWORD: storePass } });
} else {
  fs.copyFileSync(aligned, finalApk);
  fs.rmSync(aligned, { force: true });
}

// ── 4. Report: size, SHA-256, bundle marker. Publish these with any build so installers can check.
const buf = fs.readFileSync(finalApk);
const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
const marker = fs.readFileSync(path.join(ANDROID, 'app', 'src', 'main', 'assets', 'bundle.sha256'), 'utf8').trim();
console.log(`\n── APK ─────────────────────────────────────────────
  文件      ${path.relative(ROOT, finalApk)}
  体积      ${(buf.length / 1024 / 1024).toFixed(1)} MB
  SHA-256   ${sha256}
  载荷标记  ${marker}
  变体      ${VARIANT}${RELEASE ? ' (signed, v2/v3)' : ' (debug-signed)'}
────────────────────────────────────────────────────`);
console.log('  安装到手机: adb install -r "' + finalApk + '"');
console.log('  注意: 包内含《明日方舟》游戏素材，版权归鹰角网络 / Yostar 所有，仅供个人非商业使用，请勿分发。');
