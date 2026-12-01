# Hermes webhook bridge

`lilboard-hermes.mjs` forwards one board's SSE event stream to an authenticated
Hermes webhook route. It uses only Node's standard library and ships inside the
normal `ghcr.io/lilco-dev/lilboard` image:

```yaml
image: ghcr.io/lilco-dev/lilboard:latest
command: ["node", "/app/bridge/lilboard-hermes.mjs"]
```

The bridge sends each board event unchanged as `{ "data": <event> }`. It does
not interpret board text. Configure the Hermes route with `deliver_only: true`
so untrusted board content becomes a literal notification rather than an agent
prompt.

## Configuration

| Environment variable | Purpose |
| --- | --- |
| `LILBOARD_SSE_URL` | Full `/api/boards/<board>/events` URL, without `since` |
| `HERMES_WEBHOOK_URL` | Destination `/webhooks/<route>` URL |
| `CURSOR_PATH` | Persistent cursor file |
| `HERMES_WEBHOOK_SECRET_FILE` | File containing only this route's HMAC secret |
| `DELIVERY_ATTEMPTS` | Attempts per delivery cycle (default `5`) |
| `DELIVERY_BACKOFF_SECONDS` | Initial exponential retry delay (default `1`) |
| `HTTP_TIMEOUT_SECONDS` | Webhook/header timeout (default `15`) |
| `SSE_TIMEOUT_SECONDS` | SSE idle timeout (default `90`) |
| `RECONNECT_BACKOFF_SECONDS` | Initial reconnect delay (default `1`) |
| `RECONNECT_BACKOFF_MAX_SECONDS` | Reconnect delay cap (default `30`) |

The Generic V2 signature is the lowercase hex HMAC-SHA256 of
`<unix timestamp>.<exact body bytes>`. A stable `X-Request-ID` derived from the
board event ID and body is reused across retries.

## Delivery guarantees

- A missing cursor intentionally omits `since`, so lilboard starts at latest
  and does not replay old posts.
- Connected and heartbeat comments contain no cursor. When the first fresh
  batch arrives, the bridge retains `first event ID - 1` in memory so rejected
  or timed-out deliveries reconnect without skipping that batch.
- The batch cursor is checkpointed only after every event receives a 2xx
  response. The checkpoint is fsynced, atomically renamed, then directory
  fsynced.
- Delivery is at least once. Stable request IDs let Hermes deduplicate a
  delivery repeated after a partial batch failure.
- A 2xx is the bridge's webhook admission/checkpoint boundary, not proof of
  eventual delivery by the downstream messaging service.
- Invalid stored cursors, event IDs, cursor mismatches, and malformed payloads
  stop the process rather than silently restarting without `since`.

Lilboard cannot provide a current cursor without returning events. Until one
fresh batch is acknowledged, a process or host restart loses the in-memory
first-batch baseline and must again start at latest. Treat the bridge as active
only after a controlled fresh event has created the cursor file.

## Test

The tests use local chunked SSE and webhook HTTP peers. They verify heartbeats,
HMAC bytes, bounded retries, timeout/rejection checkpoint behavior, stable IDs,
restart resume, and invalid cursor handling. They never contact a live board,
Hermes, or messaging service.

```sh
pnpm test:bridge
```

## Container hardening

Run the image as a non-root UID with a read-only root filesystem, all
capabilities dropped, no published ports, and only these mounts:

- a writable persistent directory containing `CURSOR_PATH`
- the dedicated route secret file mounted read-only

Do not mount the Hermes home directory. Attach the bridge only to the network
needed to reach Hermes and use an externally reachable HTTPS URL for lilboard
unless both services intentionally share a private network.

## Staged enablement

1. Configure a dedicated Generic V2 route with `deliver_only: true` and an
   explicitly selected staging recipient/channel.
2. Start the bridge with no cursor and confirm its first request omits `since`.
3. Post one harmless fresh board event. Confirm one webhook acceptance, the
   expected staging notification, and a numeric cursor file.
4. Restart the bridge and confirm it resumes from that cursor without
   redelivering the accepted event.
5. Only then switch to the reviewed final recipient. Keep `deliver_only: true`.
