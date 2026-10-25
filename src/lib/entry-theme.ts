/** Entry palettes do not overwrite a user's saved app preference. */
export const LIGHT_ENTRY_PATH = /^\/(?:register|login)(?:\/|$)/;
export const DARK_ENTRY_PATH = /^\/onboarding(?:\/|$)/;
export function isLightEntry(pathname: string): boolean { return LIGHT_ENTRY_PATH.test(pathname); }
export function entryTheme(pathname: string): "light" | "dark" | null {
  return DARK_ENTRY_PATH.test(pathname) ? "dark" : isLightEntry(pathname) ? "light" : null;
}
/** Runs before paint, including when browser storage is unavailable. */
export const THEME_BOOT_SCRIPT = `try{var entry=${DARK_ENTRY_PATH}.test(location.pathname)?'dark':${LIGHT_ENTRY_PATH}.test(location.pathname)?'light':null;var t=entry||localStorage.getItem('wiss.theme');if(t==='system')document.documentElement.removeAttribute('data-theme');else document.documentElement.setAttribute('data-theme',t==='dark'?'dark':'light');}catch(e){document.documentElement.setAttribute('data-theme',${DARK_ENTRY_PATH}.test(location.pathname)?'dark':'light');}`;
