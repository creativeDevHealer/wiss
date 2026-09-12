/**
 * Configuration for kms.test.ts, set before env.ts is first imported (it reads
 * some variables at import). Imported first; module evaluation follows import
 * order, which a plain assignment above the imports would not.
 */
process.env.KMS_PROVIDER = "local";
process.env.KMS_KEY_ID = "unit-test-passphrase";
delete process.env.KMS_MASTER_KEYS;
delete process.env.KMS_ACTIVE_KEY_ID;
export {};
