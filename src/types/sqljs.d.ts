/* sql.js ships plain JavaScript without type declarations. Declaring the module
 * keeps `tsc --checkJs` focused on this project instead of the bundled build. */

declare module 'sql.js' {
  const initSqlJs: (config?: Record<string, unknown>) => Promise<any>;
  export = initSqlJs;
}
