# Closed Chord — Progress & Verification Log

## Phase Status

| Phase | Status | Summary |
|---|---|---|
| Phase 0 — Inspect (read-only) | Done | Verified OS (Mint 22.3 / Cinnamon 6.6.4 / X11), Node (`v20.20.2` system, `v24.22.2` nvm), GSettings keys/ranges, inhibitors (`csd-power` holds `handle-lid-switch`), `playerctl 2.4.1`, `upower 1.90.3`, `coretemp` (`Package id 0`), and Cinnamon `systray@cinnamon.org` architecture. Documented in `docs/PLAN.md`. |
| Phase 1 — Service Prototypes (read-only) | Done | Implemented `exec`, `gdbus`, `gsettings`, `mpris`, `upower`, `logind`, `hwmon`, `platform/index.js`, `media/lid/battery/temperature` services, and `scripts/doctor.js`. Verified live read-only detection of `brave.instance15153`, UPower lid/battery (`100%`, AC), logind (`LidClosed=false`), and `coretemp:Package id 0` (`56–57 °C`). `npm run doctor`: 17/17 pass/warn (only Electron binary pending Phase 3). |
| Phase 2 — Core Logic & Dry-Run | Done | Implemented `session.js` (pure state machine), `settings.js`, `coordinator.js`, `power.js`, `inhibitor.js`, `screensaver.js`, `dpms.js`, `suspend.js`, `recovery.js`, `watchdog.js`, `scripts/recover.js`, and 25 unit tests using fixtures and fake runner. All 25/25 unit tests pass on Node `v20.20.2` and `v24.22.2`. |
| Phase 3 — Electron Shell (dry-run) | Done | Implemented `assets/icons/*` (5 PNG icons), `preload.js` (narrow `contextBridge`), `ipc.js` (`senderFrame` validation + settings allowlist), `window.js` (sandboxed, renderer destroyed on close), `tray.js` (Cinnamon `systray@cinnamon.org` verified: `[LookingGlass/info] Adding systray: electron`), `shortcuts.js`, `main.js` (`--recover`, single-instance lock, dry-run default), and dark HTML/CSS/JS UI (`textContent`-only). `npm run doctor`: 17/17 pass; `npm test`: 27/27 pass; `--recover --dry-run`: exit 0; single-instance lock: exit 0 & focused existing window. Tray-only (`--hidden`) idle measurement via `top -b -d 3 -n 2`: `0.0%` CPU across all 6 Electron processes, zero renderer process, main `RES=138,208 KB` (`SHR=110,604 KB`), sum of process `RES` across main+gpu+network+zygotes=`456,220 KB` (`445.5 MB`, including shared Chromium pages). |
| Phase 4 — Live Gates A–F | In Progress | Awaiting user approval for **Gate A** (live arm/disarm with lid open). |
| Phase 5 — Packaging & Docs | Pending | — |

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
