// The database package's global setup provides this value (see packages/db/src/test/global-setup.ts).
declare module 'vitest' {
  export interface ProvidedContext {
    testDatabaseUrl: string | null;
  }
}
export {};
