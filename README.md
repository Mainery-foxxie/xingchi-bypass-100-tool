# Xingchi local proxy

An open-source HTTP/SSE proxy for the Xingchi API, including OpenCode V2 clients. Run the JavaScript source in **Windows PowerShell** or **Android Termux** with Node.js. The source runs without a build step, npm dependencies, or 9Router.

The proxy listens only on `127.0.0.1`. It forwards client credentials, retries selected failures, rotates session keys, and folds older conversation turns. A valid Xingchi account/API key is still required for upstream requests. See [Behavior](#behavior) for the recovery limits.

## Requirements and download

- **For source runs and setup scripts:** Node.js 20 or newer; Node.js 24 LTS is recommended. The standalone Windows EXE includes its runtime and does not require a separate Node.js installation.
- An API client that can use `http://127.0.0.1:8787/v1`, such as OpenCode.
- Internet access for upstream requests. Tests and the health check use local connections only.

On GitHub, choose **Code → Download ZIP** and extract it, or clone the repository. Open a terminal inside the folder containing `proxy.mjs` and `package.json`. No `npm install` or build step is needed.

## Windows PowerShell

Install [Node.js LTS](https://nodejs.org/en/download) if needed, then open PowerShell in the folder containing `proxy.mjs`. For the ZIP downloaded from the `main` branch, the extracted folder is `xingchi-bypass-100-tool-main`.

Then verify Node.js, run the tests, and start the source proxy:

```powershell
node --version
node --test proxy.test.mjs
node proxy.mjs
```

Leave the proxy terminal open. In another PowerShell window, check:

```powershell
Invoke-RestMethod http://127.0.0.1:8787/health
```

Use **Ctrl+C** in the proxy terminal to flush its state and stop it. Optional Windows background and autostart commands are below.

## Android Termux

Use a current [Termux installation](https://github.com/termux/termux-app#installation). Install Node.js:

```sh
pkg update
pkg install nodejs-lts
```

Copy or extract the downloaded project into your Termux home directory. If you downloaded the source ZIP from the `main` branch to Android's Downloads folder, use these commands:

```sh
pkg install unzip
termux-setup-storage
unzip "$HOME/storage/downloads/xingchi-bypass-100-tool-main.zip" -d "$HOME"
cd "$HOME/xingchi-bypass-100-tool-main"
```

Allow the Android storage permission requested by `termux-setup-storage`. Adjust the archive and folder names if you downloaded a different branch or tag. Keep the working copy in Termux's private home directory so its state stays out of shared storage.

Run the same source commands:

```sh
node --version
node --test proxy.test.mjs
node proxy.mjs
```

Leave that Termux session open. To check from another Termux session:

```sh
node -e 'fetch("http://127.0.0.1:8787/health").then(r => r.json()).then(console.log)'
```

Use **Ctrl+C** to stop. Android may suspend or kill background apps; an optional `termux-wake-lock` can help keep the CPU awake, but does not prevent every Android battery restriction. Run `termux-wake-unlock` when finished. The `.ps1` helpers are Windows-only; Termux uses `node proxy.mjs` directly.

The source uses standard Node.js APIs. Actual Android/Termux execution has not yet been verified on a device; the GitHub Linux test job checks Linux, not Android.

## Connect an API client or OpenCode

Set your client's API base URL to `http://127.0.0.1:8787/v1`, keep its Xingchi API key configured in that client, and use an available model. Supported API routes are `/v1/responses` and `/v1/chat/completions`.

For an **existing OpenCode V2 Xingchi provider**, run this once from a second terminal in the project folder:

```sh
node setup-opencode.mjs
```

The setup helper requires Node.js. If you use the standalone EXE without Node.js, set the existing provider's `baseURL` to `http://127.0.0.1:8787/v1`, `transport` to `http`, `encoding` to `none`, and `headerTimeout` to `false` manually; keep your existing credentials. The script backs up your global JSON config and changes only those settings for the existing `xingchi` provider. It disables OpenCode's header timer so the proxy can apply its own bounded timeout per attempt. Config changes apply live; use `/reload` if necessary. An already-running model request keeps its previous settings. The helper does not create a missing provider; see [OpenCode configuration](#opencode-configuration) for the example.

The health endpoint reports counters and persistence health without credentials, prompts, or session keys. When using the Windows background helper, `proxy.log` and `proxy.err.log` contain only startup and fixed diagnostic messages.

## Optional Windows background mode and autostart

To start in the background:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\start-proxy.ps1
```

`install-autostart.ps1` registers a per-user scheduled task named `XingchiLocalProxy`. It starts the proxy at logon and re-checks every minute, so a crashed or killed proxy comes back within about a minute. `start-proxy.ps1` is idempotent, so the periodic check does nothing while the proxy is healthy.

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\install-autostart.ps1
```

The task runs only while this user is logged on, at normal (non-admin) privileges. To remove it:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\uninstall-autostart.ps1
```

Without the task, run `start-proxy.ps1` again after each reboot.

To run in the foreground instead, use `node proxy.mjs`; Ctrl+C flushes state and stops it. `stop-proxy.ps1` verifies the saved PID's executable and script path before stopping the background process. Windows forcibly terminates that process, so its most recent debounced update can be lost.

To revert the connection, set `providers.xingchi.settings.baseURL` back to `https://api.xingchiapi.com/v1` in `~/.config/opencode/opencode.json`. The adjacent `.xingchi-proxy-backup-*` file contains the original full config if you need to recover other settings. Avoid replacing the whole config if you have made subsequent changes.

## OpenCode configuration

This uses OpenCode V2's `providers`, `package`, and `settings` fields. See [providers](https://opencode.ai/docs/providers) and [configuration](https://opencode.ai/docs/config). [opencode.example.json](opencode.example.json) shows a fresh configuration; merge its provider settings into your config rather than replacing other settings. Replace the example model ID with one your Xingchi account actually exposes.

The existing provider uses `@opencode/ai/providers/openai/responses`. Chat Completions clients can use `@opencode/ai/providers/openai-compatible` with the same `/v1` base URL. Both API routes are supported. Connect your Xingchi credential in OpenCode, or supply `XINGCHI_API_KEY` to the OpenCode server when using the example. The proxy never reads or stores a provider API key: it forwards the client's Authorization value.

For a different JSON config or provider ID:

```powershell
node setup-opencode.mjs --config C:\path\opencode.json --provider xingchi
```

JSONC is supported by OpenCode, but the setup helper intentionally accepts JSON only. Edit JSONC manually using the same documented settings.

## Behavior

- Each logical session has a persisted epoch and active `prompt_cache_key`. Every upstream attempt reserves a count synchronously; attempt 96 rotates by default, including under concurrent traffic. A matching session-limit error gets up to two immediate retries with fresh keys. Body/header `session_id` aliases are synchronized.
- Logical identity uses the client's cache key, then a session header/body ID, then a hash of the initial system configuration and first conversation item. Credentials and model IDs partition identity. State contains only hashes, generated keys, counters, timestamps, and learned limits. Explicit client session keys are best: two conversations with identical initial input cannot otherwise be distinguished reliably.
- State is written atomically with a 1.5-second debounce, flushed on graceful shutdown, capped at 5,000 sessions, and expired after seven days. A corrupt file is preserved with a `.corrupt-*` suffix. Only one proxy process should use a given state file.
- Folding defaults to 90 model items. Assistant messages, reasoning, and tool calls contribute to the count. Old history is converted to separate developer messages at fixed block boundaries; existing blocks remain byte-stable as history grows. Reasoning/call/output groups stay together, including parallel calls. The final atomic group stays live. User-turn limits are learned and folded independently after an error.
- Folded text, tool arguments, outputs, and reasoning summaries remain in the request. Older images, audio, files, and video become placeholders; opaque encrypted reasoning becomes a placeholder too. Recent media remains intact. Folding changes the roles and representation of older history and does not reduce the token size of preserved text. An unusually large indivisible tool group can still exceed a turn limit.
- Initial SSE frames are checked before committing the upstream status. Matching error frames can be retried. A valid `response.created`, `response.*` event, or Chat delta releases the buffered bytes immediately. After any valid frame or the 256 KiB peek cap, the stream is forwarded and cannot be replayed. Errors after that point must be handled by the client. Comments, CRLF framing, split frames, and UTF-8 are supported.
- Transient `upstream_error` failures get four retries with 400–1,200 ms jitter. Network/socket timeouts get two retries. Turn-limit failures get two retries. Counts are independent and bounded, so mixed errors allow at most eleven attempts. Auth, billing, validation, and ordinary rate-limit responses pass through. Retrying a request before output can still cause duplicate upstream work or charges if the upstream already processed it.
- Per-attempt pre-output timeouts are 35/75/140/240 seconds below 150 KiB/600 KiB/1.5 MiB/above. Once output starts, a separate idle timer applies, allowing long active streams. Disconnecting the client cancels its upstream request and backoff.
- Other paths and response bodies pass through. HTTP hop headers and stale compressed content lengths are removed, as required when proxying through native fetch. Redirects are returned without being followed by the proxy.

This can recover from errors where Xingchi accepts a fresh cache/session key. It cannot remove account quotas, force an unavailable service to recover, or guarantee unlimited usage. Cache-key rotation does not guarantee that the upstream uses that key as its session identity. Requests using `previous_response_id` or remote conversation state still rely on that upstream state; send full history for reliable folding and recovery. This is an HTTP/SSE proxy, without WebSocket transport or Responses-to-Chat translation.

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `8787` | Loopback listening port |
| `XINGCHI_BASE_URL` | `https://api.xingchiapi.com` | Fixed upstream root; a trailing `/v1` also works |
| `XINGCHI_SESSION_PROACTIVE_LIMIT` | `95` | Attempts per epoch before proactive rotation |
| `XINGCHI_MAX_MODEL_TURNS` | `90` | Model turn ceiling before folding |
| `XINGCHI_FOLD_CHUNK_SIZE` | `8` | Minimum original items per stable archive block |
| `XINGCHI_STATE_FILE` | `.state/sessions.json` beside the script | Persistent state path |
| `XINGCHI_MAX_BODY_BYTES` | `33554432` | Maximum buffered client request size |
| `XINGCHI_STREAM_IDLE_TIMEOUT_MS` | `300000` | Maximum gap after output starts |

Set variables before starting the proxy. If changing `PORT`, run setup with the same variable set. The default upstream is HTTPS; plain HTTP is available for local mock tests.

## Verification and contributions

```sh
node --test proxy.test.mjs
```

The 43 tests use a real loopback mock upstream to test both API routes, concurrent/proactive/reactive rotation, persistence and eviction, fixed folding blocks, tool integrity, media placeholders, model/user turn recovery, SSE pre-flush retry and commit boundaries, retry exhaustion, socket failures, adaptive timeout tiers, cancellation, validation, pass-through, and redirect handling. Tests use synthetic credentials only and do not contact the real Xingchi API.

GitHub Actions is configured to run the suite on Windows and Linux with Node.js 20, 22, and 24. A configured workflow is not a claim that those remote jobs have already passed.

Issues and pull requests are welcome. Include your OS, Node.js version, reproduction steps, and redacted error text. Run the suite before submitting a change, and add a focused test for changed proxy behavior. Keep API keys, real configuration, `.state/`, and logs out of contributions.

## Clone and run

The public source repository is [Mainery-foxxie/xingchi-bypass-100-tool](https://github.com/Mainery-foxxie/xingchi-bypass-100-tool). Everyone can clone it and run the proxy locally with their own client credentials:

```sh
git clone https://github.com/Mainery-foxxie/xingchi-bypass-100-tool.git
cd xingchi-bypass-100-tool
node --test proxy.test.mjs
node proxy.mjs
```

GitHub hosts the source and tests; each user runs the proxy on their own device.

## License

[MIT](LICENSE). You may use, modify, and redistribute this source under that license.
