import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { parseEnv } from "node:util";

const config = parseEnv(await readFile(new URL(".env.example", import.meta.url), "utf8"));
config.RECORDER_API_KEY = randomBytes(32).toString("hex");
config.MEETSTREAM_AUDIO_BRIDGE_SECRET = randomBytes(32).toString("hex");
await writeFile(new URL(".env", import.meta.url), Object.entries(config).map(([key, value]) => `${key}=${value}`).join("\n") + "\n", { flag: "wx", mode: 0o600 });
console.log("Recorder .env initialized with a generated secret (not displayed).");
