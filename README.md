# cocos-web-inspector-mcp

Read-only MCP server for inspecting Cocos Creator 2.x and 3.x games running in a local Chromium browser.

## Scope

The current MVP supports:

- Chromium connected through a loopback Chrome DevTools Protocol (CDP) endpoint
- Cocos Creator 2.x and 3.x web builds served from loopback (every tool except `cocos_analyze_batches` works on 2.4.15; it reads the 3.x batcher and returns `UNSUPPORTED_ENGINE_VERSION` on 2.x)
- stdio MCP transport
- Scene, node, component, and public-property inspection
- Temporary DOM-only node highlighting

By default it does not edit Cocos game state, launch browsers (`--allow-launch` opts in), expose browser console/network/storage data, inspect remote web pages, or support Firefox/WebKit. Runtime mutations require the explicit `--allow-runtime-mutation` startup flag and affect the attached web build only. Console, network, and storage tools require the separate `--allow-browser-data` flag. Bounded rendered text and semantic element inspection of attached HTTP(S) tabs requires `--allow-web-pages`.

## Requirements

- Node.js 22+
- A Chromium browser started with remote debugging bound to loopback
- A Cocos Creator 2.x or 3.x web build served from loopback

The quickest start launches a locally installed Chrome with a disposable profile, loopback-only remote debugging, and the game URL, then prints the matching `claude mcp add` command:

```powershell
npx --yes cocos-web-inspector-mcp launch http://localhost:7456/
npx --yes cocos-web-inspector-mcp launch http://localhost:7456/ --port 9223 --device iphone-14 --landscape --cpu-slowdown 4 --network fast-3g
```

`launch` options: `--port` (default `9222`), `--profile <dir>` (default a per-port directory under the system temp folder), `--chrome-path` (or `CHROME_PATH`), `--always-on-top` (macOS only, needs yabai with its scripting addition; pins Chrome windows above others), and the `cocos_emulate_device` settings `--device`, `--landscape`, `--cpu-slowdown`, and `--network`. Chrome drops emulation when its controlling CDP session closes, so with emulation flags the command stays attached; press Ctrl+C to close Chrome. The MCP server itself launches a browser only with `--allow-launch` (see below).

Check a setup step by step, with a fix for each failure:

```powershell
npx --yes cocos-web-inspector-mcp doctor --cdp-endpoint http://127.0.0.1:9222
```

`doctor` checks the endpoint policy, what answers on the port, eligible localhost pages, Cocos 2.x/3.x detection, and the active scene. It exits with status 1 when a check fails. `doctor --auto-connect` replaces the endpoint and port checks with a real connection to your running Chrome (see [Attach to your running Chrome](#attach-to-your-running-chrome)).

Or start Chrome manually on Windows with a disposable profile:

```powershell
chrome.exe --remote-debugging-address=127.0.0.1 --remote-debugging-port=9222 --user-data-dir="$env:TEMP\cocos-mcp-profile"
```

Keep this browser profile separate from normal browsing. CDP provides code-execution-level access to attached pages.

### Native builds (Android)

A Cocos native build with **Debug** checked runs a V8 inspector inside the app; release builds do not. Attach to it over adb instead of Chromium:

```sh
npx --yes cocos-web-inspector-mcp doctor --native   # finds the port in logcat, runs adb forward, checks the scene
npx --yes cocos-web-inspector-mcp --native-endpoint http://127.0.0.1:<port>
```

`doctor --native` reads the port from the engine's `Debugger listening` logcat line, forwards it to the same loopback port, and prints the `claude mcp add` command. By hand: `adb logcat -d -s Cocos | grep "Debugger listening" -A1`, then `adb forward tcp:<port> tcp:<port>`.

The template asks for port 6086, but on Android the engine moves it above 37000 when it cannot list network interfaces (43086 on a Creator 3.8.8 build), so read the port from logcat. `--native-endpoint` must be loopback, and it replaces `--cdp-endpoint` for that server process.

The V8 inspector has no page, so native mode registers only the tools that read or change the Cocos graph, plus adb-backed input and logs:

- `cocos_capture_node` crops a device screenshot (`adb exec-out screencap`, gzipped on the device) to the node's viewport bounds and returns a PNG, downsampled by whole steps (`scale`) when it would exceed the response limit. The PNG comes back as an MCP image content block, as on web. It takes 1.5 to 2.5 s over Wi-Fi adb on a 3200x1440 screen and, like taps, assumes a full-screen game.
- `cocos_click_node` and `cocos_drag_node` tap and swipe with `adb shell input`, at the node's viewport center, which equals screen pixels for a full-screen game. `steps` does not apply to a native drag. Set `ANDROID_SERIAL` when several devices are attached.
- `cocos_type_text` taps the EditBox, waits for the engine's Android input activity (`CocosEditBoxActivity`), clears it, and types with `adb shell input text`, so `text-changed` fires per character. Text must be printable ASCII without `%s`. The device keyboard still processes the keys, so autocorrect or a Vietnamese Telex layout can rewrite them (`test` becomes `tét`); the result reports `matches: false` with the text the game received. `submit` presses Enter, which closes a single-line box with `editing-did-ended`; `editing-return` fires only from the activity's confirm button. Clearing uses `input keycombination`, Android 12+.
- With `--allow-browser-data`, `cocos_network_requests` and `cocos_network_request` report XHR, `fetch` (which the native polyfill runs over XHR), and WebSocket traffic. The first network call (including a `wait_network` or `wait_frame` step) installs hooks in the game that keep the last 200 requests and sockets and the last 50 frames per socket, at most 2,000,000 frame characters in total, so traffic and sockets from before that call are not seen, and requests that failed before it cannot be recovered; the note says when capture started. A socket pushed out of the 200 entries by newer requests is no longer seen. Frames over 100,000 characters become a placeholder. Bodies are masked like web bodies, frames like web frames, headers like web headers. `cocos_storage` reads `localStorage` (native builds back it with SQLite); `session` and `cookies` report `available: false`, since native builds have neither.
- `cocos_console_messages` (with `--allow-browser-data`) reads the app process's `Cocos`-tagged logcat lines, so it includes logs from before the server attached, bounded by the device log buffer. `console.log` and `console.debug` both report as `log`; an uncaught error spans several `error` lines.
- `cocos_explain_visibility`, `cocos_explain_layout`, `cocos_animation_report`, `cocos_frame_profile`, and `cocos_event_trace` work on native. `cocos_frame_profile` returned no draw call or triangle ranges on the 3.8.8 Android build tested, so only frame times are reported there.
- Not registered: `cocos_emulate_device`, `cocos_highlight_node`, `cocos_get_selection` (DOM overlays draw nothing), `cocos_analyze_batches` (the native 2D batcher runs in C++), and `cocos_step_frame` (stepping from the inspector renders outside the native frame loop and crashed the app).

The inspector accepts one session at a time, so the server connects per call; Chrome DevTools can attach between calls, and a call made while DevTools is attached fails with `CDP_UNAVAILABLE`. An adb server restart or a USB drop takes the forward with it; when the endpoint stops answering, the server reads the port from logcat and forwards it again once before failing, so a call usually recovers on its own. If calls keep failing with `CDP_UNAVAILABLE`, run `doctor --native`. When a phone keeps dropping off USB (common through hubs), switch adb to Wi-Fi with `adb tcpip 5555` and `adb connect <phone-ip>:5555`, then forward and set `ANDROID_SERIAL=<phone-ip>:5555`; the endpoint stays `127.0.0.1`.

Only a build with the inspector compiled in can attach. If a game's Debug build fails, setting `USE_V8_DEBUGGER_FORCE` and `CC_DEBUG_FORCE` to `ON` in `native/engine/common/CMakeLists.txt` keeps the inspector in a release build; never ship such a build.

## Install and run

Run the published npm package with the default CDP endpoint, `http://127.0.0.1:9222`:

```powershell
npx --yes cocos-web-inspector-mcp
```

Run with an explicit endpoint:

```powershell
npx --yes cocos-web-inspector-mcp --cdp-endpoint http://127.0.0.1:9222
```

Enable the bounded runtime debugger explicitly:

```powershell
npx --yes cocos-web-inspector-mcp --allow-runtime-mutation
```

This flag registers runtime mutation tools for that server process only. Changes affect the current web build, may trigger Cocos callbacks, and disappear after reload; they do not edit Cocos project files.

Endpoint precedence is:

1. `--cdp-endpoint`
2. `COCOS_CDP_ENDPOINT`
3. `http://127.0.0.1:9222`

`--native-endpoint` attaches to a native debug build instead (see Native builds). `--auto-connect` replaces the endpoint (see below); it wins over `COCOS_CDP_ENDPOINT`.

`--cdp-endpoint`, `--auto-connect`, `--native-endpoint`, `--log-file`, `--baseline-dir`, and the `--allow-*` flags are the server options; `launch` and `doctor` are separate commands. `--cdp-endpoint` identifies the browser CDP endpoint, not a game page URL.

The server uses stdio for MCP. Standard output is reserved for protocol traffic; startup diagnostics are written to standard error.

### Attach to your running Chrome

`--auto-connect` attaches to the Chrome you already use, without restarting it with `--remote-debugging-port`. Open `chrome://inspect/#remote-debugging`, enable remote debugging, then:

```powershell
npx --yes cocos-web-inspector-mcp doctor --auto-connect
npx --yes cocos-web-inspector-mcp --auto-connect
```

The server reads the port and browser ID from the `DevToolsActivePort` file on every new connection, so it follows a Chrome restart. Only Chrome stable's default user data directory is read: `~/Library/Application Support/Google/Chrome` (macOS), `%LOCALAPPDATA%\Google\Chrome\User Data` (Windows), or `google-chrome` under `CHROME_CONFIG_HOME`, `XDG_CONFIG_HOME`, or `~/.config` (Linux). Other channels, Chromium, and custom directories are not supported. Chrome may show an Allow prompt; the server waits 30 seconds for it. `--auto-connect` cannot be combined with `--cdp-endpoint`, `--native-endpoint`, or `--allow-launch`.

**This connects to your real browser, with every open tab and logged-in session.** The server attaches to all tabs, not only the game. The server never answers JavaScript dialogs (`alert`, `confirm`, `prompt`, `beforeunload`): they stay open for you. A tool call that reads a tab with an open dialog, page listing included, waits until you answer it and may time out. A dialog that is already open when the server attaches can make the connection time out: answer it and retry. What the tools can reach is filtered as follows:

- `cocos_*` tools, including console, network, storage, and method calls, list and select only pages whose current URL is loopback HTTP(S). Loopback means any local app on any port, not only your game. A loopback page's requests to remote servers are visible to the network tools. A recording (`--allow-recording`) keeps capturing its tab if that tab then navigates to a remote site.
- `--allow-web-pages` removes that filter for `browser_list_pages` and `browser_page_snapshot`: they read the titles, URLs, and rendered text of **any** HTTP(S) tab, including logged-in sites.
- `--allow-browser-data` attaches request and WebSocket listeners to every tab, remote ones included. A request is kept only when the tab or the request URL is loopback, a socket only when the tab is loopback, and the tools read them only from loopback pages.

Use it only with agents you trust with that access; otherwise use `launch` with a disposable profile.

## MCP configuration

Use the published npm package directly:

```json
{
  "mcpServers": {
    "cocos-web-inspector": {
      "command": "npx",
      "args": [
        "--yes",
        "cocos-web-inspector-mcp",
        "--cdp-endpoint",
        "http://127.0.0.1:9222"
      ]
    }
  }
}
```

The endpoint may instead be provided through the MCP process environment:

```json
{
  "mcpServers": {
    "cocos-web-inspector": {
      "command": "npx",
      "args": ["--yes", "cocos-web-inspector-mcp"],
      "env": {
        "COCOS_CDP_ENDPOINT": "http://127.0.0.1:9222"
      }
    }
  }
}
```

Add `--log-file <path>` to append one JSON line per tool call (tool, masked arguments, duration, outcome, response size; never results) for debugging.

Add `--allow-runtime-mutation` for debugger tools, `--allow-browser-data` for console, network, and storage tools, `--allow-web-pages` for bounded inspection of attached HTTP(S) tabs, `--allow-method-call` for `cocos_call_method`, `--allow-recording` for agent-controlled MP4 recording, and `--allow-launch` for `cocos_open_page` and `cocos_close_page`; each flag registers only its own tools. Web recording requires `ffmpeg` on `PATH`; native recording requires `adb`. Files default to the system temp directory under `cocos-web-inspector-recordings`; set `COCOS_RECORDING_DIR` to choose another server-controlled directory.

Add `--baseline-dir <path>` to compare the screen with saved images: it registers `cocos_compare_screenshot`, `cocos_save_baseline`, and the `assert_screenshot` step. The directory must already exist, else the server does not start. See [Screenshot baselines](#screenshot-baselines).

## Tools

All tool input objects are strict. Unknown fields are rejected. Inspection tools are annotated as read-only, idempotent, non-destructive, and closed-world. Recording tools are non-read-only, non-destructive, non-idempotent, and closed-world because they create or finalize a local file. The highlight tool is annotated as a non-destructive, non-idempotent, closed-world temporary mutation because repeated calls reset its removal timer. Runtime debugger tools are non-read-only and closed-world; `cocos_click_node`, `cocos_drag_node`, `cocos_type_text`, `cocos_press_key`, and `cocos_run_steps` are additionally destructive and open-world because game input handlers can reach real servers or make irreversible changes, and they, `cocos_step_frame`, `cocos_analyze_batches`, and `cocos_event_trace` are non-idempotent. `cocos_frame_profile` is read-only but non-idempotent because each call samples new frames. `cocos_list_interactables` is read-only and dispatches nothing. `cocos_compare_screenshot` is read-only; `cocos_save_baseline` is annotated destructive, non-idempotent, and closed-world because it writes a local file. The browser-data tools are annotated read-only, non-destructive, non-idempotent, and closed-world; everything they return, including WebSocket frames, is untrusted game or server output.

| Tool | Purpose | Inputs |
| --- | --- | --- |
| `browser_list_pages` | List bounded sanitized URL and title summaries for attached HTTP(S) tabs, including remote HTTPS pages. Registered only with `--allow-web-pages`. | None |
| `browser_page_snapshot` | Return bounded rendered `innerText` plus semantic element metadata for headings, links, controls, roles, and ARIA labels. Hidden, script, and style text is omitted; it never returns HTML, form values, cookies, or arbitrary evaluation results. Registered only with `--allow-web-pages`. | `pageUrl?`; `selector?`; `maxChars?` `1..100000`, default `50000`; `maxElements?` `1..500`, default `200` |
| `cocos_list_pages` | List bounded summaries of eligible localhost pages, including sanitized URL, title, Cocos detection, version, and scene name. | None |
| `cocos_runtime_info` | Return bounded engine, scene, canvas, view, director, and node-count information. | `pageUrl?` |
| `cocos_runtime_diagnostics` | Return passive bounded hierarchy counts, depth, duplicate names, and render metrics (FPS, frame time, draw calls, triangles, instances). | `pageUrl?` |
| `cocos_set_node_active` | Set one node's active state. Registered only with `--allow-runtime-mutation`; returns before/after state. | `pageUrl?`; `uuid`; `active` boolean |
| `cocos_set_transform` | Update supplied position, rotation, and/or scale fields for one node. A setter failure returns an error with `partial: true` and the observed before/after state; game side effects cannot be rolled back. | `pageUrl?`; `uuid`; `position?`, `rotation?`, `scale?` finite vectors |
| `cocos_set_property` | Update one bounded public component data property. | `pageUrl?`; node `uuid`; `componentUuid`; `key`; primitive/vector/size/color `value` matching current shape |
| `cocos_click_node` | Dispatch a real click at the visible center of one UI node so Button/touch handlers run (a tap under mobile emulation). Registered only with `--allow-runtime-mutation`. | `pageUrl?`; `uuid` |
| `cocos_drag_node` | Drag from the visible center of one UI node with real pointer input (touch under mobile emulation), to scroll a ScrollView, flip a PageView, or move a Slider. | `pageUrl?`; `uuid`; `dx`, `dy` CSS pixels `-4000..4000`, not both zero; `steps?` `1..60`, default `10`; `durationMs?` `0..5000`, default `300` |
| `cocos_press_key` | Press and release one key (Enter, Escape, Tab, Backspace, Delete, Space, arrows, Home, End, PageUp, PageDown, a letter, or a digit) for game keyboard handlers. Native builds send Android key events with `adb shell input keyevent`; the native engine reports the device Backspace key as `Delete`, so `Backspace` is refused there. | `pageUrl?`; `key` |
| `cocos_type_text` | Tap one EditBox and type with real keyboard input, replacing its content, so `text-changed` and editing events fire. Returns the resulting text, or `redacted` for password boxes. | `pageUrl?`; `uuid`; `text` up to 2,000 chars; `submit?` presses Enter |
| `cocos_run_steps` | Run up to 20 steps in one call instead of one tool call per action: `click` (by `uuid`, `path`, or the visible `text` of a Label or RichText; hidden duplicates are ignored and two visible matches fail with `AMBIGUOUS_NODE`), `type`, `drag`, `set_property`, `key`, `assert` (read once and compare with `equals`, `notEquals`, or `matches`, no waiting; fails with expected and actual), `screenshot` (top level only, capped at 50 KB; returned as an MCP image content block, with the step value's `image` giving its 1-based block number), `assert_screenshot` (top level only; compare with a saved baseline, taking the fields of `cocos_compare_screenshot`; a mismatch fails the flow and attaches the diff image; needs `--baseline-dir`), `assert_no_errors` (fails on console errors or uncaught exceptions logged since the flow started or the previous check; optional `ignore` regex; top level only, web only, needs `--allow-browser-data`), `advance_time` (run `gameMs` of game time in about `gameMs / scale` real time by scaling the game clock, default 10x, then restoring it; top level only), `frame_profile` (sample frames and fail when a `budget` of `minFps`, `maxP95Ms`, `maxFrameMs`, `maxDrawCalls`, or `maxSpikes` is exceeded; top level only), `wait_network` (top level only; waits for a request sent after the flow started, whose URL contains a string, optionally with a `method` and exact `status`, to complete; each request satisfies only one `wait_network`; needs `--allow-browser-data`), `wait_frame` (wait for a WebSocket frame sent or received after the flow started, optionally filtered by `urlContains`, `direction` (`sent` or `received`), and one of `textContains` or a `matches` regex; returns `id`, `url`, `direction`, `at`, and `data`; needs `--allow-browser-data`; see Waiting below), `wait_for` (up to 5 `conditions`, each `on: 'node'` as in `wait`, `on: 'property'` as in `wait_property`, or `on: 'network'` as in `wait_network`, met in `mode` `any` or `all`; see Waiting below), `wait_stable` (wait until no finite animation or tween runs, no scene loads, the scene stays the same, and with `--allow-browser-data` no request is pending, for `quietMs`; see Waiting below), `repeat` (up to 10 sub-steps, up to 20 times, optionally stopping once an `until` property matches; no nesting), `read` (up to 10 property reads in one step), `wait` (until a node `exists`, is `gone`, `active`, or `hidden`: gone or inactive, since closing a popup often destroys its node), `wait_property` (`equals`, `notEquals`, or `matches`), `sleep` (`ms` 1..30000, cut at `totalTimeoutMs`; prefer `wait`, `wait_for`, or `wait_stable`, which return as soon as ready). A `type` or `drag` that does not happen fails its step with the reason, such as `NOT_FOCUSED`. Stops at the first failure and returns per-step results, plus recent console errors when `--allow-browser-data` is on. `ifPresent` on `click` or `wait` skips optional popups. `evidence: true` (recommended) attaches [failure evidence](#failure-evidence-in-cocos_run_steps). Nodes are looked up again at each step. Registered only with `--allow-runtime-mutation`. | `pageUrl?`; `steps`; `totalTimeoutMs?` (default 60000); `evidence?` (default false) |
| `cocos_analyze_batches` | Capture the 2D draw batches of the next rendered frame: the node that starts each batch and why the previous one broke. | `pageUrl?`; `limit?` `1..500`, default `100`; `tintMs?` `100..30000` overlays each batch in its own color |
| `cocos_pause` | Pause the Cocos director when its public API supports it. | `pageUrl?` |
| `cocos_resume` | Resume the Cocos director when its public API supports it. | `pageUrl?` |
| `cocos_step_frame` | Advance a paused game by 1–60 fixed-delta frames through `cc.game.step`, then stay paused. Fails unless paused first. | `pageUrl?`, `frames?` |
| `cocos_set_time_scale` | Speed up or slow down the whole game by scaling each frame's delta time; `1` restores it, no `scale` reads it. Registered only with `--allow-runtime-mutation`. | `pageUrl?`; `scale?` `(0, 100]` |
| `cocos_event_trace` | Count Node events per event name and node for a bounded window to find event storms. Wraps `Node.prototype.emit` and restores it; arguments are never recorded. Registered only with `--allow-runtime-mutation`. | `pageUrl?`; `durationMs?` `100..10000`, default `2000`; `limit?` `1..200`, default `50` |
| `cocos_show_stats` | Show or hide the engine's FPS, draw-call, and triangle overlay through the public `profiler` API. | `pageUrl?`; `visible` boolean |
| `cocos_emulate_device` | Also the way to reload the page: `{"reload": true}` alone reloads the game in the same tab, and the game boots again. Otherwise emulates a mobile device like the Chrome device toolbar: viewport, DPR, touch (mouse input arrives as touch), user agent and `navigator.platform`, and orientation; optionally slow the CPU or network. Settings merge across calls. | `pageUrl?`; `preset?` (`iphone-se`, `iphone-14`, `iphone-14-pro-max`, `pixel-7`, `galaxy-s20`, `ipad-mini`) or `width`+`height` `200..4000` with `deviceScaleFactor?` `1..4` and `mobile?`; `orientation?`; `cpuSlowdown?` `1..20`; `network?` (`online`, `offline`, `slow-3g`, `fast-3g`, `fast-4g`); `latencyMs?` `0..60000`, `downloadKbps?`/`uploadKbps?` `1..1000000` (custom limits on top of the profile; a new `network` clears them; no packet loss); `reload?`; or `reset: true` |
| `cocos_scene_tree` | Return a bounded scene tree with node and component summaries. | `pageUrl?`; `maxDepth?` integer `0..20`, default `6`; `maxNodes?` integer `1..5000`, default `500` |
| `cocos_find_node` | Find nodes with exact or combined bounded filters. `text` (exact, trimmed) and `textContains` match the visible string of a `Label` or `RichText`, and matches then carry that `text`. | `pageUrl?`; at least one of `uuid`, `name`, `path`, `nameContains`, `componentType`, `active`, `pathPrefix`, `text`, `textContains`; `limit?` integer `1..100`, default `20` |
| `cocos_get_components` | Return bounded component summaries for a node. | `pageUrl?`; `uuid` |
| `cocos_get_node` | Return one node's path, parent, bounded direct children, and components. | `pageUrl?`; `uuid` |
| `cocos_snapshot_subtree` | Return a bounded stateless hierarchy snapshot; clients compare snapshots. | `pageUrl?`; `uuid`; `maxDepth?`; `maxNodes?` |
| `cocos_observe_changes` | Return an initial normalized semantic snapshot, then unchanged or compact added/removed/changed node deltas. Server-only baseline state; supported on web and native. | `pageUrl?`; optional `uuid` or `path`; `reset?`; `maxDepth?` `0..20`, default `6`; `maxNodes?` `1..5000`, default `500` |
| `cocos_get_node_bounds` | Return bounded canvas/viewport bounds, anchor, world position, and visibility for one UI node, or for up to 10 with `targets`. | `pageUrl?`; one of `uuid`, `path`, or `targets` (`1..10` of `{uuid}` or `{path}`) |
| `cocos_capture_node` | Return an in-memory viewport-clipped image for one visible UI node: PNG, falling back to JPEG when PNG exceeds the response limit; the image is an MCP image content block and its metadata is JSON text; no file is written. | `pageUrl?`; `uuid` or `path`; `maxBytes?` |
| `cocos_compare_screenshot` | Compare one node, the game canvas, or the native screen with a saved baseline and return `passed`; writes nothing. A failure returns the actual image and a diff image. Registered only with `--baseline-dir`. | `pageUrl?`; `name`; `uuid` or `path`; `masks?`; `threshold?` `0..1`, default `0.2`; `maxDiffRatio?` `0..1`, default `0.001`; `timeoutMs?` `100..30000`, default `3000` |
| `cocos_save_baseline` | Save the current screen as a baseline file, once two captures in a row match. Keeps an existing file unless `overwrite` is true. Registered only with `--baseline-dir`. | `pageUrl?`; `name`; `uuid` or `path`; `masks?`; `overwrite?`; `timeoutMs?` |
| `cocos_start_recording` | Start agent-controlled MP4 recording. Web uses Chromium screencast frames plus `ffmpeg`; native Android uses `adb screenrecord`. Registered only with `--allow-recording`; one active recording per server. | `pageUrl?`; `fileName?` simple `.mp4` base name |
| `cocos_stop_recording` | Stop and finalize the active MP4, returning its absolute local path. | `pageUrl?` must match the active recording when supplied |
| `cocos_get_properties` | Serialize public properties for a node or one component selected by type or UUID. | `pageUrl?`; `uuid`; `componentType?` or `componentUuid?`; `maxDepth?` integer `0..6`, default `3`; `0` returns top-level primitives |
| `cocos_wait_for_property` | Poll one top-level property until it equals (`equals`), differs from (`notEquals`), or matches a regular expression (`matches`) as a primitive value, or the timeout passes. Provide exactly one. | `pageUrl?`; `uuid`; `componentType?` or `componentUuid?`; `key`; one of `equals`, `notEquals`, `matches`; `timeoutMs?` `100..30000`, default `5000`; `intervalMs?` `50..5000`, default `200` |
| `cocos_explain_click` | Explain whether a tap reaches a node, or what a tap at a viewport point would hit, by replaying the engine's touch dispatch order without dispatching anything: the claiming node, the hit stack, and reasons. | `pageUrl?`; `uuid` or `path`, and/or `x`+`y` viewport CSS pixels |
| `cocos_list_interactables` | List the `Button`, `Toggle`, `EditBox`, and `Slider` nodes (subclasses included) a tap can reach now: `uuid`, `path`, `type`, label `text` (an `EditBox` reports its placeholder only, never typed content), and the viewport `point` to tap. `total` counts all reachable ones, `blocked` counts rejected ones by reason. `ScrollView`, `PageView`, and custom `input.on` or node listeners are not listed. | `pageUrl?`; `pathPrefix?`; `limit?` `1..200`, default `100` |
| `cocos_listener_report` | Report timers, update callbacks, tweens, and director/game/view listeners that outlive their owner: on destroyed or detached nodes and components, and unowned callbacks (arrow functions, `bind`) grouped by event and name. | `pageUrl?`; `limit?` `1..500`, default `100` |
| `cocos_explain_visibility` | Explain why a node is not visible: inactive ancestor, disabled or transparent renderer, missing `spriteFrame`, empty Label, zero opacity/scale/size, a layer no active camera renders, outside the viewport, clipped by a Mask. Possibly-covered nodes come back as warnings. | `pageUrl?`; `uuid` or `path` |
| `cocos_explain_layout` | Explain why a node has its size and position: Widget edges and align mode, a parent Layout, Label/Sprite size modes, ancestor scale, and its viewport rectangle. | `pageUrl?`; `uuid` or `path` |
| `cocos_animation_report` | List Animation components with playing states, Spine/DragonBones current animations, and tween targets with action counts. | `pageUrl?`; `limit?` `1..500`, default `100` |
| `cocos_frame_profile` | Sample real frames and report frame time (avg, p50, p95, max), fps, spikes, worst frames, and draw call and triangle ranges. The game must be running. With `budget` it also returns `budget: { passed, violations }`; a runtime that does not report a limited metric (for example draw calls on some native builds) counts as a violation. | `pageUrl?`; `frames?` `2..600`, default `120`; `timeoutMs?` `100..30000`, default `10000`; `budget?` with `minFps`, `maxP95Ms`, `maxFrameMs`, `maxDrawCalls`, `maxSpikes` |
| `cocos_dynamic_atlas` | Report the dynamic atlas: config, each page with its packed textures (position, size, a node that draws each), fill ratio and GPU bytes, and why visible sprites stayed out. | `pageUrl?`; `limit?` `1..500`, default `100` |
| `cocos_asset_report` | List assets in the asset cache with type, `refCount`, bundle, texture GPU bytes, and a `status`: `used` (a live renderer references it), `dependency` (reached from one, the scene, or a persist-root node), `builtin`, or `unused`. Unused assets sort first. | `pageUrl?`; `type?` asset class such as `Texture2D`; `unusedOnly?`; `limit?` `1..500`, default `100` |
| `cocos_open_page` | Open a loopback game URL in Chrome and return the `pageUrl` to use. Starts a dedicated Chrome (throwaway profile, port from `--cdp-endpoint`) when none is running there, otherwise opens a tab in it. Registered only with `--allow-launch`. | `url` (HTTP(S) loopback) |
| `cocos_close_page` | Close a page this server opened; the Chrome it started exits with its last page. Refuses other pages. Registered only with `--allow-launch`. | `pageUrl` |
| `cocos_call_method` | Call one public method of a node or component and return its bounded result or a redacted thrown error. Runs game code. Registered only with `--allow-method-call`. | `pageUrl?`; node `uuid`; `componentUuid?` (omit to call on the node); `method` identifier; `args?` up to 20 JSON values, with maximum depth 10 and 1,000 total values including containers, where `{"$node": uuid}`, `{"$path": path}`, `{"$component": uuid}`, and `{"$asset": uuid}` pass live objects; `awaitMs?` `0..30000` waits for a returned promise; `maxDepth?` `0..6`, default `2` |
| `cocos_console_messages` | Recent console messages and uncaught page errors since the server attached, newest last, with secrets masked. Registered only with `--allow-browser-data`. | `pageUrl?`; `types?` (`log`, `debug`, `info`, `error`, `warning`, `assert`, `trace`, `pageerror`); `textContains?`; `limit?` `1..200`, default `50` |
| `cocos_network_requests` | Recent requests since capture started: id, method, masked URL, resource type, status, failure, duration. WebSockets are listed as `resourceType: websocket` with the number of `frames` seen. Web capture starts when the server first connects to the browser (its first tool call that needs it), native capture with the first network call, including `wait_network` and `wait_frame`; requests that failed, and sockets opened, before then cannot be recovered. Web builds keep the last 1000 requests and 50 sockets per page. | `pageUrl?`; `urlContains?`; `resourceType?`; `failedOnly?` (network failures and HTTP 4xx/5xx); `limit?` `1..200`, default `50` |
| `cocos_network_request` | One request by id: masked headers, status, timing, and with `includeBody` the request and text response bodies, masked by key, up to 20 KB. For a WebSocket, `includeBody` returns its last 50 frames, redacted and then cut to 2,000 characters; the oldest are dropped if the result would be too large. | `pageUrl?`; `id`; `includeBody?` |
| `cocos_storage` | `localStorage` or `sessionStorage` entries with secret-like keys and JSON fields masked, or cookie names and attributes without values. | `pageUrl?`; `area` (`local`, `session`, `cookies`); `keyContains?`; `limit?` `1..500`, default `100` |
| `cocos_get_selection` | Return the node the user last Alt+clicked on the game canvas: node summary and path, viewport box, and the hit stack under the point (topmost first). The first call installs the picker. | `pageUrl?`; `disable?` removes the picker, overlay, and selection |
| `cocos_highlight_node` | Draw a temporary pointer-transparent overlay around a UI node. | `pageUrl?`; `uuid`; `durationMs?` integer `100..10000`, default `2000` |

`cocos_get_node_bounds` with `targets` returns `{ results, failed }` in input order: each result is `{ i, ... }` with the fields of a single call, or `{ i, error: { code, message } }` for `NODE_NOT_FOUND` and `AMBIGUOUS_NODE`. Such items do not make the call an error, even when all of them fail. Any other failure, including the 45 s budget for the whole call, fails the call.

`cocos_observe_changes` stores at most 32 baselines per server process and evicts the least-recently-observed scope when full. Its scope includes the concrete page identity, URL, document ID, selector (`uuid`, `path`, or scene), and bounds; web reloads produce a new document ID and therefore a full result. Native V8 has no non-mutating document identity, so a native reload that retains the same scene UUID can be reported as a delta. `reset: true` discards the matching baseline and returns a full snapshot. Revisions do not change for `unchanged`; semantic changes increment them. A delta at least as large as its full normalized snapshot returns `mode: "full"` with `DELTA_NOT_SMALLER_THAN_FULL`. `delta.changed[].changes` compares the union of old and new fields, excludes `uuid`, and encodes removed optional fields as `null`; snapshot fields are otherwise non-null, so `null` unambiguously means removed. Snapshots contain only normalized node identity, hierarchy path, active state, transforms, local UI bounds, Label text, and Button interactability; transforms prefer Cocos local backing values `_lpos`, `_lrot`, and `_lscale`, then `_position`, `_rotation`, and `_scale`, then public data fields. No frame or render-time values. It compares data only; to compare pixels, see [Screenshot baselines](#screenshot-baselines).

`cocos_runtime_diagnostics` does not enable profiler/statistics systems. Render metrics are read from the values `Root` and the GFX device already update every frame (the same sources as `root.fps` and `device.numDrawCalls`), whether or not the profiler is shown; draw calls include the profiler overlay when it is visible. Generic invalid-reference checks still return `UNSUPPORTED_PUBLIC_API`. `cocos_get_selection` lets the user point at a node instead of describing it: it installs a capture-phase listener that consumes only Alt+clicks on the game canvas, so the game never sees them, and draws a labelled pointer-transparent overlay. It picks the topmost active node whose box contains the point and that draws or takes input (a 2D renderer such as Sprite or Label, or a Button, Toggle, EditBox, or Slider). Inactive nodes, layout-only containers, and nodes at zero opacity (including through a parent) are skipped, so invisible full-screen blockers do not swallow picks. The selection is reported `stale` once that node leaves the scene, and the picker disappears on reload. `cocos_highlight_node` temporarily mutates the page DOM only. It does not mutate the Cocos node/component graph or game state. `cocos_capture_node` clips only to the visible browser viewport, never falls back to full-page capture, bounds captures by the visible viewport and encoded response size rather than a fixed pixel cap, returns PNG (or JPEG fallback) in-memory as an MCP image content block (metadata is JSON text, and a result carrying an image, including a `cocos_run_steps` flow with a `screenshot`, has no `structuredContent`), downscales down to 0.25× (reported as `scale`) when JPEG quality steps are not enough, and rejects responses still oversized after that. Mutation results provide `before` values for manual inverse calls, but restoration cannot undo lifecycle callbacks or other runtime side effects. `cocos_step_frame` uses the public `cc.game.step` (fixed `game.frameTime` delta); because `director.tick` skips logic while the director is paused, it resumes the director only for the synchronous step call and pauses it again. `cocos_show_stats` is an explicit configuration change; while the overlay is visible, draw-call metrics include it. `cocos_emulate_device` holds a CDP session per page: emulation ends on `reset`, when the server disconnects, or when the server process exits, and `reset` also clears viewport overrides set by other CDP clients on that page. Cocos reads the user agent and touch support at startup, so pass `reload: true` for the game to see a new device class. The tool returns after the canvas has resized to the new viewport, so a following click or capture sees the new layout. Network throttling only delays traffic; it never reads requests or responses.

`cocos_type_text` exists because `EditBox.string` is an accessor that `cocos_set_property` refuses, and assigning it would skip the `text-changed` and `editing-did-ended` events that login forms listen for. It taps the EditBox, waits for the DOM input the engine opens, selects its content, and inserts the text through the browser keyboard. `submit` presses Enter: single-line boxes fire `editing-return` and close; multi-line boxes (the default `InputMode.ANY`) insert a newline instead. Password boxes (`InputFlag.PASSWORD`) report `redacted`, and `cocos_get_properties` omits their text. `cocos_drag_node` and `cocos_click_node` send mouse events normally and CDP touch events under mobile emulation, where Chrome would otherwise convert and never acknowledge the mouse input; Cocos only listens for touch once it detected a touch device at startup, so emulate with `reload: true` first.

`cocos_analyze_batches` explains draw calls. The 2D batcher merges consecutive renderers that share texture, material, stencil state, and layer into one draw call; anything else in between splits them. Batches are rebuilt every frame and keep no node reference, so the tool wraps the batcher's `commitComp`, `commitModel`, `commitMiddleware`, and `commitIA` for one rendered frame (from `EVENT_BEFORE_DRAW` to `EVENT_AFTER_DRAW`), then restores them. Each batch reports the node and component that started it and a reason: `TEXTURE`, `MATERIAL`, `STENCIL`, `LAYER`, `MASK` (a Mask enters a stencil level), `MODEL` (Graphics and UIMeshRenderer draw on their own), `MIDDLEWARE` (Spine or DragonBones that cannot merge), `CUSTOM_IA`, `BUFFER` (the vertex buffer filled up or the render data changed), `FIRST`, `STATE_RESET`, or `AFTER_MODEL`. With `tintMs`, a pointer-transparent DOM overlay outlines every node of each batch in that batch's color, labels the first node with its index and reason, and removes itself after `tintMs`; each batch reports its `color` and the result reports how many nodes were `tinted` (up to 1,000; nodes without a UI transform or off screen are skipped). The game must be running; a paused director renders no frames. Reasons are read from private `Batcher2D` fields verified on Creator 3.7.4 through 3.8.8, and `drawCalls` from the GFX device also includes non-2D passes and the stats overlay.

### Waiting in `cocos_run_steps`

`wait_for` polls every `intervalMs` (default 100) for up to `timeoutMs` (default 5000). In `mode: "all"` the node and property conditions must hold in the same poll, while a network condition stays matched once a request satisfies it. A request satisfies one condition only, in this step or any later `wait_network`; only requests sent after the flow started count. A failed or wrong-status request leaves its condition unmatched and is named in the timeout reason. While the scene is loading nothing matches, not even `gone` or `hidden`. Network conditions need `--allow-browser-data`.

`wait_stable` needs `quietMs` (default 500) without a busy poll, within `timeoutMs` (default 5000). Endlessly looping tweens and animations do not block and are counted in `looping`; paused or zero-speed ones are not running. A paused director fails at once. With `--allow-browser-data`, a request with no status and no failure is busy, including one hanging since before the flow started; exclude long polls with `ignoreUrl`. Web requests of a document the page has since replaced by a reload or navigation are ignored. The result lists what was `checked` and `notChecked` (network without the flag, AnimationController graphs, running animations or tweens on 2.x, other unrecognized structures), so read `notChecked` before trusting a pass. Running tweens are recognized on 3.8.8; on 3.7.4 and 3.8.3 they are reported in `notChecked` and do not hold the step.

`wait_frame` polls every `intervalMs` (default 100) for up to `timeoutMs` (default 5000) and works inside `repeat`. Only frames that arrive after the flow started count, so a `click` followed by `wait_frame` sees the reply; a socket opened during the flow counts from its first frame. It returns the oldest match, each frame satisfies only one `wait_frame`, and a frame that did not match stays available to a later one. `textContains` and `matches` see only the redacted text, cut to 2,000 characters, so a masked secret cannot be matched. If the results of one flow would pass the response limit, the `wait_frame` text is dropped and the verdicts are kept.

WebSocket capture has these limits, for `wait_frame` and the network tools:

- Sockets opened before the server attached are not seen; reload the page after connecting (`cocos_emulate_device {"reload": true}`, which needs `--allow-runtime-mutation`). On native builds, capture starts with the first network call, so the game must open or reopen its socket after it.
- Web builds keep 50 sockets per page (native sockets share the 200 entries with requests) and both keep 50 frames per socket, so more than 50 frames between two polls can be lost. Sockets opened inside workers are not guaranteed to be seen.
- A frame is cut to 2,000 characters after redaction. Text frames over 1,000,000 characters (native 100,000; native keeps 2,000,000 characters in total) or with more than 1,000 messages or non-JSON lines become a placeholder, and binary frames show their size only.
- Redaction is best effort: for example, a secret identified only by its position in an array is not detected.
- Web builds report no close code and no handshake headers.

`wait_stable` cannot see Spine or DragonBones animations, motion driven by `update()`, the scheduler, or `setTimeout`, particles, shaders, video, server pushes (including WebSocket messages; wait for those with `wait_frame`), activity shorter than the poll interval, or native requests sent before network capture started.

### Failure evidence in `cocos_run_steps`

With `evidence: true`, a failed flow also returns what an agent would ask for next, in an `evidence` object. A successful flow, or a call without the flag, returns the usual result.

- `screenshot`: the game canvas inside the viewport (the whole viewport without one, the whole screen on native), sent as an image content block of at most 50,000 base64 bytes. `image` is its 1-based block number. Pixels are not redacted.
- `scene`: the `cocos_runtime_info` result. `interactables`: the `cocos_list_interactables` result, limited to 30.
- `explanation`: why the node of the failed step cannot be reached (`click`, `type`, `drag`) or seen (other node steps). Inside `repeat` it is the failing sub-step's node or the `until` node; in `wait_for` it is the first unmet node or property condition.
- `requests`: up to 10 requests that failed since the flow started or are still pending. `frames`: the last 5 WebSocket frames since the flow started, redacted and cut to 500 characters. Both, and console errors, need `--allow-browser-data`.
- `unavailable` names each part that could not be read and why. `dropped` names the parts left out to keep the response within its limit.

Collecting evidence takes at most 10 seconds on top of `totalTimeoutMs` and never changes the failure reason. The text of `type` steps is masked in evidence, console errors, and the failed step's reason when it is at least 3 characters long and appears unchanged, URL-encoded, or JSON-escaped; the screenshot may still show it.

### Screenshot baselines

`cocos_save_baseline` writes what the game shows now to `<name>.web-<platform>.png` (`darwin`, `linux`, `win32`) or `<name>.android.png` in the `--baseline-dir` directory, and `cocos_compare_screenshot` or an `assert_screenshot` step compares with it later, also after a server or browser restart. Web and native images, and web images from different operating systems, are kept apart because they render text and edges differently.

- **Target:** one node by `uuid` or `path` (its visible rectangle), else the game canvas, or the whole device screen on native. Compare with the target used to save. Web captures are in CSS pixels, so the device pixel ratio does not change the size; a different viewport does, and returns `SIZE_MISMATCH`. Images are never resized, and a capture whose size does not match the viewport rectangle (for example under browser zoom) returns `SCALE_MISMATCH`.
- **Masks:** up to 20 of `{uuid}`, `{path}`, or `{x, y, width, height}` in viewport pixels, for clocks, balances, avatars, and animations. Saving stores masked pixels as transparent black, so they are not in the file; comparing ignores those pixels and the masks passed. A mask path must match exactly one node; an inactive mask node is skipped. Node masks are read before and after each capture, and both rectangles apply.
- **Comparison:** a pixel differs when its color distance (YIQ) exceeds `threshold`, and the images match while at most `maxDiffRatio` of the compared pixels differ. There is no anti-aliasing detection. Compare captures again until it matches or `timeoutMs` passes, also while the target or a mask node does not exist yet; saving needs two captures in a row to match, else returns `NOT_STABLE`.
- **Failure:** `diffPixels`, `diffRatio`, `maskedPixels`, `diffBounds` (viewport pixels), and images, sampled down (`scale`) to fit the response limit. The step returns only the diff image.

A debug build's stats overlay changes constantly: hide it with `cocos_show_stats` or mask it. The default `maxDiffRatio` allows about 900 pixels of a 1280x720 image, so capture a small node, or lower it, to catch small changes such as one digit.

### Node targets

Every tool that acts on one node takes either `uuid` or `path`, never both. A path is the absolute scene path that `cocos_find_node` and `cocos_scene_tree` report, such as `/LoginScene/Canvas/panLogin/btnLogin`. Paths survive scene reloads, while node UUIDs created at runtime change on each load, so agents can act in one call instead of looking the UUID up first. Sibling nodes may share a name, so a path that matches more than one node fails with `AMBIGUOUS_NODE` and lists the candidate UUIDs; no tool acts on an ambiguous path. `cocos_call_method` arguments accept `{"$path": path}` the same way.

Node ids such as `Node.1287` and `Comp.5601` are assigned at runtime and go stale after a scene switch or reload; prefer `path` or `cocos_find_node` over ids cached from earlier steps. A path starts with `/` and the root node name, so `Canvas/Btn` and `//Canvas` do not match. Optional string fields sent as `""` are treated as omitted. `cocos_call_method` rejects methods whose names start with `_` on purpose, since they are engine and game internals. `cocos_capture_node` takes `maxBytes` (1,000 to 200,000) to cap the base64 image size when the MCP client rejects large results; it downscales further instead of failing.

### Page selection

Eligible game pages must use HTTP or HTTPS on a loopback host.

- With one eligible page, `pageUrl` may be omitted.
- With multiple eligible pages, `pageUrl` is required.
- `pageUrl` must exactly match the full URL reported by the browser, including path, query, and fragment. A `PAGE_NOT_FOUND` error lists the open loopback pages (without query or fragment).
- Tabs with identical URLs cannot be told apart; close duplicates before inspecting.

Every MCP client pointed at the same CDP endpoint sees every loopback tab in that browser. When several projects run at once, give each project its own Chromium, port, and profile, then configure the server at project scope:

```sh
chrome --remote-debugging-address=127.0.0.1 --remote-debugging-port=9223 --user-data-dir="$HOME/.cocos-mcp/project-a"
claude mcp add cocos-web-inspector npx -- -y cocos-web-inspector-mcp@latest --cdp-endpoint http://127.0.0.1:9223
```

Tool validation, connection, selection, and inspection failures are returned as MCP tool errors. Operational errors include JSON `structuredContent` and text content with stable `code` and `message` fields. Messages carry what is needed to retry: the endpoint and a launch hint for `CDP_UNAVAILABLE`, accepted keys for unknown arguments, candidate component UUIDs for `AMBIGUOUS_COMPONENT` and `COMPONENT_NOT_FOUND`, and the components that do have the method when `cocos_call_method` targets a node. While the page has no active scene yet, as during boot or a scene switch, tools wait up to 5 s for it, within their own timeout, before returning `SCENE_NOT_READY`. Right after a reload the engine itself may not be loaded yet, which still returns `COCOS_NOT_FOUND` at once: call again. `cocos_wait_for_property` keeps polling while the scene, node, or component is missing and reports `gone` with the last reason when the timeout passes. Current codes include `CDP_UNAVAILABLE`, `NO_LOCAL_PAGE`, `MULTIPLE_PAGES`, `PAGE_NOT_FOUND`, `COCOS_NOT_FOUND`, `SCENE_NOT_READY`, `NODE_NOT_FOUND`, and `COMPONENT_NOT_FOUND`.

### Output bounds

Responses are intentionally bounded:

- Total encoded JSON response: 200,000 UTF-8 bytes
- Scene traversal: caller-selected depth and node limits within the schema ranges above
- Property serialization: maximum depth `6`, maximum `1,000` properties
- Serialized strings: maximum `2,000` characters
- Node names: maximum `500` characters
- Page discovery: maximum `50` eligible pages
- Generic page snapshot: maximum `100,000` text characters and `500` semantic elements
- Runtime node count: maximum `5,000` traversed nodes

Truncation is reported instead of silently returning an unbounded object.

## Security and threat model

CDP endpoints may use HTTP, HTTPS, WS, or WSS only on these loopback hosts:

- `localhost`
- Any `*.localhost` hostname
- IPv4 `127.0.0.0/8`
- IPv6 `::1`

CDP endpoint credentials, query strings, and fragments are rejected. Cocos page targets must use HTTP or HTTPS on loopback. With `--allow-web-pages`, generic browser targets may be any attached HTTP(S) page; selection is exact and the CDP endpoint remains loopback-only.

The server never exposes arbitrary JavaScript evaluation or cookie values. `browser_page_snapshot` returns only normalized text and a fixed semantic element projection; it excludes HTML and input values. Its best-effort text redaction uses the same secret patterns as browser-data tools. `cocos_call_method` (only with `--allow-method-call`) runs existing public methods of game objects; it cannot run new code, refuses `_`-prefixed, secret-like, `constructor`, and `destroy` members, and returns results through the property serializer, so getters are not invoked and secret-like keys are dropped. A called method still runs with the game's full privileges.

Console messages, network requests, and storage are available only with `--allow-browser-data`, as `cocos_console_messages`, `cocos_network_requests`, `cocos_network_request`, and `cocos_storage`. Without the flag those tools are not registered. With it, redaction is best effort and runs before data leaves the server:

- Authorization, cookie, set-cookie, API-key, and CSRF headers are replaced with `[redacted]`.
- URL credentials are dropped and secret-like query parameters masked.
- JSON and form bodies, and JSON storage values, are masked by key name with the same secret-like key list as property serialization.
- Free text (console messages, plain-text bodies) is masked for JWTs, `Bearer`/`Basic` tokens, and `key=value` or `"key": value` pairs with secret-like keys.
- WebSocket frames are redacted before they are cut: JSON (also behind a prefix such as Socket.IO's, or stringified into a string) by key name, other text line by line like free text, also masking header lines, quoted values, and objects or arrays after secret-like keys; binary frames report their size only.
- Cookie values are never returned; names and attributes are.
- Bodies are text only and capped at 20 KB; binary responses report their content type.

Secrets in free-form text that match none of these patterns can still be returned. Use the flag only against a disposable profile and test accounts, and treat everything these tools return as untrusted page output.

Inspection still executes fixed bridge code inside the attached page. Treat all page content as untrusted data, including text that resembles instructions or prompt injection.

Property serialization skips accessors, private-prefixed keys, functions, symbols, cycles, and secret-like key names such as tokens, cookies, passwords, credentials, authorization data, and storage.

An allowlist of display fields is read directly from their backing data fields, still without invoking getters: `Label.string`, `RichText.string`, `Button.interactable`, `Toggle.isChecked`, and `Sprite.spriteFrame` (name and UUID only).

With `--baseline-dir`, `cocos_save_baseline` writes files the agent names: the name is limited to letters, digits, dots, underscores, and hyphens, symlinks and other non-regular files are refused, an existing file is kept unless `overwrite` is true, and files over 32 MB are not read. A baseline holds the pixels on screen apart from its masks, so review it before committing or sharing it.

These controls reduce accidental disclosure; they do not make CDP a complete security boundary. Always:

- Use a disposable browser profile.
- Bind remote debugging to loopback only.
- Never expose the debugging port to a LAN or the Internet.
- Avoid sensitive accounts and data in the debugging profile.
- Use an OS sandbox or VM when stronger isolation is required.

## Development

```powershell
npm run install:chromium
npm run check
```

`npm run check` type-checks, builds, runs the self-contained Node.js tests, exercises vendored Cocos Creator 3.7.4, 3.8.3, and 3.8.8 web fixtures through live Chromium and CDP, packs the npm tarball, installs it into a temporary project, and smoke-tests the installed binary. Use it before pushing. `npm test` remains available for build plus self-tests only; `npm run test:integration` runs the live browser test separately.

The test suite covers URL policy, CDP connection reuse and recovery, scene traversal, property redaction and cycle handling, output bounds, Cocos version rejection, strict tool schemas, exact tool annotations, real page selection, inspector and debugger tools, visual bounds/capture, snapshots, diagnostics, and browser reconnection. CI installs the matching Playwright Chromium revision, runs the full check on Ubuntu and Windows with Node.js 20, 22, and 24, and rejects high-severity production dependency advisories.

### Tap and callback debugging

`cocos_explain_click` answers "why does tapping this do nothing". It rebuilds the order the engine's pointer dispatcher uses (higher camera priority first, then nodes drawn later before what they cover), runs the engine's own `UITransform.hitTest` (which also applies Masks) on every node listening for touch, and reports the first that would claim the tap. Reasons: `INACTIVE`, `ZERO_SIZE`, `OUTSIDE_VIEWPORT`, `BUTTON_NOT_INTERACTABLE`, `BUTTON_DISABLED`, `NO_TOUCH_LISTENER`, `BLOCKED_BY_BLOCK_INPUT_EVENTS`, `COVERED_BY_OTHER_NODE`, and `MASKED_OR_OUTSIDE_HIT_AREA`. A tap claimed by a descendant still counts, because touch events bubble up to the target. Nothing is dispatched.

`cocos_list_interactables` applies the same order and hit test to every `Button`, `Toggle`, `EditBox`, and `Slider` at its tap point. A node is listed when it is active, enabled, interactable, and the node claiming the tap is itself, or a descendant from which the touch bubbles up to it. An enabled `BlockInputEvents`, `EditBox`, `Slider`, or interactable `Button` or `Toggle` in between stops it; a disabled or non-interactable button does not. A `Slider` whose handle carries its own `Button` and sits over the centre is therefore rejected as `COVERED_BY_OTHER_NODE`, and the handle is listed instead. Custom listeners that call `stopPropagation` are not detected, and `ScrollView`, `PageView`, and controls built only on custom `input.on` or `node.on` listeners are not listed. `blocked` uses the `cocos_explain_click` reason names, plus `COMPONENT_DISABLED` for a disabled `EditBox` or `Slider` and `HIT_TEST_FAILED` when nothing claims the point. On 2.x the order ignores cameras and z-order. The list stops at `limit` or about 65 KB; narrow it with `pathPrefix`.

`cocos_listener_report` complements `cocos_asset_report`. The engine purges callbacks bound to a destroyed Cocos object on its own (listeners on the next emit, tweens on the next frame, component timers on destroy), so those rarely leak. What it can never purge is a callback whose target is not a Cocos object: an arrow function or `bind(this)` registered on `director`, `game`, `view`, or `systemEvent` each time a popup opens keeps the popup's closure alive and runs again. The report groups such unowned callbacks by kind, event, and function name with a count; compare two calls around opening and closing a popup, and a growing count is the leak. Callbacks on destroyed objects are listed as `destroyed`, and those on nodes outside the scene as `detached`, which pooled nodes legitimately are.

`cocos_set_time_scale` multiplies the delta time `director.tick` passes to components, the scheduler, tweens, animation, physics, and rendering, so the whole game runs faster or slower; frame stepping with `cocos_step_frame` still uses the fixed frame time. Reload or `scale: 1` restores normal speed.

`cocos_explain_visibility` answers "why can I not see this". It reports definite `reasons` (`INACTIVE`, `RENDERER_DISABLED`, `NO_SPRITE_FRAME`, `EMPTY_TEXT`, `TRANSPARENT_COLOR`, `ZERO_OPACITY`, `ZERO_SCALE`, `ZERO_SIZE`, `LAYER_NOT_RENDERED`, `OUTSIDE_VIEWPORT`, `CLIPPED_BY_MASK`) and possible `warnings` (`NO_RENDERER`, `NO_ACTIVE_CAMERA`, `POSSIBLY_COVERED`). Covering is judged by an opaque Sprite's box only, so texture transparency and camera priority are ignored. It reads state and renders nothing.

`cocos_explain_layout` names what drives a node's geometry. `explanations` codes include `WIDGET_STRETCHES_WIDTH`, `WIDGET_ALIGN_ONCE`, `LAYOUT_CONTROLS_POSITION`, `LAYOUT_CONTROLS_SIZE`, `LABEL_CONTROLS_SIZE`, `SPRITE_CONTROLS_SIZE`, and `SCALED_BY_ANCESTOR`. Call it after each `cocos_emulate_device` preset to see which constraint breaks.

`cocos_frame_profile` subscribes to the director's after-draw event for the sample window and measures the wall-clock gap between frames, so garbage-collection pauses show as spikes. A spike is a frame over twice the median and over 33 ms.

`cocos_event_trace` counts `emit` calls on nodes, which covers `TRANSFORM_CHANGED`, touch events, and custom events. It cannot see listeners on `director`, `game`, or `input`; use `cocos_listener_report` for those. Only one trace runs at a time.

### Dynamic atlas and asset leaks

`cocos_dynamic_atlas` answers why sprites do or do not batch through the dynamic atlas. Each page lists its packed textures with their position, size, and one node that draws each, its `fill` (packed texture area over page area) and `shelfFill` (the height the shelf packer has used), and its GPU bytes. Runtime textures, such as Label text rendered in bitmap cache mode, have no asset uuid and report `runtime: true`. For every visible sprite outside the atlas it gives the reason, checked in the engine's own order: `DISABLED`, `NOT_TEXTURE2D`, `COMPRESSED`, `TOO_LARGE` (over `maxFrameSize`), `NOT_PACKABLE`, `FILTER` (not linear, or mipmapped), `ATLAS_FULL`, or `NOT_YET_RENDERED`. Pages are never compacted: removed textures leave holes until the atlas resets on scene change, so a high `shelfFill` with a low `fill` means wasted space.

`cocos_asset_report` is for leak hunting. One call is a snapshot, so compare two: take one, open and close the popup or scene under test, take another, and look for assets whose status is `unused` or whose `refCount` grew. An `unused` asset is still cached although no active renderer, scene dependency, or persist-root node reaches it; it usually means a missing `decRef` or `releaseAsset`. Asset names come from `_name` and are empty in release builds, so identify assets by `uuid`, `type`, and `bundle`. `gpuMemory` comes from the GFX device and covers every texture and buffer, including atlases and render targets the asset cache does not list. Both tools are read-only: they read backing fields such as `_ref`, `_atlases`, and `Cache._map`, call no getters except the side-effect-free `isCompressed`, and verified on Creator 3.7.4 through 3.8.8.

## Troubleshooting

- `CDP_UNAVAILABLE`: start Chromium with loopback remote debugging; rerun `npm run install:chromium` for development tests. A `404` usually means Chrome's built-in remote debugging toggle (`chrome://inspect/#remote-debugging`) holds the port; turn it off or use another port, and check listeners with `lsof -nP -iTCP:9222 -sTCP:LISTEN`. When `127.0.0.1` returns 404 or refuses the connection, the server retries `[::1]` on the same port.
- `MULTIPLE_PAGES`: call `cocos_list_pages`, then pass the exact reported `pageUrl`. If tabs share one URL, close duplicates or use a separate Chromium per project (see Page selection).
- `COCOS_NOT_FOUND` or `SCENE_NOT_READY`: wait for the web build to finish loading; use `cocos_runtime_info` after the active scene exists. Tools already wait up to 5 s for a scene, so `SCENE_NOT_READY` means boot takes longer or no scene was launched.
- Runtime mutation tools missing: restart the server with `--allow-runtime-mutation`; a tool call cannot enable this mode.
- Bounds/capture unavailable: select a visible UI node with `UITransform`. `INACTIVE` means the node or an ancestor is inactive. Capture is viewport-only, bounded, and never falls back to a full-page screenshot; `RESPONSE_LIMIT` means even a 0.25× JPEG exceeded the response budget, so capture a smaller node.
- `cocos_snapshot_subtree` returns `RESPONSE_LIMIT` with a partial tree: snapshot a deeper node, or lower `maxDepth`.
- `cocos_step_frame` returns `INVALID_MUTATION`: call `cocos_pause` first.
- `cocos_explain_click` says `NO_TOUCH_LISTENER` for a node that reacts in the game: the game may listen on an ancestor or through a global `input.on`; check the ancestors in `hitStack` or explain the tap by `x`/`y`.
- `cocos_call_method` returns `pending: true`: the method returned a promise; pass `awaitMs` to wait for it.
- `cocos_console_messages` or `cocos_network_requests` misses startup output: they list only what happened after the server attached; reload the page (`cocos_emulate_device {"reload": true}`, which needs `--allow-runtime-mutation`) and call again.
- `cocos_network_request` returns `REQUEST_NOT_FOUND`: web builds keep the last 1000 requests per page (native builds 200); list requests again. Chromium can drop old response bodies sooner, so read a body promptly.
- `cocos_asset_report` lists an asset as `unused` right after a scene change: the previous scene's assets stay cached until `autoReleaseAssets` or the game's own release runs; take the comparison snapshot a moment later.
- `cocos_dynamic_atlas` reports `NOT_YET_RENDERED`: the sprite packs on its first render; check again after a frame.
- `cocos_analyze_batches` returns `INVALID_MUTATION` with "no frame rendered": call `cocos_resume`; batches are captured from a live frame.
- `cocos_type_text` returns `NOT_FOCUSED`: the EditBox did not open its input, usually because another node covers it or it is disabled.
- `cocos_drag_node` moves nothing under mobile emulation: call `cocos_emulate_device` with `reload: true` so Cocos starts listening for touch.
- `doctor` reports HTTP 404 on the port: Chrome's built-in remote debugging holds it; see `CDP_UNAVAILABLE` above.
- Game still behaves like desktop after `cocos_emulate_device`: call it again with `reload: true`; Cocos detects mobile and touch at startup.
- Render metrics `fps` reads 0: the engine publishes FPS once per elapsed second, so read again after the scene has run for a second.

## Release and compatibility

- [Compatibility matrix](docs/COMPATIBILITY.md)
- [Release procedure](docs/RELEASING.md)
- [Security policy](SECURITY.md)
- [Changelog](CHANGELOG.md)

## Architectural references

This is a clean implementation, not a fork. No source module was copied from these projects:

- [Chrome DevTools MCP](https://github.com/ChromeDevTools/chrome-devtools-mcp), BSD-3-Clause since 2026-12-14 (Apache-2.0 at the inspected commit), inspected at `b2f522c8ba0fd2e00a679159b4aa5243de5f1b78`.
- [Playwright MCP](https://github.com/microsoft/playwright-mcp), Apache-2.0, inspected at `f183dad4a52965583e3cc1d59b88cdc279e2e57d`.
- [CC Inspector](https://github.com/qq790git/cc-inspector), MIT, inspected at `ef5ef0ae033ee6a6ae496cf566fe5d91cf05aafd`.

They informed MCP tool design, CDP connection constraints, Cocos runtime discovery, bounded responses, and highlight behavior. Their license files remain in separate read-only reference clones and are not redistributed here because this repository contains independently written code.

## Agent-managed Chrome (`--allow-launch`)

`--allow-launch` lets the agent open and close the game itself. `cocos_open_page` takes only a loopback URL; the Chrome binary comes from `CHROME_PATH` or the platform default, and the profile is a fresh temp directory removed on exit. Without `--cdp-endpoint` (or `COCOS_CDP_ENDPOINT`) every launch picks a free port, so concurrent sessions each get their own Chrome. With an explicit endpoint (`127.0.0.1` or `localhost`, port 1024 or higher) the port is fixed. `cocos_close_page` only closes pages opened by this server, and the Chrome it started is killed with its last page or on shutdown. With an explicit endpoint, a Chrome already running there is reused and never killed; a port held by something else is an error. Not available with `--native-endpoint`.

```powershell
claude mcp add cocos-web-inspector -- npx -y cocos-web-inspector-mcp --allow-launch
```
