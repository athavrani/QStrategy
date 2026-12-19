/**
 * KiteStrategy version utility: reads and updates app.json and package.json.
 *
 * Releases of this app are tagged `kite-v<version>` and are never GitHub's "latest release" (that slot belongs to the
 * QStrategy app next door, whose update link is `releases/latest/download/QStrategy.apk`). So the APK link that the
 * in-app updater follows is written into app.json for each version, pointing at that exact tag.
 */

const fs = require('fs');
const path = require('path');

const projectRoot = path.resolve(__dirname, '..');
const appJsonPath = path.join(projectRoot, 'app.json');
const pkgJsonPath = path.join(projectRoot, 'package.json');

const REPO = 'athavrani/QStrategy';
const APP_PATH_IN_REPO = 'Operator-Kite';
const APK_NAME = 'KiteStrategy.apk';

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const writeJson = (file, data) => fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', 'utf8');

const tagFor = (version) => `kite-v${version}`;
const apkUrlFor = (version) => `https://github.com/${REPO}/releases/download/${tagFor(version)}/${APK_NAME}`;
const manifestUrl = () => `https://raw.githubusercontent.com/${REPO}/main/${APP_PATH_IN_REPO}/app.json`;

const command = process.argv[2] || 'get';

if (command === 'get') {
  const app = readJson(appJsonPath);
  console.log(JSON.stringify({ version: app.expo?.version || '0.1.0', versionCode: app.expo?.android?.versionCode || 1 }));
  process.exit(0);
}

if (command === 'bump' || command === 'set') {
  const target = process.argv[3] || 'patch';
  const notes = process.argv[4] || '';
  const app = readJson(appJsonPath);
  const pkg = readJson(pkgJsonPath);

  const currentVer = app.expo?.version || '0.1.0';
  const currentCode = app.expo?.android?.versionCode || 1;

  let newVer = currentVer;
  if (command === 'set') {
    newVer = target.replace(/^v/i, '').trim();
  } else {
    const [maj, min, pat] = currentVer.split('.').map((n) => parseInt(n, 10) || 0);
    if (target === 'major') newVer = `${maj + 1}.0.0`;
    else if (target === 'minor') newVer = `${maj}.${min + 1}.0`;
    else newVer = `${maj}.${min}.${pat + 1}`;
  }
  const newCode = currentCode + 1;

  app.expo.version = newVer;
  app.expo.android = { ...(app.expo.android || {}), versionCode: newCode };
  app.expo.extra = {
    ...(app.expo.extra || {}),
    updateManifestUrl: manifestUrl(),
    apkDownloadUrl: apkUrlFor(newVer),
    ...(notes ? { releaseNotes: notes } : {}),
  };
  pkg.version = newVer;
  writeJson(appJsonPath, app);
  writeJson(pkgJsonPath, pkg);

  console.log(JSON.stringify({ previousVersion: currentVer, newVersion: newVer, previousVersionCode: currentCode, newVersionCode: newCode, tag: tagFor(newVer) }));
  process.exit(0);
}

console.error(`Unknown command: ${command}`);
process.exit(1);
