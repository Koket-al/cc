# Closed Chord — Safety Architecture & Invariants

Closed Chord prioritizes physical hardware safety and predictable power settings above all else.

## Thermal & Physical Warning

> **WARNING:** Never leave a laptop awake and running with the lid closed inside a backpack, bag, sleeve, or on soft bedding/pillows. Closed-lid cooling is substantially worse than open-lid cooling. Even with CPU thermal limits enabled, trapped heat inside an enclosed space can damage hardware or batteries.

---

## Non-Negotiable Safety Invariants

1. **Inactive means untouched.** When Listening Mode is inactive (`Idle`), Closed Chord modifies no GSettings keys and holds no sleep inhibitor. Closing the lid triggers Cinnamon's default behavior (`suspend`).
2. **Arm before the lid closes.** Protection (`gsettings` override + `systemd-inhibit --what=sleep --mode=block`) is applied and verified *before* the lid closes, never in reaction to a lid-close event. `Idle` never auto-arms while the lid is already closed.
3. **Fail closed.** The UI and tray report `Listening (protected)` only after read-back confirms both the active block inhibitor (`systemd-inhibit --list`) and the modified GSettings values (`gsettings get`). If verification fails, any partial change is rolled back immediately and the UI reports `Not protected: closing the lid will suspend`.
4. **Persist originals first.** Before changing any key, all `org.cinnamon.settings-daemon.plugins.power` keys starting with `lid-close` are atomically written (`tmp -> fsync -> rename`, `0600`) to `~/.local/state/closed-chord/original-settings.json` with timestamp and PID. The file is deleted only after verified restore.
5. **Restore on every exit path.** Normal end, tray/window quit, `SIGINT`, `SIGTERM`, `uncaughtException`, `PrepareForSleep`, crash recovery on next launch, and a detached `watchdog.js` daemon all restore original settings and verify byte-for-byte. Manual recovery is always available via `closed-chord --recover` or `npm run recover`.
6. **Never leave a closed laptop stranded awake.** If Listening Mode ends for any reason while the lid is closed (headphone/lock-screen pause timeout, idle timeout, critical battery, critical CPU temperature, quit, or crash recovery), Closed Chord locks the screen, restores original settings, releases the inhibitor, and runs `systemctl suspend`.
7. **No forgotten sessions.** If no tracked player is `Playing` within the configured idle timeout (`idleTimeoutMinutes`, default `20`) or the lid-closed pause timeout (`lidClosedPauseTimeoutSec`, default `1200` s = `20` min), the session finishes automatically.
8. **Protection is never bypassed.** Closed Chord never modifies `/etc/systemd/logind.conf`, fan/thermal governors, or anything under `/etc`, never requires `sudo`, and never permanently disables sleep. When `powerSaverOnLidClose` is enabled, it only requests the standard desktop `power-saver` profile via user-session D-Bus (`powerprofilesctl`), records the previous profile in `original-settings.json`, and restores it on lid open, teardown, or crash recovery.
9. **Minimum intervention.** Only `lid-close-ac-action` and `lid-close-battery-action` are set to `'nothing'` while Listening Mode is active (plus optional desktop `power-saver` profile strictly while lid closed, restored immediately afterward).
10. **Never kill other software.** Only tracked MPRIS players (addressed by full D-Bus instance name) are stopped or paused during teardown, after inspecting `CanControl` and `CanPause`. Closed Chord will never terminate browsers or user apps to save battery—close heavy apps/tabs before shutting the lid if you want audio-only battery draw.
11. **One command gateway.** Every external command runs through `src/platform/linux/exec.js` using `execFile`/`spawn` with argument arrays (`shell: false`) and timeouts.
12. **Dry-run by default.** Until live mode is explicitly requested (`--live`), `exec.js` blocks every mutating command and logs what would have executed.

---

## Lock-Screen & Headphone Pause Security Model

Closed Chord lets you end a closed-lid session without unlocking the screen by pausing playback via Bluetooth headphone buttons or Cinnamon's lock-screen media controls (`lidClosedPauseTimeoutSec` / `lidClosedPauseAction`):

- **Read-only external input:** The sole signal read while locked is MPRIS `PlaybackStatus` (`Playing` / `Paused` / `Stopped` / gone) via session D-Bus / `playerctl`. Nothing outside the app can start, arm, or extend Listening Mode beyond resuming playback of a track during an already-armed `Grace` window.
- **Zero new attack surface:** No network listener, HTTP server, Unix socket, or new IPC endpoint is opened.
- **Lock integrity preserved:** Closed Chord never shows a window above the lock screen, never modifies `org.cinnamon.desktop.screensaver` settings, and never calls screensaver unlock/deactivate. To make Listening Mode visible on the lock screen safely, it passes a plain-text status string via Cinnamon's native `--away-message` option (`cinnamon-screensaver-command --lock --away-message ...`) and clears it before sleeping/shutting down.
- **Headless expiry:** When `lidClosedPauseTimeoutSec` (default `1200` s = `20` min) expires while the lid is closed, teardown restores original lid settings and verifies them first, locks/clears the lock message, releases the inhibitor, and runs `systemctl poweroff` by default (or `systemctl suspend` if `lidClosedPauseAction` is set to `suspend`) with no confirmation prompt. Save important work before using closed-lid pause or Finish & Shut Down.

