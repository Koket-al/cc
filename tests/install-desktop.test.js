'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { installDesktop, uninstallDesktop } = require('../scripts/install-desktop');

test('installDesktop installs launcher, safe cc wrapper, .desktop icon, and pins panel cleanly', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-desk-'));
  const repoDir = path.resolve(__dirname, '..');

  try {
    const gwlDir = path.join(tmpHome, '.config', 'cinnamon', 'spices', 'grouped-window-list@cinnamon.org');
    fs.mkdirSync(gwlDir, { recursive: true });
    const gwlFile = path.join(gwlDir, '2.json');
    fs.writeFileSync(
      gwlFile,
      JSON.stringify({
        'pinned-apps': {
          type: 'generic',
          value: ['firefox.desktop', 'org.gnome.Terminal.desktop']
        }
      }),
      'utf8'
    );

    const fakeBinDir = path.join(tmpHome, 'fake-sys');
    fs.mkdirSync(fakeBinDir, { recursive: true });
    const fakeCompiler = path.join(fakeBinDir, 'cc');
    fs.writeFileSync(fakeCompiler, '#!/usr/bin/env bash\necho "COMPILER:$*"\n', { mode: 0o755 });

    const res = installDesktop({
      homeDir: tmpHome,
      repoRoot: repoDir,
      systemCcPath: fakeCompiler
    });

    assert.equal(fs.existsSync(res.closedChordBin), true);
    assert.equal(fs.existsSync(res.ccBin), true);
    assert.equal(fs.existsSync(res.desktopFilePath), true);
    assert.equal(fs.existsSync(res.installedIconPath), true);

    const desktopContent = fs.readFileSync(res.desktopFilePath, 'utf8');
    assert.match(desktopContent, /StartupWMClass=closed-chord/);
    assert.match(desktopContent, new RegExp(`Exec=${res.closedChordBin}`));

    const gwlAfter = JSON.parse(fs.readFileSync(gwlFile, 'utf8'));
    assert.deepEqual(gwlAfter['pinned-apps'].value, [
      'firefox.desktop',
      'org.gnome.Terminal.desktop',
      'closed-chord.desktop'
    ]);

    // Idempotent second install does not duplicate pinned entry
    installDesktop({ homeDir: tmpHome, repoRoot: repoDir, systemCcPath: fakeCompiler });
    const gwlSecond = JSON.parse(fs.readFileSync(gwlFile, 'utf8'));
    assert.equal(
      gwlSecond['pinned-apps'].value.filter((x) => x === 'closed-chord.desktop').length,
      1
    );

    // Compiler invocations through cc still forward to system C compiler
    const compilerOut = execFileSync(res.ccBin, ['--version'], { encoding: 'utf8' });
    assert.equal(compilerOut.trim(), 'COMPILER:--version');

    // Uninstall removes wrapper files and unpins from grouped-window-list
    uninstallDesktop({ homeDir: tmpHome });
    assert.equal(fs.existsSync(res.closedChordBin), false);
    assert.equal(fs.existsSync(res.ccBin), false);
    assert.equal(fs.existsSync(res.desktopFilePath), false);
    const gwlUninstalled = JSON.parse(fs.readFileSync(gwlFile, 'utf8'));
    assert.deepEqual(gwlUninstalled['pinned-apps'].value, [
      'firefox.desktop',
      'org.gnome.Terminal.desktop'
    ]);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
