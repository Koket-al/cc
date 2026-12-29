'use strict';

(function initRenderer() {
  const api = window.closedChord;
  if (!api) return;

  const navStatusBtn = document.getElementById('nav-status-btn');
  const navSettingsBtn = document.getElementById('nav-settings-btn');
  const viewStatus = document.getElementById('view-status');
  const viewSettings = document.getElementById('view-settings');

  const dryRunBanner = document.getElementById('dry-run-banner');
  const errorBanner = document.getElementById('error-banner');
  const degradedBanner = document.getElementById('degraded-banner');
  const noticeToast = document.getElementById('notice-toast');

  const lidBadge = document.getElementById('lid-badge');
  const stateDot = document.getElementById('state-dot');
  const stateLabel = document.getElementById('state-label');
  const graceCountdown = document.getElementById('grace-countdown');
  const activeControls = document.getElementById('active-controls');
  const stopListeningBtn = document.getElementById('stop-listening-btn');

  const playerBadge = document.getElementById('player-badge');
  const mediaTitle = document.getElementById('media-title');
  const mediaArtist = document.getElementById('media-artist');

  const batteryValue = document.getElementById('battery-value');
  const batterySub = document.getElementById('battery-sub');
  const tempValue = document.getElementById('temp-value');
  const tempSub = document.getElementById('temp-sub');

  const finishSleepBtn = document.getElementById('finish-sleep-btn');
  const finishBtnLabel = document.getElementById('finish-btn-label');
  const confirmSleepBox = document.getElementById('confirm-sleep-box');
  const confirmSleepText = document.getElementById('confirm-sleep-text');
  const confirmSleepYes = document.getElementById('confirm-sleep-yes');
  const confirmSleepCancel = document.getElementById('confirm-sleep-cancel');

  const settingsForm = document.getElementById('settings-form');
  const savedMsg = document.getElementById('settings-saved-msg');

  let latestSnapshot = null;
  let graceTicker = null;
  let noticeTimer = null;

  function showTab(tab) {
    const isStatus = tab === 'status';
    viewStatus.classList.toggle('hidden', !isStatus);
    viewSettings.classList.toggle('hidden', isStatus);
    navStatusBtn.classList.toggle('active', isStatus);
    navSettingsBtn.classList.toggle('active', !isStatus);
    navStatusBtn.setAttribute('aria-pressed', String(isStatus));
    navSettingsBtn.setAttribute('aria-pressed', String(!isStatus));
    if (!isStatus && latestSnapshot?.settings) {
      populateSettingsForm(latestSnapshot.settings, latestSnapshot.dryRun);
    }
  }

  function formatDuration(ms) {
    const totalSec = Math.max(0, Math.ceil(ms / 1000));
    const min = Math.floor(totalSec / 60);
    const sec = totalSec % 60;
    return `${min}:${String(sec).padStart(2, '0')}`;
  }

  function updateGraceTicker() {
    if (!latestSnapshot || latestSnapshot.status !== 'Grace') {
      graceCountdown.classList.add('hidden');
      graceCountdown.textContent = '';
      if (graceTicker) {
        clearInterval(graceTicker);
        graceTicker = null;
      }
      return;
    }

    if (
      latestSnapshot.lidClosedPauseStartedAt !== null &&
      latestSnapshot.lidClosedPauseEffectiveMs > 0
    ) {
      const remainingSec = Math.max(
        0,
        Math.ceil(
          (latestSnapshot.lidClosedPauseEffectiveMs -
            (Date.now() - latestSnapshot.lidClosedPauseStartedAt)) /
            1000
        )
      );
      const verb = latestSnapshot.lidClosedPauseAction === 'suspend' ? 'sleeping' : 'shutting down';
      const formatted = remainingSec >= 60 ? formatDuration(remainingSec * 1000) : `${remainingSec} s`;
      graceCountdown.textContent = `No playback, ${verb} in ${formatted}`;
      graceCountdown.classList.remove('hidden');
    } else if (latestSnapshot.graceStartedAt !== null) {
      const remaining = Math.max(
        0,
        latestSnapshot.idleTimeoutMs - (Date.now() - latestSnapshot.graceStartedAt)
      );
      graceCountdown.textContent = `Idle timeout in ${formatDuration(remaining)} (paused/buffering)`;
      graceCountdown.classList.remove('hidden');
    } else {
      graceCountdown.classList.add('hidden');
      graceCountdown.textContent = '';
    }

    if (!graceTicker) {
      graceTicker = setInterval(updateGraceTicker, 1000);
    }
  }

  function renderSnapshot(snap) {
    if (!snap) return;
    latestSnapshot = snap;

    dryRunBanner.classList.toggle('hidden', !snap.dryRun);

    if (snap.armFailureReason) {
      errorBanner.textContent = `Not protected: closing the lid will suspend (${snap.armFailureReason})`;
      errorBanner.classList.remove('hidden');
    } else {
      errorBanner.classList.add('hidden');
      errorBanner.textContent = '';
    }

    if (Array.isArray(snap.degraded) && snap.degraded.length > 0) {
      degradedBanner.textContent = snap.degraded.map((d) => d.reason).join(' • ');
      degradedBanner.classList.remove('hidden');
    } else {
      degradedBanner.classList.add('hidden');
      degradedBanner.textContent = '';
    }

    // Lid indicator
    lidBadge.textContent = snap.lid?.lidIsClosed ? 'Lid closed' : 'Lid open';
    lidBadge.className = `pill ${snap.lid?.lidIsClosed ? 'pill-warn' : 'pill-muted'}`;

    // State indicator
    stateLabel.textContent = snap.statusLabel || snap.status;
    stateDot.className = 'state-dot';
    if (snap.armFailureReason) {
      stateDot.classList.add('state-error');
    } else if (snap.status === 'Listening' && (snap.protected || snap.armSimulated)) {
      stateDot.classList.add('state-protected');
    } else if (snap.status === 'Grace') {
      stateDot.classList.add('state-grace');
    } else if (snap.status === 'Arming') {
      stateDot.classList.add('state-arming');
    } else {
      stateDot.classList.add('state-idle');
    }

    const canStop =
      snap.status === 'Arming' || snap.status === 'Listening' || snap.status === 'Grace';
    activeControls.classList.toggle('hidden', !canStop);

    const isShutdown = snap.lidClosedPauseAction !== 'suspend';
    finishBtnLabel.textContent = isShutdown ? 'Finish & Shut Down' : 'Finish & Sleep';
    confirmSleepText.textContent = isShutdown
      ? 'Stop tracked music, restore lid settings, lock screen, and shut down?'
      : 'Stop tracked music, restore lid settings, lock screen, and sleep?';
    confirmSleepYes.textContent = isShutdown ? 'Confirm shut down' : 'Confirm sleep';

    updateGraceTicker();

    // Media info (strictly textContent for untrusted web metadata)
    const primary = snap.media?.primaryPlayer;
    if (primary) {
      playerBadge.textContent = `${primary.name} (${primary.status})`;
      playerBadge.className = `pill ${primary.status === 'Playing' ? 'pill-ok' : 'pill-muted'}`;
      mediaTitle.textContent = primary.title || '(No track title)';
      mediaArtist.textContent = primary.artist || primary.album || primary.id;
    } else {
      playerBadge.textContent = 'None';
      playerBadge.className = 'pill pill-muted';
      mediaTitle.textContent = 'No active audio player';
      mediaArtist.textContent = 'Play music in Brave, Spotify, Rhythmbox, or VLC';
    }

    // Battery telemetry
    const bat = snap.battery;
    if (bat && bat.available && typeof bat.percentage === 'number') {
      batteryValue.textContent = `${bat.percentage}%`;
      const powerSource = bat.onBattery ? 'On battery' : 'On AC power';
      batterySub.textContent = `${powerSource} • ${bat.state}`;
    } else {
      batteryValue.textContent = 'Unavailable';
      batterySub.textContent = 'Battery status unavailable';
    }

    // CPU Temperature telemetry
    const temp = snap.temperature;
    if (temp && temp.available && typeof temp.celsius === 'number') {
      tempValue.textContent = `${temp.celsius.toFixed(1)} °C`;
      tempSub.textContent = temp.source || 'CPU thermal sensor';
    } else {
      tempValue.textContent = 'sensor unavailable';
      tempSub.textContent = 'No hwmon/thermal sensor detected';
    }
  }

  function populateSettingsForm(settings, dryRun) {
    document.getElementById('set-auto-activate').checked = Boolean(settings.autoActivate);
    document.getElementById('set-idle-timeout').value = settings.idleTimeoutMinutes;
    document.getElementById('set-lid-pause-timeout').value = settings.lidClosedPauseTimeoutSec;
    document.getElementById('set-lid-pause-action').value = settings.lidClosedPauseAction || 'shutdown';
    document.getElementById('set-lock-lid').checked = Boolean(settings.lockOnLidClose);
    document.getElementById('set-display-off').checked = Boolean(settings.displayOffOnLidClose);
    document.getElementById('set-power-saver').checked = Boolean(settings.powerSaverOnLidClose);
    document.getElementById('set-bat-warn').value = settings.batteryWarningPct;
    document.getElementById('set-bat-crit').value = settings.batteryCriticalPct;
    document.getElementById('set-temp-open-warn').value = settings.tempOpenWarningC;
    document.getElementById('set-temp-open-crit').value = settings.tempOpenCriticalC;
    document.getElementById('set-temp-closed-warn').value = settings.tempClosedWarningC;
    document.getElementById('set-temp-closed-crit').value = settings.tempClosedCriticalC;
    document.getElementById('set-shortcut').value = settings.globalShortcut || '';
    document.getElementById('set-ignored').value = (settings.ignoredPlayers || []).join(', ');
    document.getElementById('set-start-login').checked = Boolean(settings.startAtLogin);

    const dryPill = document.getElementById('set-dryrun-pill');
    dryPill.textContent = dryRun ? 'DRY RUN' : 'LIVE';
    dryPill.className = `pill ${dryRun ? 'pill-warn' : 'pill-ok'}`;
  }

  navStatusBtn.addEventListener('click', () => showTab('status'));
  navSettingsBtn.addEventListener('click', () => showTab('settings'));

  stopListeningBtn.addEventListener('click', () => {
    api.stopListening().then(renderSnapshot).catch(() => {});
  });

  finishSleepBtn.addEventListener('click', () => {
    confirmSleepBox.classList.remove('hidden');
    confirmSleepCancel.focus();
  });

  confirmSleepCancel.addEventListener('click', () => {
    confirmSleepBox.classList.add('hidden');
    finishSleepBtn.focus();
  });

  confirmSleepYes.addEventListener('click', () => {
    confirmSleepBox.classList.add('hidden');
    api.finishAndSleep().then(renderSnapshot).catch(() => {});
  });

  settingsForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const ignoredRaw = document.getElementById('set-ignored').value || '';
    const ignoredPlayers = ignoredRaw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    const patch = {
      autoActivate: document.getElementById('set-auto-activate').checked,
      idleTimeoutMinutes: Number(document.getElementById('set-idle-timeout').value),
      lidClosedPauseTimeoutSec: Number(document.getElementById('set-lid-pause-timeout').value),
      lidClosedPauseAction: document.getElementById('set-lid-pause-action').value,
      lockOnLidClose: document.getElementById('set-lock-lid').checked,
      displayOffOnLidClose: document.getElementById('set-display-off').checked,
      powerSaverOnLidClose: document.getElementById('set-power-saver').checked,
      batteryWarningPct: Number(document.getElementById('set-bat-warn').value),
      batteryCriticalPct: Number(document.getElementById('set-bat-crit').value),
      tempOpenWarningC: Number(document.getElementById('set-temp-open-warn').value),
      tempOpenCriticalC: Number(document.getElementById('set-temp-open-crit').value),
      tempClosedWarningC: Number(document.getElementById('set-temp-closed-warn').value),
      tempClosedCriticalC: Number(document.getElementById('set-temp-closed-crit').value),
      globalShortcut: document.getElementById('set-shortcut').value.trim(),
      ignoredPlayers,
      startAtLogin: document.getElementById('set-start-login').checked
    };

    const nextSnap = await api.updateSettings(patch);
    renderSnapshot(nextSnap);
    if (nextSnap?.settings) {
      populateSettingsForm(nextSnap.settings, nextSnap.dryRun);
    }
    savedMsg.textContent = 'Settings saved';
    setTimeout(() => {
      savedMsg.textContent = '';
    }, 2500);
  });

  api.onStateChange((snap) => renderSnapshot(snap));
  api.onNotice((notice) => {
    if (!notice) return;
    noticeToast.textContent = `${notice.title}: ${notice.body}`;
    noticeToast.classList.remove('hidden');
    if (noticeTimer) clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => {
      noticeToast.classList.add('hidden');
    }, 6000);
  });

  api.getSnapshot().then(renderSnapshot).catch(() => {});
})();

