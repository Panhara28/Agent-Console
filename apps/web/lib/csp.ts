/**
 * The Content-Security-Policy sent with every page. Scripts need the request's nonce.
 * Styles allow 'unsafe-inline' because the UI components set style attributes, which
 * can't carry a nonce.
 */
export function contentSecurityPolicy(
  nonce: string,
  isDevelopment: boolean,
  apiOrigin: string,
): string {
  // React uses eval for error stacks in development only.
  const evalInDevelopment = isDevelopment ? " 'unsafe-eval'" : "";
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${evalInDevelopment}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    `connect-src 'self' ${apiOrigin}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}
