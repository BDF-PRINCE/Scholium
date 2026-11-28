/* Renderer error reporting.
 *
 * Before this, most failures only reached the browser console, so a user saw a
 * dead button with no explanation. reportError logs once and surfaces a toast,
 * with a short dedupe window so a retry loop cannot spam the screen.
 */
import { showToast } from './ui.js';

const recent = new Map();
const DEDUPE_MS = 10000;

export function messageOf(error) {
  if (!error) return 'Unknown error';
  if (typeof error === 'string') return error;
  return error.message || String(error);
}

export function reportError(context, error, options = {}) {
  const message = messageOf(error);
  const line = context ? `${context}: ${message}` : message;
  console.error(line);

  if (options.toast === false) return line;

  const now = Date.now();
  const last = recent.get(line);
  if (last !== undefined && now - last < DEDUPE_MS) return line;
  recent.set(line, now);
  try {
    showToast(line);
  } catch (e) {
    /* the toast layer itself may not be mounted yet */
  }
  return line;
}

export function installGlobalErrorHandlers() {
  window.addEventListener('error', (event) => {
    reportError('Unexpected error', event.error || event.message);
  });
  window.addEventListener('unhandledrejection', (event) => {
    reportError('Unhandled promise rejection', event.reason);
  });
}
