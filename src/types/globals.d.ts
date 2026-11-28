/* Ambient declarations for scripts loaded as classic <script> tags in the
 * renderer and for the small bridge the preload script exposes on `window`.
 * The vendored builds do not ship their own type declarations. */

export {};

declare global {
  /** The preload bridge. Kept loose on purpose: the authoritative shape lives
   * in src/preload.js and is exercised by tests/smoke/electron-smoke.js. */
  interface Navigator {
    /** Battery Status API; Chromium exposes it but lib.dom does not type it. */
    getBattery?: () => Promise<any>;
  }

  interface Window {
    electron: Record<string, any>;
    ScholiumSafeHtml: {
      available: boolean;
      escapeHTML: (value: unknown) => string;
      sanitizeBookHtml: (html: string, opts?: Record<string, unknown>) => string;
      sanitizeAppHtml: (html: string, opts?: Record<string, unknown>) => string;
    };
    ScholiumBackgrounds?: {
      onEpubRendered: (rendition: any) => void;
    };
    pdfjsLib: any;
    pdfjsReady?: Promise<any>;
    DOMPurify?: any;
    ePub?: any;
    mammoth?: any;
  }

  // Vendored libraries attach themselves to the global object.
  const DOMPurify: any;
  const ePub: any;
  const pdfjsLib: any;
  const mammoth: any;
}
