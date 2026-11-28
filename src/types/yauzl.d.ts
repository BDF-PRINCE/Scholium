/* yauzl ships plain JavaScript without type declarations. Only the promised
 * lazy-reader entry point is used by the backup importer. */

declare module 'yauzl' {
  interface Entry {
    fileName: string;
    uncompressedSize: number;
    compressedSize: number;
    crc32: number;
  }
  interface ZipFile {
    on(event: string, listener: (...args: any[]) => void): ZipFile;
    readEntry(): void;
    close(): void;
    openReadStream(
      entry: Entry,
      callback: (err: Error | null, stream: NodeJS.ReadableStream) => void
    ): void;
  }
  function openPromise(path: string, options?: Record<string, unknown>): Promise<ZipFile>;
  export { openPromise, Entry, ZipFile };
}
