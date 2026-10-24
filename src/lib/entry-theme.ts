/** Entry screens use the bright brand palette independently of account preferences. */
export const LIGHT_ENTRY_PATH = /^\/(?:register|login|onboarding)(?:\/|$)/;

export function isLightEntry(pathname: string): boolean {
  return LIGHT_ENTRY_PATH.test(pathname);
}

/** Runs before paint, including when an old browser preference is dark/system. */
export const THEME_BOOT_SCRIPT = `try{var entry=${LIGHT_ENTRY_PATH}.test(location.pathname);var t=entry?'light':localStorage.getItem('wiss.theme');if(t==='system')document.documentElement.removeAttribute('data-theme');else document.documentElement.setAttribute('data-theme',t==='dark'?'dark':'light');}catch(e){document.documentElement.setAttribute('data-theme','light');}`;
