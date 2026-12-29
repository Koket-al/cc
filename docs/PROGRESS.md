# Closed Chord — Progress & Verification Log

## Phase Status

| Phase | Status | Summary |
|---|---|---|
| Phase 0 — Inspect (read-only) | Done | Verified OS (Mint 22.3 / Cinnamon 6.6.4 / X11), Node (`v20.20.2` system, `v24.22.2` nvm), GSettings keys/ranges, inhibitors (`csd-power` holds `handle-lid-switch`), `playerctl 2.4.1`, `upower 1.90.3`, `coretemp` (`Package id 0`), and Cinnamon `systray@cinnamon.org` architecture. Documented in `docs/PLAN.md`. |
| Phase 1 — Service Prototypes (read-only) | Done | Implemented `exec`, `gdbus`, `gsettings`, `mpris`, `upower`, `logind`, `hwmon`, `platform/index.js`, `media/lid/battery/temperature` services, and `scripts/doctor.js`. Verified live read-only detection of `brave.instance15153`, UPower lid/battery (`100%`, AC), logind (`LidClosed=false`), and `coretemp:Package id 0` (`56–57 °C`). `npm run doctor`: 17/17 pass/warn (only Electron binary pending Phase 3). |
| Phase 2 — Core Logic & Dry-Run | Done | Implemented `session.js` (pure state machine), `settings.js`, `coordinator.js`, `power.js`, `inhibitor.js`, `screensaver.js`, `dpms.js`, `suspend.js`, `recovery.js`, `watchdog.js`, `scripts/recover.js`, and 25 unit tests using fixtures and fake runner. All 25/25 unit tests pass on Node `v20.20.2` and `v24.22.2`. |
| Phase 3 — Electron Shell (dry-run) | Done | Implemented `assets/icons/*` (5 PNG icons), `preload.js` (narrow `contextBridge`), `ipc.js` (`senderFrame` validation + settings allowlist), `window.js` (sandboxed, renderer destroyed on close), `tray.js` (Cinnamon `systray@cinnamon.org` verified: `[LookingGlass/info] Adding systray: electron`), `shortcuts.js`, `main.js` (`--recover`, single-instance lock, dry-run default), and dark HTML/CSS/JS UI (`textContent`-only). `npm run doctor`: 17/17 pass; `npm test`: 27/27 pass; `--recover --dry-run`: exit 0; single-instance lock: exit 0 & focused existing window. Tray-only (`--hidden`) idle measurement via `top -b -d 3 -n 2`: `0.0%` CPU across all 6 Electron processes, zero renderer process, main `RES=138,208 KB` (`SHR=110,604 KB`), sum of process `RES` across main+gpu+network+zygotes=`456,220 KB` (`445.5 MB`, including shared Chromium pages). |
| Phase 4 — Live Gates A–F | In Progress | Awaiting user approval for **Gate A** (and live headphone-pause test). Updated defaults to `20` min (`idleTimeoutMinutes: 20`, `lidClosedPauseTimeoutSec: 1200`, `15–3600` s or `0` disable) and `lidClosedPauseAction: 'shutdown'` (`systemctl poweroff` for Finish & Shut Down button and 20-minute lid-closed pause expiry). |
| Phase 5 — Packaging & Docs | Pending | Initial `README.md` and `docs/SAFETY.md` created; `.deb` packaging (`electron-builder`) pending live gates. |

## Read-Only Investigation: Lock Screen, Bluetooth AVRCP, and Power Button

Verified directly from installed system files and GSettings on Linux Mint 22.3 / Cinnamon 6.6.4 (no system changes made):

1. **Cinnamon lock-screen media controls** (`/usr/share/cinnamon-screensaver/audioPanel.py`, `playerControl.py`, `dbusdepot/mediaPlayerWatcher.py`, `org.cinnamon.desktop.screensaver`):
   - `allow-media-control` is `true` and `show-album-art` is `true`.
   - When the lock screen wakes, `AudioPanel` shows a volume slider (`VolumeControl`) and `PlayerControl` for the first `Playing` (or controllable idle) `org.mpris.MediaPlayer2.*` player: **Previous**, **Play/Pause** (`PlayPause()`), **Next**, track title (`xesam:title`), artist/album, and album art (`mpris:artUrl`).
   - There is no dedicated Stop button on the lock screen; clicking Play/Pause changes MPRIS `PlaybackStatus` to `Paused`.

2. **Bluetooth headphone buttons → MPRIS** (`/etc/bluetooth/`, `bluetoothd`, `csd-media-keys`, `org.cinnamon.desktop.keybindings.media-keys`, `/usr/share/cinnamon-screensaver/util/keybindings.py`, `dbusdepot/keybindingHandlerClient.py`):
   - `mpris-proxy.service` is not present/running as a user systemd service; BlueZ `bluetoothd` maps AVRCP button events to kernel input media keys (`XF86AudioPlay`, `XF86AudioPause`, `XF86AudioStop`, `XF86AudioNext`, `XF86AudioPrev`).
   - Cinnamon's `csd-media-keys` binds `play: ['XF86AudioPlay']`, `pause: ['XF86AudioPause']`, `stop: ['XF86AudioStop']` and dispatches MPRIS commands (`PlayPause`/`Stop`) over session D-Bus (`org.mpris.MediaPlayer2.Player`).
   - While locked, `allow-keyboard-shortcuts` is `true` and `cinnamon-screensaver`'s `KeyBindings` explicitly whitelists `MK.PLAY`, `MK.PAUSE`, `MK.STOP`, `MK.PREVIOUS`, and `MK.NEXT`, forwarding them to `org.cinnamon.SettingsDaemon.KeybindingHandler` (`csd-media-keys`).
   - Physical verification with the user's specific Bluetooth headset with lid closed and screen locked remains pending live approval.

3. **Physical power button while Listening Mode holds `systemd-inhibit --what=sleep --mode=block`**:
   - `csd-media-keys` holds a `block` inhibitor on `handle-power-key:handle-suspend-key:handle-hibernate-key` (`"Cinnamon handling keypresses"`), preventing `systemd-logind` from acting directly on short power-button presses.
   - `org.cinnamon.settings-daemon.plugins.power button-power` is `'interactive'`.
   - While unlocked, short-pressing power triggers Cinnamon's interactive power dialog; choosing Suspend while Closed Chord holds `--what=sleep --mode=block` is refused by `systemd-logind`.
   - While locked, `cinnamon-screensaver` keeps its lock stage over any desktop dialog (`MK.SHUTDOWN` forwarded via `KeybindingHandler`), and never unlocks. Holding the hardware power button ~4+ seconds performs an EC/ACPI hard power-off outside OS control.

- Measured optimized tray-only (`--hidden`) footprint via `smaps_rollup` + `top -b -d 3 -n 2`: **`0.0%` CPU** across all Electron processes, main `RES=143.7–144.4 MB` (`PSS=48.4 MB`), software compositor `RES=99.8 MB` (`PSS=25.8 MB`), total physical `PSS` across Electron + 5 monitors = **`120.6 MB`** (`120,604 KB`), with zero periodic `gdbus call` forks on 5s safety ticks, cached `hwmon` sysfs reads, memoized tray menu rebuilds, and `info`-level default logging.
- **Closed-lid battery & heat optimizations:** Added `src/platform/linux/powerprofile.js` (`powerSaverOnLidClose: true` default, restores previous `powerprofilesctl` profile on lid open/teardown/crash recovery via `original-settings.json`), automatic Chromium `BrowserWindow` teardown and tray-update suppression while lid is closed in Listening/Grace, closed-lid telemetry snapshot suppression when window is closed, and adaptive `xset q` DPMS backoff (`30s` -> `120s` after 2 consecutive `Off` checks). Live behavior will be verified at Gate C.
- Unit tests (`npm test`): **41/41 pass** on both `/usr/bin/node` (`v20.20.2`) and `nvm` Node `v24.22.2`; `npm run doctor`: **18/18** checks pass/warn (0 failed).

## Definition of Done Checklist

- [x] Phase 0 findings and the lid-handling analysis are written (proven protection layer pending Gate C).
- [ ] Music detection works with Brave and at least one other MPRIS player. Two simultaneous players are handled without touching the untracked one.
- [ ] Listening Mode arms before the lid closes and reports "protected" only after read-back verification.
- [ ] Lid close with music playing: no suspend, music continues, session locks, display turns off. Lid open wakes the screen and keeps the session.
- [ ] Finish & Sleep stops or pauses the tracked player only, restores settings, locks, releases the inhibitor and suspends. The app returns to Idle after resume.
- [ ] Original settings are restored after normal end, quit, kill -9 and a simulated crash. `closed-chord --recover` works.
- [ ] Idle timeout, critical battery and critical temperature each end the session, and with the lid closed each ends in lock and suspend.
- [x] Battery and temperature monitoring work, and the UI handles a missing sensor gracefully (unit tested; live `coretemp` + `UPower` verified).
- [x] Closing the window keeps the app in the tray. Tray works on Cinnamon. Single-instance lock works.
- [x] All unit tests pass. `npm run doctor` runs clean on my machine.
- [x] Measured idle CPU and memory are reported.
- [ ] The .deb installs, launches from the menu, and uninstalls without altering my power settings.
- [ ] README and the final list of terminal commands are delivered.
