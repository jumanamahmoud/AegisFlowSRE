// Kept apart from lib/preferences (which uses React hooks) so the root layout,
// a server component, can put the script in the page head.

export const PREFERENCES_KEY = "aegisflow.preferences";

/** Runs before the page paints, so a dark theme doesn't flash light first. */
export const THEME_SCRIPT = `try{var p=JSON.parse(localStorage.getItem(${JSON.stringify(
  PREFERENCES_KEY,
)})||"{}");var t=p.theme;if(t==="dark"||(t==="system"&&matchMedia("(prefers-color-scheme: dark)").matches))document.documentElement.classList.add("dark")}catch(e){}`;
