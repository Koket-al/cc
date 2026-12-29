# Closed Chord (`closed-chord`) — Technical Plan & Phase 0 Findings

## 1. Phase 0 Environment Verification (Observed on Machine)

All checks below were run read-only on the target machine on 2026-12-10:

| Item | Observed Value | Notes / Discrepancies vs Prompt |
|---|---|---|
| Laptop | Acer Aspire A315-57G | Matches DMI (`Acer` / `Aspire A315-57G`) |
| OS | Linux Mint 22.3 (Zena), Ubuntu Noble base | Kernel `6.14.0-37-generic` x86_64 |
| Desktop / Session | `X-Cinnamon` (Cinnamon 6.6.4) on `x11` (`DISPLAY=:0`) | Matches |
| Node.js / npm | System `/usr/bin/node`: `v20.20.2` (`npm 10.8.2`); nvm `~/.nvm/versions/node/v24.22.2`: `v24.22.2` (`npm 11.19.1`) | **Discrepancy**: non-interactive shells and desktop/systemd launches resolve `/usr/bin/node` (`v20.20.2`), while interactive bash loads `nvm` (`v24.22.2`). All code & tests will target compatibility with Node >= 20 (`node:test`) and use Electron's bundled Node when packaged. |
| systemd | `255 (255.4-1ubuntu8.12)` | Matches |
| Project directory | `/home/koket/CC` | Empty directory, not a git repo |
| AppArmor userns | `/proc/sys/kernel/apparmor_restrict_unprivileged_userns = 0` | Restriction disabled on this kernel; Electron sandbox will still be kept enabled and verified in Phase 3. |

### 1.1 Installed Tools & Packages

| Tool / Package | Version / Path | Status |
|---|---|---|
| `playerctl` | `v2.4.1` (`/usr/bin/playerctl`, `2.4.1-2build2`) | Installed |
| `upower` | `1.90.3` (`/usr/bin/upower`, `1.90.3-1`) | Installed |
| `xset` (`x11-xserver-utils`) | `/usr/bin/xset` (`7.7+10build2`) | Installed; `DPMS is Enabled`, `Monitor is On`, Standby/Suspend/Off `0` |
| `cinnamon-screensaver-command` | `cinnamon-screensaver 6.6.1` (`6.6.1+zena`) | Installed; currently `The screensaver is inactive` |
| `systemd-inhibit` | systemd 255 | Installed |
| `gdbus` / `busctl` | System GLib / systemd | Installed |
| `notify-send` (`libnotify-bin`) | `0.8.3-1build2` | Installed |
| `fakeroot` / `dpkg-deb` | `1.33-1` / installed | Installed (available for `.deb` packaging) |
| Media players present | Brave (`brave.instance15153`), Rhythmbox, Celluloid, Chrome, Firefox, Spotify | Live Brave session detected |

### 1.2 GSettings Power Schema (`org.cinnamon.settings-daemon.plugins.power`)

Observed keys and ranges relevant to lid/power behavior:
- `lid-close-ac-action`: `'suspend'` — enum `['blank', 'suspend', 'shutdown', 'hibernate', 'interactive', 'nothing']`
- `lid-close-battery-action`: `'suspend'` — enum `['blank', 'suspend', 'shutdown', 'hibernate', 'interactive', 'nothing']`
- `lid-close-suspend-with-external-monitor`: `false` — type `b`
- `inhibit-lid-switch`: `true` — type `b`
- `lock-on-suspend`: `true` — type `b`
- `sleep-display-ac`: `1800`, `sleep-display-battery`: `1800`
- `sleep-inactive-ac-timeout`: `0` (`'suspend'`), `sleep-inactive-battery-timeout`: `0` (`'suspend'`)
- `critical-battery-action`: `'hibernate'`, `percentage-action`: `3`, `percentage-critical`: `4`, `percentage-low`: `10`

Per Invariant 9, we will record all keys starting with `lid-close` (`lid-close-ac-action`, `lid-close-battery-action`, `lid-close-suspend-with-external-monitor`), and mutate **only** `lid-close-ac-action` and `lid-close-battery-action` to `'nothing'` while Listening Mode is active.

### 1.3 Inhibitors & Lid-Handling Analysis

`systemd-inhibit --list` observed 8 active inhibitors:
- `koket` / `csd-power` (PID 14498): `WHAT=handle-lid-switch`, `MODE=block` (`WHY=Multiple displays attached / Cinnamon power handling`)
- `koket` / `csd-power` (PID 14498): `WHAT=sleep`, `MODE=delay`
- `koket` / `csd-media-keys` (PID 14510): `WHAT=handle-power-key:...`, `MODE=block`
- `koket` / `cinnamon-session` (PID 14348): `WHAT=shutdown:sleep`, `MODE=block`
- `antigravity-ide` (PID 26019): `WHAT=sleep`, `MODE=delay`
- `UPower`, `NetworkManager`, `ModemManager` (root): `WHAT=sleep`, `MODE=delay`

`/etc/systemd/logind.conf` has all settings commented (default `HandleLidSwitch=suspend`).

**How lid events flow on this machine:**
1. Normally, `csd-power` holds a `block` inhibitor on `handle-lid-switch`, so `systemd-logind` does **not** directly suspend when the lid closes; `csd-power` owns lid policy.
2. When the lid closes (`UPower` `LidIsClosed` transitions to `true`), `csd-power` reads `org.cinnamon.settings-daemon.plugins.power` `lid-close-ac-action` / `lid-close-battery-action`. Because both are `'suspend'`, `csd-power` invokes logind `Suspend`.
3. A `sleep` `block` inhibitor (`systemd-inhibit --what=sleep --mode=block`) causes logind to refuse suspend calls from `csd-power` or other callers (until released), while setting `lid-close-ac-action` & `lid-close-battery-action` to `'nothing'` stops `csd-power` from initiating suspend in the first place.
4. **Important hypothesis to verify at Gate A/C:** Check with `systemd-inhibit --list` whether changing `lid-close-*-action` to `'nothing'` causes `csd-power` to release its `handle-lid-switch` inhibitor! If `csd-power` stops inhibiting `handle-lid-switch` when set to `'nothing'`, `systemd-logind` would act directly on lid close unless our inhibitor covers `handle-lid-switch` or `csd-power` keeps holding it. We will inspect `systemd-inhibit --list` at Gate A (lid open) and test Layer 1 alone, Layer 2 alone, and both at Gate C.

### 1.4 Sensors & Power Supply

- **CPU Temperature**: `/sys/class/hwmon/hwmon4/name` = `coretemp` (`coretemp.0`), `temp1_label` = `Package id 0` (`59000` m°C observed, `temp1_max`/`temp1_crit` = `100000`). Core 0–3 also present (`temp2..5`). Fallback thermal zones exist: `thermal_zone0` (`acpitz`) and `thermal_zone1` (`x86_pkg_temp`).
- **Power / Battery**: UPower `1.90.3` reports `LidIsPresent: true`, `LidIsClosed: false`, `OnBattery: false`, and `/org/freedesktop/UPower/devices/DisplayDevice` reports `Percentage: 100.0`, `State: 4` (fully charged), `IsPresent: true`. Sysfs `/sys/class/power_supply/ACAD` and `BAT1` also present.

### 1.5 Cinnamon Tray Architecture

- `org.cinnamon enabled-applets` includes `systray@cinnamon.org` (`panel1:right:0`) and does **not** include `xapp-status@cinnamon.org`.
- `org.cinnamon enable-indicators` is `false`.
- `org.x.StatusNotifierWatcher` is only `(activatable)`, not running.
- `/usr/share/cinnamon/js/ui/statusIconDispatcher.js` uses `Cinnamon.TrayManager` (XEmbed / `GtkStatusIcon`) and explicitly kills `indicator-application-service` so apps fall back to standard status icons.
- `libayatana-appindicator3-1` is installed and falls back to `GtkStatusIcon` when no indicator watcher is active. Phase 3 will verify Electron's `Tray` icon and menu directly on Cinnamon 6.6.4.

---

## 2. Technical Architecture & Dependency Justification

### 2.1 Zero Runtime Dependencies (`gdbus` + `playerctl` vs `dbus-next`)
- **Choice**: Use native system tools (`gdbus monitor`, `gdbus call`, `playerctl -a -F`, `systemd-inhibit`, `gsettings`, `xset`, `cinnamon-screensaver-command`, `systemctl`) via a single safe `execFile` gateway (`src/platform/linux/exec.js`) + `gdbus` signal parser (`src/platform/linux/gdbus.js`), rather than `dbus-next`.
- **Justification**:
  1. Zero third-party runtime npm dependencies and zero native `node-gyp` modules.
  2. `gdbus`, `playerctl 2.4.1`, `upower 1.90.3`, `systemd 255`, `xset`, and `cinnamon-screensaver-command` are all installed and verified on the system, and will be declared as `.deb` `Depends`.
  3. Works identically across Node 20 (`/usr/bin/node`), Node 24 (`nvm`), and Electron's bundled Node without ABI mismatches.
  4. Event-driven push architecture: `playerctl -a -F` streams MPRIS changes without polling; `gdbus monitor` streams `UPower` (`LidIsClosed`, `OnBattery`, `DisplayDevice`) and `logind` (`PrepareForSleep`, `LidClosed`) signals without polling.

### 2.2 Dev / Build Dependencies Only
- `electron` (`^45.7.0`, `devDependency` for running the desktop shell in Phase 3+ and local packaging; zero runtime npm deps). Note: Electron IDE terminals export `ELECTRON_RUN_AS_NODE=1`, so `npm run dev` and `npm run start:live` explicitly clear it with `env -u ELECTRON_RUN_AS_NODE`.
- `electron-builder` (`devDependency` in Phase 5 for `.deb` packaging, using system `fakeroot` and `dpkg-deb` which are already installed).

### 2.3 Platform Abstraction & Security Design
- All Linux-specific code isolated under `src/platform/linux/` behind `src/platform/index.js`.
- `src/core/session.js` is a pure state machine `(state, event, config) -> { state, effects }` with zero I/O.
- `src/services/power.js` executes effects strictly through `src/platform/linux/exec.js`, which enforces `execFile` argument arrays (never shells), timeouts, debug logging, and **dry-run blocking of every mutating command**.
- Original settings persisted atomically (`write tmp + fsync + rename`) to `~/.local/state/closed-chord/original-settings.json` before any change, and verified before deletion.
- Detached Node watchdog (`src/platform/linux/watchdog.js`) monitors parent PID & heartbeat and restores original settings + releases lock state if the main app crashes (`SIGKILL`) or disappears.
- **Closed-lid power & thermal efficiency (`powerSaverOnLidClose`)**: Uses user-session D-Bus `powerprofilesctl` (`power-profiles-daemon` / `intel_pstate`) when switching lid-closed into `power-saver` (persisting `originalPowerProfile` in `original-settings.json` for lid-open/teardown/watchdog/crash recovery without touching kernel sysfs/governors or `/etc`), destroys any open Chromium `BrowserWindow` upon lid close to drop renderer RAM, skips tray/snapshot churn while closed, and backs off `xset q` DPMS checks (`30s` -> `120s`) once `Monitor is Off` is confirmed twice. Invariant 10 forbids killing unrelated user processes, so heavy background tabs/apps remain under user control.
- Electron renderer uses `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, strict CSP, validated `event.senderFrame`, explicit `contextBridge` API, and `textContent`-only sanitized rendering for untrusted MPRIS metadata.

---

## 3. Phased Plan & Approval Gates

- **Phase 0 (Complete)**: Read-only system audit and `PLAN.md`.
- **Phase 1 (Read-only)**: Implement `src/platform/linux/` readers & `src/services/` prototypes (`media`, `lid`, `battery`, `temperature`) + `scripts/doctor.js`. Verify against live Brave & second MPRIS player, audio outputs, UPower/logind, and `coretemp`.
- **Phase 2 (Dry-run)**: Implement `core/session.js`, `core/settings.js`, `core/logger.js`, `services/power.js`, `platform/linux/{exec,gsettings,inhibitor,screensaver,dpms,suspend,recovery,watchdog}.js`, `scripts/recover.js`, and full `node:test` unit suite using fake command runner & fixtures.
- **Phase 3 (Dry-run)**: Implement Electron shell (`main`, `window`, `tray`, `ipc`, `shortcuts`, `preload`, `renderer`), assets/icons, single-instance lock, `closed-chord --recover` CLI flag. Verify tray support on Cinnamon and measure idle CPU/memory.
- **Phase 4 (Live Gates A–F)**: Stop before each gate, display exact commands & effects, wait for explicit `"approved"`:
  - Gate A: Arm/disarm live with lid open (`gsettings` change/read-back/restore + inhibitor inspection).
  - Gate B: Live lock & DPMS off/on with lid open.
  - Gate C: Lid-close test with 120s automatic failsafe timer (Layer 1 alone, Layer 2 alone, both).
  - Gate D: Live Finish & Sleep, wake, verify Idle reset.
  - Gate E: Crash recovery (`kill -9` watchdog + next-launch recovery).
  - Gate F: Simulated critical battery, critical temp, and idle timeout with lid closed.
- **Phase 5**: `.deb` packaging (`electron-builder`), `.desktop`, `README.md`, `docs/SAFETY.md`, final verification checklist in `docs/PROGRESS.md`.

