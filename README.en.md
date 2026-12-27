[简体中文](./README.md) | English

# Bilibili Background Preload & Instant Space Play

![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)
![Version](https://img.shields.io/badge/version-1.1.0-00a1d6.svg)
![Userscript](https://img.shields.io/badge/userscript-Tampermonkey%20%7C%20Violentmonkey-green.svg)

Fixes the annoying delay when you **middle-click Bilibili videos to open them in background tabs** on Chromium browsers (Chrome, Edge, Arc) — no more switching over to a black loading screen (`你感兴趣的视频都在B站`).

The userscript prefetches the exact DASH video/audio segments in the background while keeping the player **cleanly paused** (no audio leaks, no forced muting). Once you switch to the tab, press **Space** immediately to play — no need to click inside the player first.

---

## One-Click Install

Install [Tampermonkey](https://www.tampermonkey.net/) or [Violentmonkey](https://violentmonkey.github.io/), then click the link below (auto-update supported):

> **[Install bili-background-preload.user.js](https://raw.githubusercontent.com/Ouyang-Yu/bili-background-preload/main/bili-background-preload.user.js)**

Or install manually by copying [`bili-background-preload.user.js`](./bili-background-preload.user.js) into a new userscript in your script manager.

---

## Features

- **Exact Stream Sniff & Prefetch (Zero Quality Mismatch)**: Runs at `document-start` and temporarily spoofs initial foreground visibility to bypass Bilibili's `audioOnlyStartup`. It sniffs the player's own small `init`/`sidx` requests to grab the exact quality/codec `.m4s` URLs selected for your account, then prefetches the first **6 MB of video + 1 MB of audio** into memory (with CDN-mirror-agnostic matching and `playurl` manifest fallback).
- **Zero-Latency XHR / fetch Range Interceptor**: Serves matching `.m4s` `Range` requests straight from memory as `206 Partial Content`. If you switch tabs while a prefetch is still in flight, media chunk requests coalesce via `WAIT-HIT` instead of issuing duplicate cold requests.
- **Clean Background Pause (No Audio Leak, No Forced Muting)**: Sets `primarySetting.autoplay = false` on `window.nano.createPlayer`, and guards `HTMLMediaElement.prototype.play()` to resolve cleanly instead of rejecting with `NotAllowedError` (which would otherwise cause Bilibili to mute and retry).
- **Instant Global Spacebar Play/Pause**: Capture-phase Spacebar handler starts playback and focuses the player when paused; queues a pending play if the video isn't quite ready (`readyState < 2`) and fires on `canplay`; ignores editable inputs (comments, danmaku, search); and yields to Bilibili's native handler when playing inside the player (preserving **hold-Space 2x/3x speed**).
- **Automatic Restore & Memory Cleanup**: Restores real visibility state immediately upon the first real tab activation, and clears cached prefetch buffers **25 seconds later**.

---

## How It Works

```mermaid
flowchart LR
    A["Middle-click video into background tab"] --> B["Capture real visibility APIs at document-start"]
    B --> C["Spoof visibilityState = visible"]
    C --> D["Force autoplay = false in nano.createPlayer"]
    C --> E["Sniff init/sidx .m4s URLs"]
    E --> F["Prefetch 6MB video / 1MB audio via fetch"]
    F --> G["Tab activated: restore real visibility state"]
    G --> H["Serve cached Range slices as 206 via XHR/fetch"]
    H --> I["Press Space immediately to play"]
```

### Why two layers?

1. **Bilibili frontend throttling**: When `document.visibilityState === 'hidden'`, Bilibili skips early player script injection and enables `audioOnlyStartup` (skipping the video track).
2. **Chromium background media deferral**: Even with visibility spoofed, Chromium background tabs often stop after fetching tiny `init` + `sidx` headers (`readyState: 1`, `buffered: []`), waiting until tab switch to download the first real media segment (often 1s+). Because regular `fetch()` still runs freely in background tabs, the script pre-fills an in-memory buffer ahead of time.

---

## Recommended Browser Settings

Prevent your browser from sleeping/freezing background Bilibili tabs:

- **Chrome**: `chrome://settings/performance` → "Always keep these sites active" → add `[*.]bilibili.com`
- **Edge**: `edge://settings/system` → "Never put these sites to sleep" → add `bilibili.com`
- **Arc**: Exclude `bilibili.com` from background sleep/archiving settings

---

## Supported URLs

- `https://www.bilibili.com/video/*`
- `https://www.bilibili.com/bangumi/play/*`
- `https://www.bilibili.com/list/*`
- `https://www.bilibili.com/medialist/play/*`
- `https://www.bilibili.com/festival/*`

---

## Diagnostics & Tests

### Inspecting logs

Filter DevTools Console by `[BiliBGPreload]`, or inspect the in-memory ring buffer directly:

```js
window.__biliBgLog
```

Expected entries on a hit include `sniff-video`, `sniff-audio`, `prefetched ...`, and `xhr HIT` / `xhr WAIT-HIT`.

### Running unit tests

Zero-dependency Node.js VM tests cover sniff+prefetch, non-blocking `init`, `WAIT-HIT` / `HIT` / out-of-range fallback, visibility restoration, foreground non-interference, and Spacebar handling:

```bash
node --check bili-background-preload.user.js
node tests/userscript.test.js
```

---

## FAQ

**Does this speed up normal left-click (foreground) video opens?**  
No. It exploits the idle window between opening a tab in the background and switching to it. Foreground tabs stay completely untouched aside from the global Spacebar handler.

**Will cached video chunks leak memory?**  
No. Each background-opened tab caches at most 6 MB of video and 1 MB of audio, and clears the cache 25 seconds after first tab activation.

**Does hold-Space for 2x/3x playback speed still work?**  
Yes. When the video is playing and focus is inside the player container, the script lets Bilibili's native keyboard handler take over.

**Why `@grant none`?**  
The script must patch `window.nano`, `fetch`, `XMLHttpRequest`, and `document.visibilityState` directly in the page's main world. Using `@grant none` keeps it minimal, fast, and easy to audit.

---

## License

Released under the [MIT License](./LICENSE). Issues and PRs are welcome!
