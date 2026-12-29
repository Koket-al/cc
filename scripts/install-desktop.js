#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const DESKTOP_ID = 'closed-chord.desktop';
const APP_ID = 'closed-chord';

function writeFileAtomic(filePath, content, mode = 0o644) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode });
  fs.chmodSync(tmpPath, mode);
  fs.renameSync(tmpPath, filePath);
}

function buildDesktopEntry({ execPath, iconPath }) {
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Version=1.0',
    'Name=Closed Chord',
    'GenericName=Lid-Closed Audio Guard',
    'Comment=Keep music playing safely with the laptop lid closed',
    `Exec=${execPath}`,
    `Icon=${iconPath}`,
    'Terminal=false',
    'Categories=AudioVideo;Utility;',
    'StartupNotify=true',
    'StartupWMClass=closed-chord',
    ''
  ].join('\n');
}

function buildCcWrapperScript({ closedChordBin, systemCcPath = '/usr/bin/cc' }) {
  return [
    '#!/usr/bin/env bash',
    '# Launch Closed Chord when invoked as `cc` with no args or Closed Chord flags,',
    '# while preserving system C compiler invocations (cargo/make/gcc) seamlessly.',
    'if [[ "$#" -eq 0 ]]; then',
    `  exec "${closedChordBin}"`,
    'fi',
    'case "$1" in',
    '  --live|--dry-run|--hidden|--recover|--debug|--layer-mode=*|--failsafe-sec=*)',
    `    exec "${closedChordBin}" "$@"`,
    '    ;;',
    'esac',
    `exec "${systemCcPath}" "$@"`,
    ''
  ].join('\n');
}

function buildClosedChordBinScript(launchScriptPath) {
  return [
    '#!/usr/bin/env bash',
    `exec "${launchScriptPath}" "$@"`,
    ''
  ].join('\n');
}

function findGroupedWindowListConfigs(cinnamonSpicesDir) {
  const gwlDir = path.join(cinnamonSpicesDir, 'grouped-window-list@cinnamon.org');
  if (!fs.existsSync(gwlDir)) {
    return [];
  }
  return fs
    .readdirSync(gwlDir)
    .filter((name) => /^\d+\.json$/.test(name))
    .sort()
    .map((name) => path.join(gwlDir, name));
}

function updateGroupedWindowListPin(configPath, desktopId, pin) {
  const raw = fs.readFileSync(configPath, 'utf8');
  const data = JSON.parse(raw);
  if (!data['pinned-apps'] || !Array.isArray(data['pinned-apps'].value)) {
    return { updated: false, reason: 'missing pinned-apps.value array' };
  }
  const current = data['pinned-apps'].value;
  const hasEntry = current.includes(desktopId);
  if (pin && hasEntry) {
    return { updated: false, pinnedApps: [...current], alreadyPresent: true };
  }
  if (!pin && !hasEntry) {
    return { updated: false, pinnedApps: [...current], alreadyAbsent: true };
  }
  data['pinned-apps'].value = pin
    ? [...current, desktopId]
    : current.filter((item) => item !== desktopId);
  writeFileAtomic(configPath, `${JSON.stringify(data, null, 4)}\n`, 0o644);
  return { updated: true, pinnedApps: [...data['pinned-apps'].value] };
}

function installDesktop({
  homeDir = os.homedir(),
  repoRoot = REPO_ROOT,
  systemCcPath = '/usr/bin/cc'
} = {}) {
  const launchScriptPath = path.join(repoRoot, 'scripts', 'closed-chord-launch.sh');
  const srcIconPath = path.join(repoRoot, 'assets', 'icons', `${APP_ID}.png`);
  const binDir = path.join(homeDir, '.local', 'bin');
  const closedChordBin = path.join(binDir, APP_ID);
  const ccBin = path.join(binDir, 'cc');
  const appsDir = path.join(homeDir, '.local', 'share', 'applications');
  const desktopFilePath = path.join(appsDir, DESKTOP_ID);
  const installedIconPath = path.join(
    homeDir,
    '.local',
    'share',
    'icons',
    'hicolor',
    '256x256',
    'apps',
    `${APP_ID}.png`
  );
  const cinnamonSpicesDir = path.join(homeDir, '.config', 'cinnamon', 'spices');

  if (!fs.existsSync(launchScriptPath)) {
    throw new Error(`Missing launcher script: ${launchScriptPath}`);
  }
  fs.chmodSync(launchScriptPath, 0o755);

  if (fs.existsSync(srcIconPath)) {
    fs.mkdirSync(path.dirname(installedIconPath), { recursive: true });
    fs.copyFileSync(srcIconPath, installedIconPath);
  }

  writeFileAtomic(closedChordBin, buildClosedChordBinScript(launchScriptPath), 0o755);
  writeFileAtomic(ccBin, buildCcWrapperScript({ closedChordBin, systemCcPath }), 0o755);

  const iconForDesktop = fs.existsSync(srcIconPath) ? srcIconPath : installedIconPath;
  writeFileAtomic(
    desktopFilePath,
    buildDesktopEntry({ execPath: closedChordBin, iconPath: iconForDesktop }),
    0o644
  );

  const gwlConfigs = findGroupedWindowListConfigs(cinnamonSpicesDir);
  const pinResults = gwlConfigs.map((cfg) => ({
    configPath: cfg,
    ...updateGroupedWindowListPin(cfg, DESKTOP_ID, true)
  }));

  return {
    closedChordBin,
    ccBin,
    desktopFilePath,
    installedIconPath,
    pinResults
  };
}

function uninstallDesktop({ homeDir = os.homedir() } = {}) {
  const binDir = path.join(homeDir, '.local', 'bin');
  const closedChordBin = path.join(binDir, APP_ID);
  const ccBin = path.join(binDir, 'cc');
  const desktopFilePath = path.join(homeDir, '.local', 'share', 'applications', DESKTOP_ID);
  const installedIconPath = path.join(
    homeDir,
    '.local',
    'share',
    'icons',
    'hicolor',
    '256x256',
    'apps',
    `${APP_ID}.png`
  );
  const cinnamonSpicesDir = path.join(homeDir, '.config', 'cinnamon', 'spices');

  const removed = [];
  for (const target of [closedChordBin, ccBin, desktopFilePath, installedIconPath]) {
    if (fs.existsSync(target)) {
      fs.unlinkSync(target);
      removed.push(target);
    }
  }

  const gwlConfigs = findGroupedWindowListConfigs(cinnamonSpicesDir);
  const pinResults = gwlConfigs.map((cfg) => ({
    configPath: cfg,
    ...updateGroupedWindowListPin(cfg, DESKTOP_ID, false)
  }));

  return { removed, pinResults };
}

if (require.main === module) {
  const uninstall = process.argv.includes('--uninstall');
  if (uninstall) {
    const res = uninstallDesktop();
    console.log('Closed Chord desktop integration uninstalled:', JSON.stringify(res, null, 2));
  } else {
    const res = installDesktop();
    console.log('Closed Chord desktop integration installed:', JSON.stringify(res, null, 2));
  }
}

module.exports = {
  DESKTOP_ID,
  buildDesktopEntry,
  buildCcWrapperScript,
  buildClosedChordBinScript,
  findGroupedWindowListConfigs,
  updateGroupedWindowListPin,
  installDesktop,
  uninstallDesktop
};
