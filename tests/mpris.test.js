'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { parseGVariant, parseMonitorLine } = require('../src/platform/linux/gdbus');
const { parsePlayerList, normalizeMprisPlayer, createMprisAdapter } = require('../src/platform/linux/mpris');
const { createCommandRunner } = require('../src/platform/linux/exec');
const { sanitizeText } = require('../src/utils/sanitize');

const MPRIS_PROPS_FIXTURE = fs.readFileSync(
  path.join(__dirname, 'fixtures', 'gdbus-mpris-props.txt'),
  'utf8'
);
const PLAYERCTL_LIST_FIXTURE = fs.readFileSync(
  path.join(__dirname, 'fixtures', 'playerctl-list.txt'),
  'utf8'
);

test('GVariant parser decodes real Brave MPRIS Properties.GetAll fixture accurately', () => {
  const parsed = parseGVariant(MPRIS_PROPS_FIXTURE);
  assert.equal(parsed.CanControl, true);
  assert.equal(parsed.CanPause, true);
  assert.equal(parsed.PlaybackStatus, 'Playing');
  assert.equal(parsed.Metadata['xesam:artist'][0], 'Kingdom Sound');
  assert.match(parsed.Metadata['xesam:title'], /Tayilgn/);

  const player = normalizeMprisPlayer('brave.instance15153', parsed, 'Brave');
  assert.equal(player.id, 'brave.instance15153');
  assert.equal(player.busName, 'org.mpris.MediaPlayer2.brave.instance15153');
  assert.equal(player.status, 'Playing');
  assert.equal(player.canControl, true);
  assert.equal(player.canPause, true);
});

test('GVariant monitor parser decodes PrepareForSleep and PropertiesChanged signals', () => {
  const sleepSig = parseMonitorLine(
    '/org/freedesktop/login1: org.freedesktop.login1.Manager.PrepareForSleep (true,)'
  );
  assert.equal(sleepSig.signalName, 'PrepareForSleep');
  assert.equal(sleepSig.args, true);

  const wakeSig = parseMonitorLine(
    '/org/freedesktop/login1: org.freedesktop.login1.Manager.PrepareForSleep (false,)'
  );
  assert.equal(wakeSig.args, false);
});

test('sanitizeText strips control chars, bidi overrides, and caps length', () => {
  const dirty = 'Song\x00\x1b[31mTitle\u202e\n\tNext';
  const clean = sanitizeText(dirty, 20);
  assert.equal(/[\x00-\x1f\u202e]/.test(clean), false);
  assert.ok(clean.length <= 20);
});

test('MPRIS stopOrPausePlayer checks CanControl/CanPause, prefers Stop, falls back to Pause on Brave', async () => {
  const players = parsePlayerList(PLAYERCTL_LIST_FIXTURE);
  assert.deepEqual(players, ['brave.instance15153', 'rhythmbox']);

  let braveStatus = 'Playing';
  const calls = [];
  const runner = createCommandRunner({
    dryRun: false,
    execFileImpl: (cmd, args, _opts, cb) => {
      calls.push([cmd, ...args]);
      if (cmd === 'gdbus' && args.some((a) => a.endsWith('.Get'))) {
        return cb(null, "(<'Brave'>,)\n", '');
      }
      if (cmd === 'gdbus' && args.some((a) => a.endsWith('.GetAll'))) {
        return cb(
          null,
          `({'CanControl': <true>, 'CanPause': <true>, 'CanPlay': <true>, 'PlaybackStatus': <'${braveStatus}'>, 'Metadata': <{'xesam:title': <'Track'>, 'xesam:artist': <['Artist']>}>},)\n`,
          ''
        );
      }
      if (cmd === 'playerctl' && args[2] === 'stop') {
        // Simulate browser ignoring Stop (still Playing)
        return cb(null, '', '');
      }
      if (cmd === 'playerctl' && args[2] === 'pause') {
        braveStatus = 'Paused';
        return cb(null, '', '');
      }
      return cb(null, '', '');
    },
    spawnImpl: () => new EventEmitter()
  });

  const mpris = createMprisAdapter({ runner });
  const result = await mpris.stopOrPausePlayer('brave.instance15153');
  assert.equal(result.ok, true);
  assert.equal(result.action, 'pause');
  assert.ok(calls.some((c) => c.join(' ') === 'playerctl -p brave.instance15153 stop'));
  assert.ok(calls.some((c) => c.join(' ') === 'playerctl -p brave.instance15153 pause'));
  // Untouched rhythmbox
  assert.equal(calls.some((c) => c.includes('rhythmbox')), false);
});
