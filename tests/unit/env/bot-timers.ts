/**
 * Configuration for bot-timers.test.ts, set before env.ts is first imported
 * (it reads these at import). An out-of-range silence timer must be clamped;
 * the others take their defaults.
 */
process.env.MEETSTREAM_VOICE_INACTIVITY_SECONDS = "99999";
delete process.env.BOT_EMPTY_LEAVE_SECONDS;
delete process.env.BOT_WAITING_ROOM_SECONDS;
delete process.env.BOT_JOIN_LEAD_SECONDS;
delete process.env.RECORDING_MAX_BYTES;
export {};
