#!/usr/bin/env node

import { createHash, createHmac } from "node:crypto";
import { closeSync, fsyncSync, openSync } from "node:fs";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";

export class ConfigError extends Error {}
export class CursorError extends Error {}
export class ProtocolError extends Error {}
export class DeliveryError extends Error {}

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

function number(name, value, { integer = false, minimum = 0 } = {}) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || (integer && !Number.isInteger(parsed)) || parsed < minimum) {
    throw new ConfigError(`${name} must be ${integer ? "an integer" : "a number"} >= ${minimum}`);
  }
  return parsed;
}

export function configFromEnv(env = process.env) {
  const required = (name) => {
    if (!env[name]) throw new ConfigError(`${name} is required`);
    return env[name];
  };
  return validateConfig({
    sseUrl: required("LILBOARD_SSE_URL"),
    webhookUrl: required("HERMES_WEBHOOK_URL"),
    cursorPath: required("CURSOR_PATH"),
    secretFile: required("HERMES_WEBHOOK_SECRET_FILE"),
    deliveryAttempts: number("DELIVERY_ATTEMPTS", env.DELIVERY_ATTEMPTS ?? 5, { integer: true, minimum: 1 }),
    deliveryBackoffMs: number("DELIVERY_BACKOFF_SECONDS", env.DELIVERY_BACKOFF_SECONDS ?? 1) * 1000,
    requestTimeoutMs: number("HTTP_TIMEOUT_SECONDS", env.HTTP_TIMEOUT_SECONDS ?? 15, { minimum: 0.001 }) * 1000,
    sseTimeoutMs: number("SSE_TIMEOUT_SECONDS", env.SSE_TIMEOUT_SECONDS ?? 90, { minimum: 0.001 }) * 1000,
    reconnectBackoffMs: number("RECONNECT_BACKOFF_SECONDS", env.RECONNECT_BACKOFF_SECONDS ?? 1) * 1000,
    reconnectBackoffMaxMs: number("RECONNECT_BACKOFF_MAX_SECONDS", env.RECONNECT_BACKOFF_MAX_SECONDS ?? 30) * 1000,
  });
}

function validateConfig(config) {
  for (const [name, value] of [["sseUrl", config.sseUrl], ["webhookUrl", config.webhookUrl]]) {
    let url;
    try {
      url = new URL(value);
    } catch {
      throw new ConfigError(`${name} must be an HTTP(S) URL`);
    }
    if (!["http:", "https:"].includes(url.protocol)) throw new ConfigError(`${name} must be an HTTP(S) URL`);
  }
  if (new URL(config.sseUrl).searchParams.has("since")) {
    throw new ConfigError("sseUrl must not set since; the bridge owns the cursor");
  }
  return config;
}

async function loadSecret(path) {
  let secret;
  try {
    secret = await readFile(path);
  } catch (error) {
    throw new ConfigError(`cannot read webhook secret file ${path}: ${error.message}`);
  }
  while (secret.length && [10, 13].includes(secret.at(-1))) secret = secret.subarray(0, -1);
  if (!secret.length || secret.length > 4096) throw new ConfigError("webhook secret must contain 1-4096 bytes");
  return secret;
}

async function readCursor(path) {
  let value;
  try {
    value = await readFile(path, "ascii");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw new CursorError(`cannot read cursor file ${path}: ${error.message}`);
  }
  if (!/^\d+$/.test(value)) throw new CursorError(`cursor file ${path} is invalid; refusing to start without since`);
  const cursor = Number(value);
  if (!Number.isSafeInteger(cursor)) throw new CursorError(`cursor file ${path} exceeds the safe integer range`);
  return cursor;
}

async function writeCursor(path, cursor) {
  const parent = dirname(path);
  const temporary = `${path}.tmp`;
  await mkdir(parent, { recursive: true });
  try {
    const file = await open(temporary, "w");
    try {
      await file.writeFile(String(cursor), "ascii");
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
    const directory = openSync(parent, "r");
    try {
      fsyncSync(directory);
    } finally {
      closeSync(directory);
    }
  } catch (error) {
    await rm(temporary, { force: true });
    throw new CursorError(`cannot checkpoint cursor ${cursor} to ${path}: ${error.message}`);
  }
}

export async function* parseSse(chunks, maxEventBytes = 1_048_576) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let buffer = "";
  let event = "message";
  let id = null;
  let data = [];
  let size = 0;

  const line = function* (value) {
    if (value === "") {
      if (data.length) yield { event, id, data: data.join("\n") };
      event = "message";
      id = null;
      data = [];
      size = 0;
      return;
    }
    if (value.startsWith(":")) return;
    const colon = value.indexOf(":");
    const field = colon === -1 ? value : value.slice(0, colon);
    let fieldValue = colon === -1 ? "" : value.slice(colon + 1);
    if (fieldValue.startsWith(" ")) fieldValue = fieldValue.slice(1);
    if (field === "event") event = fieldValue;
    else if (field === "id") {
      if (fieldValue.includes("\0")) throw new ProtocolError("SSE id contains NUL");
      id = fieldValue;
    } else if (field === "data") {
      size += Buffer.byteLength(fieldValue);
      if (size > maxEventBytes) throw new ProtocolError("SSE event exceeds size limit");
      data.push(fieldValue);
    }
  };

  try {
    for await (const chunk of chunks) {
      buffer += decoder.decode(chunk, { stream: true });
      let newline;
      while ((newline = buffer.indexOf("\n")) !== -1) {
        let value = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (value.endsWith("\r")) value = value.slice(0, -1);
        yield* line(value);
      }
    }
    buffer += decoder.decode();
  } catch (error) {
    if (error instanceof TypeError && /encoded data/i.test(error.message)) {
      throw new ProtocolError("SSE stream is not valid UTF-8");
    }
    throw error;
  }
}

async function* responseChunks(body, timeoutMs, controller) {
  const reader = body.getReader();
  try {
    while (true) {
      let timer;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error(`SSE idle timeout after ${timeoutMs}ms`));
        }, timeoutMs);
      });
      const result = await Promise.race([reader.read(), timeout]).finally(() => clearTimeout(timer));
      if (result.done) return;
      yield result.value;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function boardMessage(message) {
  if (message.id === null || !/^\d+$/.test(message.id)) throw new ProtocolError("board SSE id must be a nonnegative integer");
  const cursor = Number(message.id);
  if (!Number.isSafeInteger(cursor)) throw new ProtocolError("board SSE id exceeds the safe integer range");
  let payload;
  try {
    payload = JSON.parse(message.data);
  } catch {
    throw new ProtocolError("board SSE data is not valid JSON");
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new ProtocolError("board SSE data must be an object");
  if (payload.cursor !== cursor) throw new ProtocolError("board SSE id and payload cursor do not match");
  if (!Array.isArray(payload.events) || !payload.events.length) throw new ProtocolError("board SSE events must be a nonempty list");
  let previous = 0;
  for (const event of payload.events) {
    if (!event || typeof event !== "object" || Array.isArray(event) || !Number.isSafeInteger(event.id) || event.id < 1) {
      throw new ProtocolError("every board event must have a positive integer id");
    }
    if (event.id <= previous) throw new ProtocolError("board event ids must increase");
    previous = event.id;
  }
  if (previous !== cursor) throw new ProtocolError("last board event id must equal the SSE cursor");
  return { cursor, events: payload.events };
}

export class Bridge {
  static async create(config, dependencies = {}) {
    validateConfig(config);
    return new Bridge(config, await loadSecret(config.secretFile), await readCursor(config.cursorPath), dependencies);
  }

  constructor(config, secret, resumeCursor, { fetch: fetchImpl = globalThis.fetch, sleep: sleepImpl = sleep } = {}) {
    this.config = config;
    this.secret = secret;
    this.resumeCursor = resumeCursor;
    this.fetch = fetchImpl;
    this.sleep = sleepImpl;
  }

  streamUrl() {
    const url = new URL(this.config.sseUrl);
    if (this.resumeCursor !== null) url.searchParams.set("since", String(this.resumeCursor));
    return url;
  }

  async consumeConnection({ stopAfterCheckpoint = false } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.requestTimeoutMs);
    let response;
    try {
      response = await this.fetch(this.streamUrl(), {
        headers: { accept: "text/event-stream", "user-agent": "lilboard-hermes-bridge/1" },
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    if (!response.ok) throw new Error(`SSE endpoint returned HTTP ${response.status}`);
    if (response.headers.get("content-type")?.split(";", 1)[0].trim() !== "text/event-stream") {
      throw new ProtocolError("SSE endpoint did not return text/event-stream");
    }
    if (!response.body) throw new ProtocolError("SSE endpoint returned no body");

    for await (const message of parseSse(responseChunks(response.body, this.config.sseTimeoutMs, controller))) {
      if (message.event !== "board") continue;
      const { cursor, events } = boardMessage(message);
      if (this.resumeCursor === null) this.resumeCursor = events[0].id - 1;
      if (events[0].id <= this.resumeCursor) throw new ProtocolError("SSE batch did not advance beyond the resume cursor");
      for (const event of events) await this.deliver(event);
      await writeCursor(this.config.cursorPath, cursor);
      this.resumeCursor = cursor;
      if (stopAfterCheckpoint) return;
    }
  }

  async deliver(event) {
    const body = Buffer.from(JSON.stringify({ data: event }));
    const requestId = `lilboard-${createHash("sha256").update(`${event.id}:`).update(body).digest("hex")}`;
    let lastError;
    for (let attempt = 0; attempt < this.config.deliveryAttempts; attempt += 1) {
      const timestamp = String(Math.floor(Date.now() / 1000));
      const signature = createHmac("sha256", this.secret).update(`${timestamp}.`).update(body).digest("hex");
      try {
        const response = await this.fetch(this.config.webhookUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-request-id": requestId,
            "x-webhook-timestamp": timestamp,
            "x-webhook-signature-v2": signature,
          },
          body,
          signal: AbortSignal.timeout(this.config.requestTimeoutMs),
        });
        await response.body?.cancel();
        if (response.ok) return;
        lastError = new Error(`webhook returned HTTP ${response.status}`);
      } catch (error) {
        lastError = error;
      }
      if (attempt + 1 < this.config.deliveryAttempts) {
        await this.sleep(Math.min(this.config.deliveryBackoffMs * (2 ** attempt), 30_000));
      }
    }
    throw new DeliveryError(`webhook did not acknowledge event cursor ${event.id} after ${this.config.deliveryAttempts} attempts: ${lastError}`);
  }

  async runForever() {
    let delay = this.config.reconnectBackoffMs;
    while (true) {
      try {
        await this.consumeConnection();
      } catch (error) {
        if (error instanceof ProtocolError || error instanceof CursorError || error instanceof ConfigError) throw error;
        console.error(`bridge connection failed; reconnecting from cursor ${this.resumeCursor}: ${error.message}`);
      }
      await this.sleep(delay);
      delay = Math.min(Math.max(delay * 2, this.config.reconnectBackoffMs), this.config.reconnectBackoffMaxMs);
    }
  }
}

async function main() {
  try {
    const bridge = await Bridge.create(configFromEnv());
    await bridge.runForever();
  } catch (error) {
    console.error(`fatal: ${error.message}`);
    process.exitCode = 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
