// Single source of truth for the WhatsApp Web version.
// Defaults and the fetchLatest* fallbacks must never diverge:
// a stale fallback revision is rejected by the server with 405 on pairing.
export const version = [2, 3000, 1051815529];
export const WA_WEB_VERSION = version;
