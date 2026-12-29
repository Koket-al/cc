# Closed Chord (`closed-chord`)

A personal Linux Mint Cinnamon desktop utility that lets you close your laptop lid while music keeps playing, locks the screen, turns the display off, and ends cleanly—including sleeping automatically if you pause from your headphones or lock screen.

> **IMPORTANT SAFETY WARNING:** Never keep a laptop awake with its lid closed inside a bag, sleeve, or on soft bedding. Closed-lid airflow and cooling are significantly reduced compared to open-lid operation, even with thermal monitoring active.

---

## Target Environment

- **OS / Desktop:** Linux Mint 22.x (Cinnamon on X11)
- **System dependencies:** `playerctl`, `upower`, `systemd` (`systemd-inhibit`, `systemctl`), `x11-xserver-utils` (`xset`), `cinnamon-screensaver`, `libglib2.0-bin` (`gdbus`), `dbus`, `libnotify-bin`
- **Runtime:** Electron + Node.js (`>= 20`), JavaScript only (zero runtime npm dependencies)

---

## Quick Start

1. **Verify prerequisites (read-only):**
   ```bash
   cd /home/koket/CC
   npm run doctor
   ```

2. **Run unit tests:**
   ```bash
   npm test
   ```

3. **Launch in safe dry-run mode (default):**
   ```bash
   npm run dev
   ```
   Dry-run blocks all mutating commands (`gsettings set`, `systemd-inhibit`, screen lock, `xset dpms`, `systemctl suspend`, `playerctl stop/pause`) and shows a yellow **DRY RUN MODE** banner.

4. **Launch in live mode (once you have reviewed and approved live testing):**
   ```bash
   npm run start:live
   ```

5. **Pin to Cinnamon panel & launch with `cc` from any terminal:**
   ```bash
   npm run install:desktop
   ```
   Installs `~/.local/bin/closed-chord`, `~/.local/bin/cc` (launches Closed Chord with `cc` and forwards compiler flags to `/usr/bin/cc`), `~/.local/share/applications/closed-chord.desktop`, the icon, and pins Closed Chord onto Cinnamon's `grouped-window-list` dock (`npm run uninstall:desktop` removes them).

---

## How Modes & Controls Work

- **Idle:** App is waiting; power settings and inhibitors are untouched. Closing the lid suspends normally via Cinnamon.
- **Arming → Listening (protected):** After 3 seconds of continuous MPRIS playback (when **Auto-activate** is enabled), Closed Chord persists original lid settings to `~/.local/state/closed-chord/original-settings.json`, spawns a crash-recovery watchdog, holds `systemd-inhibit --what=sleep --mode=block`, sets `lid-close-ac-action` and `lid-close-battery-action` to `'nothing'`, and verifies everything via read-back.
- **Lid closed during Listening / Grace:** Music keeps playing, the session locks via `cinnamon-screensaver-command --lock --away-message ...`, the panel turns off via `xset dpms force off` (re-checked with backoff up to 120s once verified off), any open Closed Chord window is destroyed (keeping the tray backend running with ~99 MB less renderer RAM and skipping background UI/tray churn), and **`powerSaverOnLidClose`** (on by default) switches `powerprofilesctl` to **`power-saver`** (recording and restoring your previous profile on lid open, session end, or crash recovery). Reopening the lid wakes the display without unlocking:
  - **What you see on the lock screen:** For security, Closed Chord never draws a window above the password screen. Instead, Cinnamon's own lock screen displays Closed Chord's status message right under the clock (`Closed Chord: Listening Mode active - pause audio to shut down in 20m`), and moving the mouse or pressing a key reveals Cinnamon's built-in top-left media controls (**Previous**, **Play/Pause**, **Next**, and volume).
  - **Thermal tip (closed-lid battery & heat):** By Safety Invariant 10, Closed Chord never kills your browser, games, or unrelated background programs automatically. To minimize battery draw and heat while closed, close heavy tabs, videos, or GPU/CPU apps before shutting the lid—only keep your audio player and Closed Chord running.
- **Grace & Pausing from Headphones / Lock Screen (`lidClosedPauseTimeoutSec` & `lidClosedPauseAction`):**
  - If all tracked players pause or stop, Closed Chord enters **Grace**.
  - When the lid is **open**, the normal **Idle timeout** (`idleTimeoutMinutes`, default `20` min) applies.
  - When the lid is **closed**, **`lidClosedPauseTimeoutSec`** (default `1200` s = `20` min, allowed `15–3600` s, or `0` to disable) starts immediately. The effective timeout is `min(lidClosedPauseTimeoutSec, idleTimeoutMinutes * 60)`.
  - Brief gaps between songs or resuming playback via headphones/lock screen reset the timer and return to `Listening`. Opening the lid cancels the lid-closed timer.
  - If playback stays paused until expiry with the lid closed, Closed Chord runs teardown automatically (no dialog): stops/pauses tracked players, restores lid settings, locks, releases the inhibitor, and executes **`lidClosedPauseAction`** (**`shutdown` / `systemctl poweroff` by default**, or `suspend` / `systemctl suspend` if changed in Settings). *Note:* Shutdown closes open apps, so save important files before pausing a closed-lid session.
- **Finish & Shut Down:** Warm orange button (moon icon) in the window and tray menu (`Finish & Shut Down` when `lidClosedPauseAction` is `'shutdown'`, or `Finish & Sleep` when set to `'suspend'`). Queries `CanControl` / `CanPause` (prefers `Stop`, falls back to `Pause`), restores settings, locks the screen, releases the inhibitor, and runs `systemctl poweroff` (or `systemctl suspend`).
- **Safety cutoffs:** Two consecutive critical battery samples (on battery power only, default `10%`) or critical CPU temperature (`85 °C` lid closed / `90 °C` lid open) end the session immediately and suspend if the lid is closed.

---

## Troubleshooting & Emergency Recovery

If Closed Chord ever exited uncleanly (`SIGKILL` or power loss) and left your lid settings modified:

1. **Built-in recovery command:**
   ```bash
   cd /home/koket/CC
   npm run recover
   # Or via Electron CLI:
   ./node_modules/.bin/electron . --recover
   ```

2. **Manual raw `gsettings` restore commands (always works directly):**
   ```bash
   gsettings set org.cinnamon.settings-daemon.plugins.power lid-close-ac-action 'suspend'
   gsettings set org.cinnamon.settings-daemon.plugins.power lid-close-battery-action 'suspend'
   gsettings get org.cinnamon.settings-daemon.plugins.power lid-close-ac-action
   gsettings get org.cinnamon.settings-daemon.plugins.power lid-close-battery-action
   ```

3. **Logs & recovery state location:**
   - State file: `~/.local/state/closed-chord/original-settings.json`
   - Logs: `~/.local/state/closed-chord/logs/`
   - Settings: `~/.config/closed-chord/settings.json`

See [docs/SAFETY.md](docs/SAFETY.md) for the complete list of safety invariants and lock-screen security rules.

