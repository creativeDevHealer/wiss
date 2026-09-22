#!/usr/bin/env node
/** Configure MeetStream from the key in .env.production, without printing secrets. */
import { readFile, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { parseEnv } from "node:util";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = new Set(process.argv.slice(2));
const productionPath = path.join(root, ".env.production");
const productionText = await readFile(productionPath, "utf8");
const production = parseEnv(productionText);
if (!production.MEETSTREAM_API_KEY?.trim()) throw new Error("MEETSTREAM_API_KEY is missing from .env.production");
const appUrl = new URL(production.APP_URL || production.NEXT_PUBLIC_APP_URL);
if (appUrl.protocol !== "https:") throw new Error("Production APP_URL must be public HTTPS for bot callbacks and images");
const values = {
  BOT_PROVIDER: "meetstream",
  MEETSTREAM_API_URL: production.MEETSTREAM_API_URL || "https://api.meetstream.ai/api/v1",
  MEETSTREAM_API_KEY: production.MEETSTREAM_API_KEY,
  MEETSTREAM_CALLBACK_SECRET: production.MEETSTREAM_CALLBACK_SECRET || randomBytes(32).toString("hex"),
  BOT_IMAGE_URL: production.BOT_IMAGE_URL || new URL("/brand/wiss-meeting-cover-video.png", appUrl).href,
};

function update(text, settings) {
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const remaining = new Map(Object.entries(settings));
  const lines = text.split(/\r?\n/).map((line) => {
    const match = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=/);
    if (!match || !Object.hasOwn(settings, match[1])) return line;
    remaining.delete(match[1]);
    return `${match[1]}=${JSON.stringify(settings[match[1]])}`;
  });
  for (const [key, value] of remaining) lines.push(`${key}=${JSON.stringify(value)}`);
  return lines.join(newline).replace(/\s*$/, newline);
}

const files = [[productionPath, productionText]];
if (args.has("--local")) {
  const localPath = path.join(root, ".env.local");
  files.push([localPath, await readFile(localPath, "utf8").catch((err) => {
    if (err.code === "ENOENT") return "";
    throw err;
  })]);
}
for (const [file, source] of files) {
  if (args.has("--apply")) await writeFile(file, update(source, values));
  console.log(`${args.has("--apply") ? "Updated" : "Would update"} ${path.basename(file)}: ${Object.keys(values).join(", ")} (values hidden)`);
}
if (!args.has("--apply")) console.log("Dry run. Use --apply to write configuration; --local also configures local development.");

if (args.has("--check")) {
  try {
    const response = await fetch(`${values.MEETSTREAM_API_URL.replace(/\/+$/, "")}/bots`, {
      headers: { authorization: `Token ${values.MEETSTREAM_API_KEY}` },
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    });
    console.log(`MeetStream read-only API check: HTTP ${response.status}`);
    if (!response.ok) process.exitCode = 1;
  } catch {
    console.error("MeetStream read-only API check: network request failed");
    process.exitCode = 1;
  }
}
