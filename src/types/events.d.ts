/* The transitive `events` npm package shadows Node's built-in module during
 * `tsc` module resolution. Re-export Node's own declarations so the toolkit
 * sees the real EventEmitter type instead of the browser polyfill. */

declare module 'events' {
  export * from 'node:events';
}
