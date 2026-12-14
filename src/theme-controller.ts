import { $ } from './lib/q';
import { getSetting, setSetting } from './state/settings';

export interface ThemeConfig {
  lightMetaColor: string;
  darkMetaColor: string;
  metaThemeColor: HTMLElement | null;
}

function enableDarkMode(darkMetaColor: string, metaThemeColor: HTMLElement | null): void {
  $(document.body).addClass('dark');
  $('.navbar').removeClass('navbar-default');
  metaThemeColor!.setAttribute('content', darkMetaColor);
  setSetting('mode', 'dark');
  announceTheme('dark');
}

function enableLightMode(lightMetaColor: string, metaThemeColor: HTMLElement | null): void {
  $(document.body).removeClass('dark');
  $('.navbar').addClass('navbar-default');
  metaThemeColor!.setAttribute('content', lightMetaColor);
  setSetting('mode', 'light');
  announceTheme('light');
}

/** Rich notes re-map their ink when this fires (editor/theme-colors.ts). */
function announceTheme(mode: 'light' | 'dark'): void {
  document.dispatchEvent(new CustomEvent('padify:theme', { detail: { mode } }));
}

function enableDeviceTheme(themeConfig: ThemeConfig): void {
  if (window.matchMedia('(prefers-color-scheme: dark)').matches) {
    enableDarkMode(themeConfig.darkMetaColor, themeConfig.metaThemeColor);
  } else {
    enableLightMode(themeConfig.lightMetaColor, themeConfig.metaThemeColor);
  }

  setSetting('mode', 'device');
}

let themeRadiosBound = false;

/**
 * Wires the Settings theme radios. The preferences dialog is lazy, so this
 * is called once from initThemeController and again when the dialog mounts;
 * an empty query never sets the guard, and a second call is a no-op.
 */
export function bindThemePreferences(themeConfig: ThemeConfig): void {
  if (themeRadiosBound) return;
  const themeRadios = document.querySelectorAll<HTMLInputElement>('input[name="themes"]');
  if (themeRadios.length === 0) return;
  themeRadiosBound = true;

  const mode = getSetting('mode');
  const checked = mode === 'dark' ? 'dark' : mode === 'light' ? 'light' : 'device';
  themeRadios.forEach((radio) => {
    radio.checked = radio.value === checked;
    radio.addEventListener('change', (event) => {
      switch ((event.target as HTMLInputElement).value) {
        case 'dark':
          enableDarkMode(themeConfig.darkMetaColor, themeConfig.metaThemeColor);
          break;
        case 'light':
          enableLightMode(themeConfig.lightMetaColor, themeConfig.metaThemeColor);
          break;
        case 'device':
          enableDeviceTheme(themeConfig);
          break;
      }
    });
  });
}

/**
 * Theme controller — owns every way the app changes skin: applies the
 * stored light/dark/device preference on boot, wires the preference
 * radios, follows the OS scheme while in "device" mode, and exposes the
 * reset used by "Reset to defaults". The enable* primitives below are the
 * only writers of the 'mode' setting; nothing outside this module flips
 * body classes or the meta theme color.
 */
export function initThemeController(themeConfig: ThemeConfig): {
  resetToDevice: () => void;
} {
  if (!getSetting('isUserPreferredTheme')) {
    // Through the settings choke point (src/state/settings.ts): the write
    // notifies like every other setting write, instead of bypassing.
    setSetting('isUserPreferredTheme', 'false');
  }

  // Fresh read (getSetting), never the boot-time snapshot — this module
  // runs at boot but also reacts later, and 'mode' is written by its own
  // radios below.
  const mode = getSetting('mode');

  if (mode === 'dark') {
    enableDarkMode(themeConfig.darkMetaColor, themeConfig.metaThemeColor);
  } else if (mode === 'light') {
    enableLightMode(themeConfig.lightMetaColor, themeConfig.metaThemeColor);
  } else {
    enableDeviceTheme(themeConfig);
  }

  bindThemePreferences(themeConfig);

  // This changes the application's theme when
  // user toggles device's theme preference
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    // Fresh read — the snapshot at boot would still say whatever the user
    // picked at boot, not what the radios have written since.
    if (getSetting('mode') === 'device') {
      enableDeviceTheme(themeConfig);
    }
  });

  return {
    /** Back to following the device scheme (preferences reset). */
    resetToDevice(): void {
      $('input[name="themes"][value="device"]').prop('checked', true);
      enableDeviceTheme(themeConfig);
    },
  };
}
