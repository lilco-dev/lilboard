import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";

import {
  Bridge,
  CursorError,
  DeliveryError,
  ProtocolError,
} from "./lilboard-hermes.mjs";

function sse(cursor, events) {
  return Buffer.from(
    `: connected\r\n\r\n: heartbeat\r\n\r\nid: ${cursor}\r\nevent: board\r\ndata: ${JSON.stringify({ events, cursor })}\r\n\r\n`,
  );
}

async function withPeers({ sseBodies, webhookResults, cursorPath, secret }, run) {
  const state = { sseBodies: [...sseBodies], webhookResults: [...webhookResults], sseQueries: [], requests: [] };
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    if (request.method === "GET") {
      state.sseQueries.push(Object.fromEntries(url.searchParams));
      const body = state.sseBodies.shift();
      response.writeHead(200, { "content-type": "text/event-stream" });
      for (const [start, end] of [[0, 7], [7, 19], [19, 41], [41]]) response.write(body.subarray(start, end));
      response.end();
      return;
    }

    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const timestamp = request.headers["x-webhook-timestamp"];
    const signature = createHmac("sha256", secret).update(`${timestamp}.`).update(body).digest("hex");
    state.requests.push({
      body,
      requestId: request.headers["x-request-id"],
      signatureValid: signature === request.headers["x-webhook-signature-v2"],
      cursorExists: await readFile(cursorPath).then(() => true, () => false),
    });
    let result = state.webhookResults.shift();
    if (result === "timeout") {
      await new Promise((resolve) => setTimeout(resolve, 200));
      result = 200;
    }
    if (!response.destroyed) {
      response.writeHead(result, { "content-type": "application/json" });
      response.end("{}");
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    await run(state, `http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function fixture(run) {
  const root = await mkdtemp(join(process.cwd(), ".bridge-test-"));
  try {
    await run(root, join(root, "cursor"), join(root, "secret"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function config(baseUrl, cursorPath, secretFile, overrides = {}) {
  return {
    sseUrl: `${baseUrl}/api/boards/general/events`,
    webhookUrl: `${baseUrl}/webhooks/lilboard`,
    cursorPath,
    secretFile,
    deliveryAttempts: 1,
    deliveryBackoffMs: 0,
    requestTimeoutMs: 1_000,
    sseTimeoutMs: 1_000,
    reconnectBackoffMs: 1,
    reconnectBackoffMaxMs: 30,
    ...overrides,
  };
}

test("chunked SSE failure reconnects and restart resumes with stable IDs", async () => {
  await fixture(async (_root, cursorPath, secretFile) => {
    const secret = Buffer.from("test-route-secret");
    await writeFile(secretFile, Buffer.concat([secret, Buffer.from("\n")]));
    const first = [{ id: 10, kind: "post" }, { id: 12, kind: "post" }];
    const replay = [...first, { id: 15, kind: "post" }];
    const fourth = [{ id: 19, kind: "post" }];
    await withPeers({
      sseBodies: [sse(12, first), sse(15, replay), sse(19, fourth)],
      webhookResults: [200, 503, 200, 200, 200, 200],
      cursorPath,
      secret,
    }, async (state, baseUrl) => {
      const worker = await Bridge.create(config(baseUrl, cursorPath, secretFile), { sleep: async () => {} });
      await assert.rejects(() => worker.consumeConnection({ stopAfterCheckpoint: true }), DeliveryError);
      await assert.rejects(() => readFile(cursorPath), /ENOENT/);
      assert.equal(worker.resumeCursor, 9);
      assert.deepEqual(state.sseQueries[0], {});

      await worker.consumeConnection({ stopAfterCheckpoint: true });
      assert.equal(await readFile(cursorPath, "ascii"), "15");
      assert.deepEqual(state.sseQueries[1], { since: "9" });

      const restarted = await Bridge.create(config(baseUrl, cursorPath, secretFile), { sleep: async () => {} });
      await restarted.consumeConnection({ stopAfterCheckpoint: true });
      assert.equal(await readFile(cursorPath, "ascii"), "19");
      assert.deepEqual(state.sseQueries[2], { since: "15" });

      assert.ok(state.requests.every((item) => item.signatureValid));
      assert.equal(state.requests[0].requestId, state.requests[2].requestId);
      assert.equal(state.requests[1].requestId, state.requests[3].requestId);
      assert.notEqual(state.requests[3].requestId, state.requests[4].requestId);
      assert.equal(state.requests[0].cursorExists, false);
      assert.equal(state.requests[1].cursorExists, false);
      assert.deepEqual(JSON.parse(state.requests[0].body), { data: first[0] });
    });
  });
});

test("bounded webhook retries reuse request ID", async () => {
  await fixture(async (_root, cursorPath, secretFile) => {
    const secret = Buffer.from("secret");
    await writeFile(secretFile, secret);
    await withPeers({
      sseBodies: [sse(1, [{ id: 1, text: "retry" }])],
      webhookResults: [503, 503, 200],
      cursorPath,
      secret,
    }, async (state, baseUrl) => {
      const delays = [];
      const worker = await Bridge.create(config(baseUrl, cursorPath, secretFile, {
        deliveryAttempts: 3,
        deliveryBackoffMs: 25,
      }), { sleep: async (delay) => delays.push(delay) });
      await worker.consumeConnection({ stopAfterCheckpoint: true });
      assert.deepEqual(delays, [25, 50]);
      assert.equal(new Set(state.requests.map((item) => item.requestId)).size, 1);
      assert.equal(await readFile(cursorPath, "ascii"), "1");
    });
  });
});

test("timeout does not checkpoint", async () => {
  await fixture(async (_root, cursorPath, secretFile) => {
    const secret = Buffer.from("secret");
    await writeFile(secretFile, secret);
    await withPeers({
      sseBodies: [sse(1, [{ id: 1, text: "slow" }])],
      webhookResults: ["timeout"],
      cursorPath,
      secret,
    }, async (_state, baseUrl) => {
      const worker = await Bridge.create(config(baseUrl, cursorPath, secretFile, { requestTimeoutMs: 50 }));
      await assert.rejects(() => worker.consumeConnection({ stopAfterCheckpoint: true }), DeliveryError);
      await assert.rejects(() => readFile(cursorPath), /ENOENT/);
      assert.equal(worker.resumeCursor, 0);
    });
  });
});

test("invalid stored cursor stops before connecting", async () => {
  await fixture(async (_root, cursorPath, secretFile) => {
    await writeFile(cursorPath, "not-a-cursor\n");
    await writeFile(secretFile, "secret");
    await assert.rejects(() => Bridge.create(config("http://127.0.0.1:1", cursorPath, secretFile)), CursorError);
  });
});

test("invalid remote cursor keeps durable checkpoint", async () => {
  await fixture(async (_root, cursorPath, secretFile) => {
    await writeFile(cursorPath, "5");
    const secret = Buffer.from("secret");
    await writeFile(secretFile, secret);
    const bad = Buffer.from('id: nope\nevent: board\ndata: {"events":[{"id":6}],"cursor":6}\n\n');
    await withPeers({ sseBodies: [bad], webhookResults: [], cursorPath, secret }, async (state, baseUrl) => {
      const worker = await Bridge.create(config(baseUrl, cursorPath, secretFile));
      await assert.rejects(() => worker.consumeConnection({ stopAfterCheckpoint: true }), ProtocolError);
      assert.equal(await readFile(cursorPath, "ascii"), "5");
      assert.equal(state.requests.length, 0);
    });
  });
});
