/**
 * QStrategy Version Management Utility
 * Reads and updates app.json and package.json safely without PowerShell escaping bugs.
 */

const fs = require('fs');
const path = require('path');

const projectRoot = path.resolve(__dirname, '..');
const appJsonPath = path.join(projectRoot, 'app.json');
const pkgJsonPath = path.join(projectRoot, 'package.json');
const buildGradlePath = path.join(projectRoot, 'android', 'app', 'build.gradle');

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJson(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

// Installed QStrategy apps read https://raw.githubusercontent.com/athavrani/QStrategy/main/app.json to find updates.
// The app now lives in Operator-Dhan/, so the repository root keeps a small stub with just the fields the updater reads.
// Every version bump rewrites it, so it can never drift from Operator-Dhan/app.json.
const stubPath = path.resolve(projectRoot, '..', 'app.json');

function syncUpdateStub(app) {
  if (!fs.existsSync(stubPath)) return;
  let current;
  try {
    current = readJson(stubPath);
  } catch {
    return;
  }
  if (!current.expo?.extra?.updateFeedStub) return; // only ever overwrite a file this tool created
  const extra = app.expo.extra || {};
  writeJson(stubPath, {
    expo: {
      name: app.expo.name,
      version: app.expo.version,
      android: { versionCode: app.expo.android.versionCode },
      extra: {
        updateFeedStub: true,
        apkDownloadUrl: extra.apkDownloadUrl,
        releaseNotes: extra.releaseNotes,
      },
    },
  });
}

const command = process.argv[2] || 'get';

if (command === 'get') {
  const app = readJson(appJsonPath);
  const version = app.expo?.version || '1.0.0';
  const versionCode = app.expo?.android?.versionCode || 1;
  console.log(JSON.stringify({ version, versionCode }));
  process.exit(0);
}

if (command === 'bump' || command === 'set') {
  const target = process.argv[3] || 'patch';
  const notes = process.argv[4] || '';

  const app = readJson(appJsonPath);
  const pkg = readJson(pkgJsonPath);

  const currentVer = app.expo?.version || '1.0.0';
  const currentCode = app.expo?.android?.versionCode || 1;

  let newVer = currentVer;
  if (command === 'set') {
    newVer = target.replace(/^v/i, '').trim();
  } else {
    // bump
    const parts = currentVer.split('.').map((n) => parseInt(n, 10) || 0);
    let major = parts[0] || 1;
    let minor = parts[1] || 0;
    let patch = parts[2] || 0;

    if (target === 'major') {
      major += 1;
      minor = 0;
      patch = 0;
    } else if (target === 'minor') {
      minor += 1;
      patch = 0;
    } else {
      // patch
      patch += 1;
    }
    newVer = `${major}.${minor}.${patch}`;
  }

  const newCode = currentCode + 1;

  // Update app.json
  if (!app.expo) app.expo = {};
  app.expo.version = newVer;
  if (!app.expo.android) app.expo.android = {};
  app.expo.android.versionCode = newCode;
  if (!app.expo.extra) app.expo.extra = {};
  if (notes) {
    app.expo.extra.releaseNotes = notes;
  }

  // Update package.json
  pkg.version = newVer;

  writeJson(appJsonPath, app);
  writeJson(pkgJsonPath, pkg);
  syncUpdateStub(app);

  // Update android/app/build.gradle fallback values
  if (fs.existsSync(buildGradlePath)) {
    let gradle = fs.readFileSync(buildGradlePath, 'utf8');
    gradle = gradle.replace(/return\s+["']\d+\.\d+\.\d+["']/, `return "${newVer}"`);
    gradle = gradle.replace(/return\s+\d+(\s*\/\/\s*fallback versionCode)?/, `return ${newCode}`);
    fs.writeFileSync(buildGradlePath, gradle, 'utf8');
  }

  console.log(
    JSON.stringify({
      previousVersion: currentVer,
      newVersion: newVer,
      previousVersionCode: currentCode,
      newVersionCode: newCode,
      notes: notes || app.expo.extra.releaseNotes,
    })
  );
  process.exit(0);
}

console.error(`Unknown command: ${command}`);
process.exit(1);
