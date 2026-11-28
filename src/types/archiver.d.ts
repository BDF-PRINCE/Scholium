/* archiver ships plain JavaScript without type declarations. Declaring the
 * small surface used by the backup exporter keeps `tsc --checkJs` out of the
 * vendored implementation. */

declare module 'archiver' {
  interface Archive {
    on(event: string, listener: (...args: any[]) => void): Archive;
    pipe(destination: NodeJS.WritableStream): Archive;
    file(path: string, options: { name: string }): Archive;
    append(data: string | Buffer, options: { name: string }): Archive;
    finalize(): Promise<void>;
    abort(): void;
  }
  function archiver(format?: string, options?: Record<string, unknown>): Archive;
  export = archiver;
}
