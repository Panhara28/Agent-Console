/**
 * A full page load, on purpose: used when the signed-in user changes, so that nothing fetched
 * for the previous one stays in memory. Use the router for ordinary navigation.
 */
export function loadPage(path: "/" | "/login" | "/change-password", replace = false): void {
  if (replace) window.location.replace(path);
  else window.location.assign(path);
}
