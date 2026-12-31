# Changelog

All notable changes are documented here.

## Unreleased

### Added

- `--auto-connect` attaches to a running Chrome with remote debugging enabled at `chrome://inspect/#remote-debugging`, reading its `DevToolsActivePort` file. `doctor --auto-connect` checks it. It attaches to your real profile with all its tabs and leaves JavaScript dialogs open for you; see the README for what stays filtered.

## 2.10.1

### Fixed

- `cocos_run_steps` passed a flow whose wait was cut short by `totalTimeoutMs`. A cut `sleep`, `advance_time`, `wait` with `ifPresent`, or `frame_profile` step now fails.
- `cocos_emulate_device` with only `{"reload": true}` applied default settings, replacing the user agent another CDP client had set on the page, such as `launch --device`. It now only reloads.

## 2.10.0

### Added

- `cocos_get_node_bounds` accepts `targets` (1 to 10 of `{uuid}` or `{path}`) to read several nodes in one call. Missing or ambiguous nodes are reported per item.

## 2.9.1

### Added

- Tools wait up to 5 s for the active scene, within their own timeout, before returning `SCENE_NOT_READY`, so calls made during boot or a scene switch no longer fail at once. Nothing is run twice.

### Changed

- The `sleep` step of `cocos_run_steps` accepts up to 30000 ms (was 2000), still cut at `totalTimeoutMs`.
- Tool descriptions say that `cocos_emulate_device {"reload": true}` reloads the page, and the console and network descriptions point to it where it is registered.

### Fixed

- Security: on native builds, a failed `adb input text` put the typed text, which may be a password, into the error returned by `cocos_type_text` and the `type` step. Error messages for failed `adb` commands no longer include the command line or its output.
- The `type` and `drag` steps of `cocos_run_steps` passed when nothing was typed or dragged. They now fail the step with the reason.
- On web builds, `cocos_run_steps` no longer hangs past its timeouts when the browser stops answering a request history or console read.

## 2.9.0

### Added

- `cocos_list_interactables` (web and native) lists the `Button`, `Toggle`, `EditBox`, and `Slider` nodes a tap can reach, with their label and viewport tap point, and counts the rejected ones by reason. An `EditBox` reports its placeholder only. `ScrollView`, `PageView`, and custom listeners are not covered.
- WebSocket capture on web builds: `cocos_network_requests` lists sockets with their frame count, and `cocos_network_request` with `includeBody` returns the last 50 frames, redacted. Sockets opened before the server attached are not seen.
- `cocos_run_steps` has a `wait_frame` step (web and native, needs `--allow-browser-data`) that waits for a WebSocket frame sent or received after the flow started, filtered by URL, direction, and text or regex on the redacted frame.
- `cocos_run_steps` has two new steps. `wait_for` waits until any or all of up to 5 node, property, or network conditions match. `wait_stable` waits until finite animations and tweens, scene loads, and, with `--allow-browser-data`, pending requests stay quiet for `quietMs`; it lists what it could not check, which includes running tweens on 3.7.4 and 3.8.3.
- `cocos_run_steps` takes `evidence: true` (web and native). A failed flow then also returns a screenshot, scene info, reachable interactables, an explanation of the failed node, and, with `--allow-browser-data`, failed or pending requests and recent WebSocket frames. Without the flag the result is unchanged.
- `--baseline-dir <path>` adds screenshot comparison (web and native): `cocos_save_baseline` stores a PNG of the canvas, screen, or one node, `cocos_compare_screenshot` and the `assert_screenshot` step of `cocos_run_steps` compare with it and return the differing pixels, their bounds, and a diff image. Masks by node or rectangle exclude changing regions and keep them out of the file.

### Fixed

- On native builds, WebSocket frames were cut to 2,000 characters before redaction, so a secret in a longer JSON frame could be returned unmasked. Frames are now redacted whole, then cut. A game already hooked by an older server keeps that hook until it restarts; its long frames show a placeholder.
- Masking JWTs no longer takes seconds on long text that repeats `eyJ`.

## 2.8.2

### Fixed

- On web builds, `cocos_network_requests`, `cocos_network_request`, and the `wait_network` step no longer lose a request once about 100 newer ones arrive. The server records the last 1000 requests per page from the moment it attaches, including pages and popups opened later. Requests from a non-loopback page to non-loopback URLs are not recorded; a navigation that leaves a loopback page, with its redirects, still is.
- `cocos_wait_for_property` and the `wait` and `wait_property` steps no longer sleep past their timeout when `intervalMs` is longer than the time left; they poll once more at the deadline.
- On native builds, a `wait_network` step no longer waits up to 60 s for an inspector that stops answering: each poll is limited to what is left of the step (at least 1 s), and the first read of the request list to the first `wait_network` step's timeout (at least 1 s, never above `totalTimeoutMs`). That read now counts against `totalTimeoutMs`.
- On native builds, `cocos_network_request` says when capture only started with that call, so earlier traffic, including failed requests, cannot be shown. Both network tool descriptions state that requests which failed before capture started cannot be recovered.

## 2.8.1

### Fixed

- `cocos_network_requests`, `cocos_network_request`, and the `wait_network` step no longer hang on a request that never gets a response or a body that never ends, and `wait_network` honors `timeoutMs` and `totalTimeoutMs` again. A pending request is listed with `status: null`. A body still unfinished after 5 s reads as `unavailable: BODY_PENDING`.
- On web builds, request ids follow the order requests were sent, not the order responses arrived. A `wait_network` step can match a request sent before the one an earlier step matched; no request matches twice.

## 2.8.0

### Changed

- `cocos_capture_node` and the `screenshot` step of `cocos_run_steps` return the picture as an MCP image content block instead of base64 inside JSON text, so the model sees it. The text block keeps the metadata (each `screenshot` step value adds `image`, its 1-based image block number), and a result carrying an image has no `structuredContent`. A capture that yields no bytes now reports `captured: false` with `EMPTY_CAPTURE`.

## 2.7.0

### Added

- `cocos_run_steps` has three more steps. `assert_no_errors` fails on console errors or uncaught exceptions logged since the flow started or the previous check (optional `ignore` regex; web only; needs `--allow-browser-data`). `advance_time` skips game time by scaling the clock up, waiting the matching real time, and restoring it. `frame_profile` samples frames and fails when a performance budget is exceeded.
- `cocos_frame_profile` accepts `budget` (`minFps`, `maxP95Ms`, `maxFrameMs`, `maxDrawCalls`, `maxSpikes`) and returns `budget: { passed, violations }`, so a CI-style check gets a verdict instead of numbers to compare.
- `cocos_find_node` accepts `text` (exact, trimmed) and `textContains` to find nodes by the visible string of their `Label` or `RichText`, read from the data field without running getters. The `click` step in `cocos_run_steps` accepts `text` instead of `uuid` or `path`: it clicks the one active node showing that text, ignores hidden duplicates such as a closed popup, and refuses two visible matches with `AMBIGUOUS_NODE`.
- `cocos_run_steps` has a `wait_network` step: wait until a request whose URL contains a string (optionally a method and exact status) completes after the flow started or the previous `wait_network`, then fail on a different status or a network failure. It replaces guessed `sleep` steps after actions that call a server. Needs `--allow-browser-data` (error `BROWSER_DATA_DISABLED` otherwise); URLs stay masked; works on web and native.
- `cocos_run_steps` gains `assert` (compare a property now, fail with expected and actual), `drag`, `set_property`, `screenshot` (top level, capped at 50 KB), and `repeat` (up to 10 sub-steps, up to 20 times, optionally until a property matches; no nesting). A failed flow also returns recent console errors when `--allow-browser-data` is on.
- `cocos_run_steps` has a `read` step that returns up to 10 node or component properties in one step, so an agent sees a whole game state without extra calls. A missing node reads as `null` with a `gone` reason.
- `cocos_wait_for_property` and the `wait_property` step accept `notEquals` and `matches` (regular expression on the string form) besides `equals`; provide exactly one. A missing node never matches. `wait_property` now returns the matched value.
- `cocos_run_steps` runs a short flow (click, type, key, wait until a node exists, is gone, active, or hidden, wait_property, sleep) in one call, stops at the first failure, and skips optional popups with `ifPresent`. It removes one agent round trip per action. Registered only with `--allow-runtime-mutation`; works on web and native.
- `--allow-recording` registers `cocos_start_recording` and `cocos_stop_recording`. Web recordings use Chromium screencast frames and `ffmpeg`; native Android recordings use `adb screenrecord`. Both return a local MP4 path under a server-controlled directory.
- `--log-file <path>` appends one JSON line per tool call (time, tool, masked arguments, duration, ok, error, response bytes) for debugging. Results are never logged.
- `launch --always-on-top` (macOS) pins the Chrome windows above other apps through yabai. It fails fast when yabai is missing or the platform is not macOS.
- `--allow-web-pages` registers `browser_list_pages` and `browser_page_snapshot` for bounded rendered text and semantic element inspection of explicitly selected attached HTTP(S) tabs, including remote HTTPS pages. The tools omit HTML, form values, cookies, and arbitrary evaluation, and mask secret-like text on a best-effort basis.

### Changed

- Tool errors now say how to fix the call. `Provide uuid or path` names the node as the target (`componentUuid` and `componentType` only pick a component on it). Wrong keys get a hint: `maxWidth` on `cocos_capture_node` points to `maxBytes`, `match` on `cocos_find_node` to `name` or `nameContains`, `componentType` on `cocos_set_property` to `componentUuid`; `cocos_storage` lists the valid `area` values. `cocos_set_property` says accessors and setters go through `cocos_call_method`, the `cocos_wait_for_property` `timeoutMs` error and description state the 30000 ms limit, and `SCENE_NOT_READY` suggests waiting and retrying.
- The lockfile updates `hono`, `@hono/node-server`, and `cross-spawn` to patched versions.
- A web tool call that the page never answers now fails after 45 s with `EVALUATE_TIMEOUT` instead of hanging. The error says whether the page main thread is blocked (debugger pause, busy loop) or responsive (hidden or throttled tab), and the server logs the same line to stderr.

## 2.6.0

### Added

- `--allow-launch` registers `cocos_open_page` and `cocos_close_page`, so an agent can open and close the game itself. The agent supplies only a loopback URL; the Chrome path, port, and a throwaway profile come from the server. Only pages and the Chrome the server opened are closed, and that Chrome exits with its last page or on shutdown.
- Without `--cdp-endpoint` or `COCOS_CDP_ENDPOINT`, each launch uses a free loopback port, so concurrent sessions never share a browser. An explicit endpoint keeps its fixed port and reuses a Chrome already running there.
- `cocos_emulate_device` accepts custom `latencyMs`, `downloadKbps`, and `uploadKbps` besides the `network` presets.

### Changed

- Connection errors name the working launch command, `npx --yes cocos-web-inspector-mcp launch <game-url>`.

## 2.5.0

### Added

- Cocos Creator 2.x support (verified on 2.4.15). Runtime info, scene tree, node lookup, components, properties, bounds, highlight, pause/resume/step, stats, time scale, node/transform/property mutation, `cocos_call_method`, `cocos_snapshot_subtree`, `cocos_observe_changes`, `cocos_get_selection`, `cocos_explain_click`, `cocos_explain_visibility`, `cocos_explain_layout`, listener, animation, asset, dynamic atlas, event trace, and frame profile reports all work on 2.x.
- `cocos_analyze_batches` reads the 3.x batcher and returns `UNSUPPORTED_ENGINE_VERSION` on 2.x.
- On 2.x, `_x` and `_N$x` backing fields are shown under their public accessor names (for example `interactable`, `layoutType`) without calling getters.

### Changed

- Engine detection accepts 2.x and 3.x; other versions report `Cocos Creator 2.x/3.x runtime not found`.
- The 2.x integration test needs a local Cocos 2.4.15 engine (`COCOS_2X_ENGINE`, or an installed Creator 2.4.15) because that engine is not redistributable; without it the test is reported as skipped.

### Fixed

- Tool calls accept unambiguous guessed keys (`level`/`type` as `types`, `activeOnly` as `active`, `value` as `equals`, `property`/`propertyPath` as `key`, `depth` as `maxDepth`) and say so in a note; other unknown keys get a per-tool hint.
- Passing both `uuid` and `path` uses the `uuid` and adds a note instead of failing.
- `cocos_wait_for_property` compares a string, number, or boolean of a different type by its string form (`"true"` matches `true`), and the `timeoutMs` error names the 30000 maximum.
- A `Comp.N` passed as a node `uuid` returns an error saying it is a component id; tool descriptions state that `Node.N`/`Comp.N` ids change on reload.
- Attaching skips `Browser.setDownloadBehavior` (`noDefaults`), and a CDP host that still rejects browser-context calls gets a hint to launch a dedicated Chromium.
- A `pageUrl` without query or fragment selects the one open page that differs only by them.
- `cocos_call_method` accepts any finite number as an argument; the shared `+-1000000` bound rejected bitmasks such as node layers (`1 << 25`).

## 2.4.0

### Added

- `cocos_explain_visibility`: reasons a node is not visible (inactive, disabled or transparent renderer, missing `spriteFrame`, zero opacity/scale/size, unrendered layer, off-screen, Mask clipping), plus a possibly-covered warning.
- `cocos_explain_layout`: what sets a node's size and position (Widget, parent Layout, Label/Sprite size modes, ancestor scale) and its viewport rectangle.
- `cocos_animation_report`: playing Animation states, Spine/DragonBones animations, and tween targets.
- `cocos_frame_profile`: frame time percentiles, spikes, worst frames, and draw call and triangle ranges over sampled frames.
- `cocos_event_trace` (debugger mode): per-event and per-node `emit` counts over a bounded window to find event storms.
- All five also work in native mode (verified on an Android emulator debug build). On native, `cocos_frame_profile` omits draw call and triangle ranges; `cocos_explain_visibility` reads the node layer through its public getter.

### Fixed

- Updated production dependencies (`zod`, `fast-uri`, `ip-address`, `qs`) so `npm audit` reports no vulnerabilities.

## 2.3.0

### Added

- `doctor --native` finds a native debug build's inspector port in logcat, runs `adb forward`, checks the Cocos scene, and prints the `claude mcp add` command.
- Native mode re-runs `adb forward` once when the inspector endpoint stops answering, so an adb server restart or a USB drop no longer needs a manual forward.
- Native mode registers `cocos_network_requests` and `cocos_network_request` with `--allow-browser-data`: hooks installed on the first call record XHR, `fetch`, and WebSocket traffic with frames, masked like web traffic.
- Native mode registers `cocos_storage` for `localStorage`; `session` and `cookies` report `available: false`.
- Native mode registers `cocos_capture_node`: it crops an adb screenshot to the node's bounds and encodes a PNG without new dependencies.

### Fixed

- Native network capture no longer replaces the game's XHR `onload`, `onerror`, `ontimeout`, and `onabort` handlers, which left `fetch` promises pending, and passes a WebSocket's CA file argument through.
- Native network capture masks credential headers as they enter the in-game ring, and request details stay under the response limit by dropping the oldest WebSocket frames.
- Native forward recovery ignores out-of-range ports in logcat and reconnects only to the port the endpoint names.

## 2.2.1

### Fixed

- Native builds: `cocos_asset_report` no longer marks every asset a scene renderer uses as `unused`; native assets keep their uuid behind an accessor, so the report now names them by their asset-cache key.
- Native builds: `cocos_asset_report` returns `textureBytes: null` with `unavailableMetrics.textureBytes: UNSUPPORTED_PUBLIC_API` instead of `0`, because native GFX textures expose no byte size to JavaScript.
- Native builds: `cocos_get_properties` on a node, and so `cocos_wait_for_property`, returns `name`, `active`, and `activeInHierarchy`, which native nodes keep behind accessors.

## 2.2.0

### Added

- `--native-endpoint` attaches to the V8 inspector of a Cocos native debug build (Android over `adb forward`) instead of Chromium. Graph inspection, reports, runtime mutation, and `cocos_call_method` work; `cocos_click_node`, `cocos_drag_node`, and `cocos_type_text` tap, swipe, and type through `adb shell input`; `cocos_console_messages` reads the app's `Cocos` logcat lines. Tools that need a browser page are not registered.

### Fixed

- `cocos_explain_click` hit-tests with the window id of the node's camera, so taps resolve on native builds, whose window id is 1.

## 2.1.0

### Added

- `cocos_type_text` (debugger mode): taps an EditBox and types with real keyboard input, so `text-changed` and editing events fire; `submit` presses Enter. Password boxes report `redacted`.
- `cocos_drag_node` (debugger mode): drags from a node's center by `dx`/`dy` with real pointer input, for ScrollView, PageView, and Slider.
- `cocos_analyze_batches` (debugger mode): captures one frame's 2D draw batches with the node that starts each and why the previous batch broke; `tintMs` overlays each batch's nodes on the canvas in its own color.
- `cocos_dynamic_atlas`: reports dynamic atlas pages, packed textures with position and owner node, fill, GPU bytes, and why visible sprites were not packed.
- `cocos_asset_report`: lists cached assets with refCount, bundle, texture GPU bytes, and used/dependency/builtin/unused status for leak hunting.
- `cocos_explain_click`: explains why a tap does or does not reach a node by replaying the engine's touch dispatch order, without dispatching.
- `cocos_listener_report`: reports timers, tweens, and global listeners that outlive their owner, including unowned callbacks grouped with counts for leak comparison.
- `cocos_set_time_scale` (debugger mode): scales each frame's delta time to speed up or slow down the game.
- Every single-node tool accepts `path` as an alternative to `uuid`; a path matching several nodes fails with `AMBIGUOUS_NODE` and the candidate UUIDs.
- `--allow-method-call` flag registering `cocos_call_method`: calls one public node or component method with JSON or live-object arguments and returns the serialized result or thrown error; private, secret-like, `constructor`, and `destroy` members are refused.
- `--allow-browser-data` flag registering `cocos_console_messages`, `cocos_network_requests`, `cocos_network_request`, and `cocos_storage`, with best-effort redaction of secret-like keys, auth and cookie headers, JWTs, bearer tokens, and all cookie values.
- `cocos_get_properties` returns `EditBox.string`, except for password boxes.

### Fixed

- `cocos_emulate_device` returns after the canvas resizes, so a click right after it no longer reports `OUTSIDE_VIEWPORT`.
- `cocos_click_node` no longer hangs under mobile touch emulation; it taps through CDP touch events instead of mouse events Chrome never acknowledges.

### Changed

- Supported range is Cocos Creator 3.7.4 through 3.8.8, the versions CI guards. 3.6.3 is no longer supported: its license forbids vendoring a build, so CI could not guard it, and the 2.0 tools never ran on it.

## 2.0.1

### Fixed

- `cocos_get_selection` skips layout-only containers and nodes at zero opacity. On a real game, an invisible full-screen popup blocker had swallowed every pick.
- `cocos_emulate_device` presets also set `navigator.platform`, so Cocos reports Android for Android presets instead of iOS (it treats a touch-enabled `MacIntel` platform as iPad).
- `doctor` no longer suggests `launch --port` with a privileged port.
- Release (minified) builds: component types read from the registered Cocos class name instead of the minified constructor name, which had turned every engine component into `e`. This broke `componentType` search and properties lookup, and made `cocos_get_selection` treat Buttons and Labels as layout-only.

## 2.0.0

### Added

- `launch` command: starts a local Chrome with loopback remote debugging, a dedicated profile, the game URL, and optional device emulation, then prints the `claude mcp add` command.
- `doctor` command: checks the CDP endpoint, port owner, localhost pages, Cocos detection, and active scene, with a fix for each failure.
- `cocos_emulate_device` (debugger mode): device presets or custom viewport, DPR, touch, user agent, orientation, CPU slowdown, and network throttling, with `reset`.
- `cocos_show_stats` (debugger mode): toggles the engine's FPS, draw-call, and triangle overlay.
- `cocos_get_selection`: Alt+click a node on the game canvas to select it; the tool returns the node, its path, and the hit stack. The game never receives the Alt+click.

### Breaking

- Requires Node.js 22 or later. Node.js 20 reached end of life in April 2026 and is no longer tested.

## 1.1.0

### Changed

- `cocos_get_properties` marks references to destroyed nodes and components as `{ "$type", "uuid", "destroyed": true }` instead of reporting them as live. It reads the `_objFlags` bit behind `isValid` without invoking the getter.

## 1.0.0

First stable release. Every Phase 7 release-readiness criterion in `ROADMAP.md` is met; the tool surface is unchanged from 0.1.9.

### Changed

- CI runs the live integration test against vendored Cocos Creator 3.7.4 and 3.8.3 fixtures in addition to 3.8.8.
- `fixture/build.sh` runs under Git Bash on Windows.

## 0.1.9

### Changed

- Releases publish with npm provenance and require reviewer approval of the `npm` environment; the repository is public.
- Package description covers both inspector and runtime debugger modes.

## 0.1.8

### Added

- `cocos_step_frame` advances a paused game by 1–60 fixed-delta frames through the public `cc.game.step`, then stays paused; registered only with `--allow-runtime-mutation`. Verified on Creator 3.6.3, 3.7.4, 3.8.3, and 3.8.8.

### Changed

- `cocos_click_node` is annotated destructive and open-world: game click handlers can call real servers or make irreversible changes.
- CI runs the full check on Node.js 24 in addition to 20 and 22.
- `cocos_runtime_diagnostics` returns `render.fps`, `frameTimeMs`, `drawCalls`, `triangles`, and `instances` from the counters Root and the GFX device update every frame, without enabling the profiler or invoking getters.
- Compatibility matrix lists Cocos Creator 3.6.3, 3.7.4, and 3.8.3 as manually verified with every tool; only 3.8.8 remains vendored in CI.

## 0.1.7

### Changed

- `cocos_capture_node` drops the arbitrary 1,024 px / 1,048,576 px cap; captures stay bounded by the visible viewport and the encoded response limit. Degenerate clips now report `INVALID_GEOMETRY` instead of `CAPTURE_LIMIT`.
- `cocos_capture_node` downscales through CDP (`scale` 0.75 → 0.25, JPEG) when quality steps alone exceed the response limit, so large or high-DPI viewports still capture; the result reports the applied `scale`.

### Fixed

- `cocos_get_properties` returns real Cocos 3.x node and component references as `{ $type, uuid, ... }` instead of `"[MaxDepth]"`; engine `uuid`/`children`/`name` are accessors, so references now read `_id`/`_children`/`_name`.
- Node property reads include `name`, `active`, and `activeInHierarchy`, so `cocos_wait_for_property` can wait on a node's `active` state.
- Asset references (`SpriteFrame`, ...) inside component properties collapse to `{ $type, name, uuid }` instead of dumping vertex/UV data.
- `cocos_snapshot_subtree` stops at a byte budget and returns the partial tree with `RESPONSE_LIMIT`, instead of an empty response on large scenes.
- Bounds of nodes inactive in hierarchy report `visible: false` with reason `INACTIVE`; capture and click refuse them instead of hitting whatever renders underneath.

## 0.1.6

### Added

- `cocos_get_properties` returns allowlisted display fields read without getters: `Label.string`, `RichText.string`, `Button.interactable`, `Toggle.isChecked`, and `Sprite.spriteFrame` name/UUID.
- `cocos_wait_for_property` polls one top-level property until it equals a primitive value or times out.
- `cocos_click_node` dispatches a real mouse click at a visible UI node's center; registered only with `--allow-runtime-mutation`.
- `cocos_capture_node` falls back to JPEG when the PNG exceeds the response limit.
- CDP connection retries `[::1]` when `127.0.0.1` refuses or returns 404, and hints at Chrome's built-in remote debugging toggle on 404.

### Fixed

- In-page errors now map to their stable codes (`NODE_NOT_FOUND`, `INVALID_MUTATION`, ...) instead of `CDP_UNAVAILABLE`.
- `maxDepth: 0` returns top-level primitives instead of `"[MaxDepth]"`.
- Node bounds project through the Canvas camera, so highlight, capture, and click stay aligned after the viewport aspect ratio changes.
- Duplicate-URL `MULTIPLE_PAGES` errors explain how to separate projects.

### Changed

- Vendored Cocos 3.8.8 fixtures rebuilt from the recreated fixture project with Sprite, Toggle, and RichText canaries.

## 0.1.5

### Fixed

- Publish from Node 24 so npm trusted publishing authenticates the release; 0.1.2 through 0.1.4 were tagged but never reached npm.
- Drop `--provenance`: sigstore verification requires a public source repository, and this repo is private.

## 0.1.4

### Fixed

- Preserve production fixture bytes and parse its UTF-8 BOM checksum manifest on Linux CI.

## 0.1.3

### Fixed

- Preserve the production fixture bytes so its SHA-256 handoff verifies after a Linux checkout.

## 0.1.2

### Added

- Bounded Cocos runtime inspection, discovery, diagnostics, visual bounds, and viewport-clipped node capture.
- Opt-in runtime debugger tools for node activation, transforms, public properties, pause, and resume.
- Stateless subtree snapshots for client-side comparison.

### Security

- Loopback-only CDP/page policy, strict tool schemas, bounded output, and startup-only mutation opt-in.

## 0.1.1

- Initial npm package metadata and MCP server version consistency.
