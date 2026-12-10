'use strict';

/**
 * Manage optional global shortcut for Finish & Sleep (off by default).
 */
function createShortcutManager({ globalShortcut, onTrigger, logger }) {
  let activeAccelerator = '';

  function unregister() {
    if (activeAccelerator) {
      try {
        globalShortcut.unregister(activeAccelerator);
      } catch {
        // Ignore
      }
      activeAccelerator = '';
    }
  }

  function sync(accelerator) {
    const trimmed = String(accelerator || '').trim();
    if (trimmed === activeAccelerator) {
      return { ok: true, accelerator: activeAccelerator };
    }
    unregister();
    if (!trimmed) {
      return { ok: true, accelerator: '' };
    }
    try {
      const ok = globalShortcut.register(trimmed, () => {
        onTrigger();
      });
      if (!ok) {
        logger?.warn('Could not register global shortcut', { accelerator: trimmed });
        return { ok: false, error: `Shortcut "${trimmed}" is already in use or invalid` };
      }
      activeAccelerator = trimmed;
      logger?.info('Registered global Finish & Sleep shortcut', { accelerator: trimmed });
      return { ok: true, accelerator: trimmed };
    } catch (err) {
      logger?.warn('Invalid global shortcut', { accelerator: trimmed, error: err.message });
      return { ok: false, error: err.message };
    }
  }

  return {
    sync,
    unregister
  };
}

module.exports = {
  createShortcutManager
};

