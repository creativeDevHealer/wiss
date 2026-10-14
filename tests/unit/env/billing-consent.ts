/**
 * Configuration for billing-consent.test.ts, set before env.ts is first
 * imported: a database that refuses every connection, so a write fails.
 */
process.env.DATABASE_URL = "postgres://wiss:wiss@127.0.0.1:1/unreachable";
delete process.env.DATABASE_URL_WORKER;
export {};
