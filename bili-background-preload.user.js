// ==UserScript==
// @name         Bilibili 后台预加载 & 切回空格秒播
// @name:en      Bilibili Background Preload & Instant Space Play
// @namespace    https://github.com/Ouyang-Yu/bili-background-preload
// @version      1.1.0
// @description  中键后台打开 B 站视频时，绕过 visibilityState 与后台媒体延迟加载，嗅探播放器实际选中的 DASH 音视频流提前预拉取并保持暂停；切回标签页后无需点击播放器，直接按空格即可秒播。
// @description:en Preload Bilibili video/audio streams in background tabs (middle-click) while staying cleanly paused, and play immediately with Spacebar upon switching tabs.
// @author       Ouyang-Yu
// @license      MIT
// @homepageURL  https://github.com/Ouyang-Yu/bili-background-preload
// @supportURL   https://github.com/Ouyang-Yu/bili-background-preload/issues
// @updateURL    https://raw.githubusercontent.com/Ouyang-Yu/bili-background-preload/main/bili-background-preload.user.js
// @downloadURL  https://raw.githubusercontent.com/Ouyang-Yu/bili-background-preload/main/bili-background-preload.user.js
// @icon         https://www.bilibili.com/favicon.ico
// @match        https://www.bilibili.com/video/*
// @match        https://www.bilibili.com/bangumi/play/*
// @match        https://www.bilibili.com/list/*
// @match        https://www.bilibili.com/medialist/play/*
// @match        https://www.bilibili.com/festival/*
// @run-at       document-start
// @grant        none
// @noframes
// ==/UserScript==

(function () {
    'use strict';

    const LOG_PREFIX = '[BiliBGPreload]';
    const MAX_LOG_ENTRIES = 80;
    const startTs = Date.now();
    const bgLog = (window.__biliBgLog = Array.isArray(window.__biliBgLog) ? window.__biliBgLog : []);
    const log = (...args) => {
        const msg = args
            .map((a) => {
                if (typeof a === 'string') return a;
                if (a instanceof Error) return a.message;
                try {
                    return JSON.stringify(a);
                } catch (_) {
                    return String(a);
                }
            })
            .join(' ');
        bgLog.push(`[+${Date.now() - startTs}ms] ${msg}`);
        if (bgLog.length > MAX_LOG_ENTRIES) {
            bgLog.splice(0, bgLog.length - MAX_LOG_ENTRIES);
        }
        console.debug(LOG_PREFIX, ...args);
    };

    // =========================================================================
    // Constants
    // =========================================================================
    const VIDEO_PREFETCH_BYTES = 6 * 1024 * 1024; // 6 MB (covers init + sidx + first 2-3 segments)
    const AUDIO_PREFETCH_BYTES = 1 * 1024 * 1024; // 1 MB
    const HEADER_RANGE_THRESHOLD = 128 * 1024;    // 128 KB (< this is init/sidx header, not media chunk)
    const NATIVE_LOAD_GRACE_MS = 1200;            // fallback manifest prefetch grace window
    const CACHE_CLEANUP_DELAY_MS = 25 * 1000;
    const PENDING_PLAY_POLL_MS = 50;
    const PENDING_PLAY_TIMEOUT_MS = 5000;

    const PLAYURL_API_RE = /\/(?:x\/player\/(?:wbi\/)?playurl|pgc\/player\/web\/v2\/playurl|pugv\/player\/web\/playurl)/;
    const AUDIO_M4S_RE = /(?:-|_)(?:302\d{2}|30216|30232|30280|30250|30251)\.m4s/i;

    // =========================================================================
    // Module 1: Real Visibility Tracking & Spoofing (only when opened in background)
    // =========================================================================
    const realVisibilityStateDesc =
        Object.getOwnPropertyDescriptor(Document.prototype, 'visibilityState') ||
        Object.getOwnPropertyDescriptor(document, 'visibilityState');
    const realHiddenDesc =
        Object.getOwnPropertyDescriptor(Document.prototype, 'hidden') ||
        Object.getOwnPropertyDescriptor(document, 'hidden');
    const realWebkitVisibilityStateDesc =
        Object.getOwnPropertyDescriptor(Document.prototype, 'webkitVisibilityState') ||
        Object.getOwnPropertyDescriptor(document, 'webkitVisibilityState');
    const realWebkitHiddenDesc =
        Object.getOwnPropertyDescriptor(Document.prototype, 'webkitHidden') ||
        Object.getOwnPropertyDescriptor(document, 'webkitHidden');

    const realAddEventListener = EventTarget.prototype.addEventListener;
    const realRemoveEventListener = EventTarget.prototype.removeEventListener;
    const realFetch = typeof window.fetch === 'function' ? window.fetch.bind(window) : null;
    const realMediaPlay =
        typeof HTMLMediaElement !== 'undefined' && HTMLMediaElement.prototype
            ? HTMLMediaElement.prototype.play
            : null;

    function getRealHidden() {
        if (realHiddenDesc && typeof realHiddenDesc.get === 'function') {
            return !!realHiddenDesc.get.call(document);
        }
        if (realVisibilityStateDesc && typeof realVisibilityStateDesc.get === 'function') {
            return realVisibilityStateDesc.get.call(document) === 'hidden';
        }
        return false;
    }

    function getRealVisibilityState() {
        if (realVisibilityStateDesc && typeof realVisibilityStateDesc.get === 'function') {
            return realVisibilityStateDesc.get.call(document);
        }
        return getRealHidden() ? 'hidden' : 'visible';
    }

    const openedInBackground = getRealHidden();
    let hasEverBeenVisible = !openedInBackground;

    // Forward-declared state shared across modules
    let pendingUserPlay = false;
    let pendingPlayTimer = null;
    let pendingPlayDeadline = 0;
    let pendingPlayBoundVideo = null;
    let cacheCleanupTimer = null;
    let nativeM4sFetchSeen = false;
    let prefetchTriggered = false;
    let graceTimer = null;
    let latestDashManifest = null;
    const prefetchCache = new Map(); // m4s filename -> { status, bytes, totalSize, targetLimit, contentType, promise }

    function onFirstTabActivation() {
        log('tab became visible for the first time');
        tryFocusPlayerSoon();
        if (pendingUserPlay) {
            const video = getVideoElement();
            if (video && video.readyState >= 2) {
                triggerPlay(video);
            } else {
                startPendingPlayWatcher();
            }
        }
        if (!cacheCleanupTimer) {
            cacheCleanupTimer = window.setTimeout(() => {
                if (prefetchCache.size > 0) {
                    log('clearing prefetch cache:', prefetchCache.size, 'entries');
                    prefetchCache.clear();
                }
            }, CACHE_CLEANUP_DELAY_MS);
        }
    }

    if (openedInBackground) {
        log('opened in background tab (v1.1.0) — enabling visibility spoof, autoplay suppression, and sniff+prefetch');

        const defineDocProp = (prop, getValue) => {
            try {
                Object.defineProperty(document, prop, {
                    configurable: true,
                    enumerable: true,
                    get: getValue,
                });
            } catch (err) {
                log('failed to override document.' + prop, err);
            }
        };

        defineDocProp('hidden', () => (!hasEverBeenVisible ? false : getRealHidden()));
        defineDocProp('visibilityState', () => (!hasEverBeenVisible ? 'visible' : getRealVisibilityState()));
        defineDocProp('webkitHidden', () => {
            if (!hasEverBeenVisible) return false;
            if (realWebkitHiddenDesc && typeof realWebkitHiddenDesc.get === 'function') {
                return !!realWebkitHiddenDesc.get.call(document);
            }
            return getRealHidden();
        });
        defineDocProp('webkitVisibilityState', () => {
            if (!hasEverBeenVisible) return 'visible';
            if (realWebkitVisibilityStateDesc && typeof realWebkitVisibilityStateDesc.get === 'function') {
                return realWebkitVisibilityStateDesc.get.call(document);
            }
            return getRealVisibilityState();
        });

        const listenerMap = new WeakMap();
        const origDocAdd = document.addEventListener;
        const origDocRemove = document.removeEventListener;

        document.addEventListener = function (type, listener, options) {
            if (
                (type === 'visibilitychange' || type === 'webkitvisibilitychange') &&
                typeof listener === 'function'
            ) {
                let wrapped = listenerMap.get(listener);
                if (!wrapped) {
                    wrapped = function (event) {
                        if (!hasEverBeenVisible) return;
                        return listener.call(this, event);
                    };
                    listenerMap.set(listener, wrapped);
                }
                return origDocAdd.call(this, type, wrapped, options);
            }
            return origDocAdd.call(this, type, listener, options);
        };

        document.removeEventListener = function (type, listener, options) {
            if (
                (type === 'visibilitychange' || type === 'webkitvisibilitychange') &&
                typeof listener === 'function'
            ) {
                const wrapped = listenerMap.get(listener);
                if (wrapped) {
                    return origDocRemove.call(this, type, wrapped, options);
                }
            }
            return origDocRemove.call(this, type, listener, options);
        };

        const onRealVisibilityChange = () => {
            if (!hasEverBeenVisible && !getRealHidden()) {
                hasEverBeenVisible = true;
                realRemoveEventListener.call(document, 'visibilitychange', onRealVisibilityChange, true);
                onFirstTabActivation();
            }
        };
        realAddEventListener.call(document, 'visibilitychange', onRealVisibilityChange, true);

        // =====================================================================
        // Module 2: Clean Background Autoplay Suppression (No Audio Leak, No Forced Muting)
        // =====================================================================
        const wrapNanoObject = (nanoObj) => {
            if (!nanoObj || typeof nanoObj !== 'object') return nanoObj;
            if (nanoObj.__biliBgWrapped) return nanoObj;

            const patchCreatePlayer = (obj) => {
                if (!obj || typeof obj.createPlayer !== 'function' || obj.createPlayer.__biliBgWrapped) {
                    return;
                }
                const origCreatePlayer = obj.createPlayer;
                const wrappedCreatePlayer = function (primarySetting, theme) {
                    if (!hasEverBeenVisible && primarySetting && typeof primarySetting === 'object') {
                        primarySetting.autoplay = false;
                        log('forced primarySetting.autoplay = false for background load');
                    }
                    return origCreatePlayer.apply(this, arguments);
                };
                wrappedCreatePlayer.__biliBgWrapped = true;
                try {
                    obj.createPlayer = wrappedCreatePlayer;
                } catch (err) {
                    log('could not patch nano.createPlayer directly', err);
                }
            };

            patchCreatePlayer(nanoObj);
            if (!('createPlayer' in nanoObj) || typeof nanoObj.createPlayer !== 'function') {
                let cpVal = nanoObj.createPlayer;
                try {
                    Object.defineProperty(nanoObj, 'createPlayer', {
                        configurable: true,
                        enumerable: true,
                        get() {
                            return cpVal;
                        },
                        set(v) {
                            cpVal = v;
                            patchCreatePlayer(nanoObj);
                        },
                    });
                } catch (err) {
                    log('could not define setter on nano.createPlayer', err);
                }
            }
            try {
                Object.defineProperty(nanoObj, '__biliBgWrapped', { value: true, enumerable: false });
            } catch (_) {
                // ignore
            }
            return nanoObj;
        };

        try {
            let currentNano = window.nano;
            if (currentNano) {
                wrapNanoObject(currentNano);
            }
            const nanoDesc = Object.getOwnPropertyDescriptor(window, 'nano');
            if (!nanoDesc || nanoDesc.configurable) {
                Object.defineProperty(window, 'nano', {
                    configurable: true,
                    enumerable: true,
                    get() {
                        return currentNano;
                    },
                    set(val) {
                        currentNano = wrapNanoObject(val);
                    },
                });
            }
        } catch (err) {
            log('failed to install window.nano hook', err);
        }

        if (realMediaPlay) {
            HTMLMediaElement.prototype.play = function () {
                if (!hasEverBeenVisible) {
                    try {
                        this.pause();
                    } catch (_) {
                        // ignore
                    }
                    log('suppressed background media.play() cleanly');
                    return Promise.resolve();
                }
                return realMediaPlay.apply(this, arguments);
            };
        }

        realAddEventListener.call(
            document,
            'playing',
            (e) => {
                if (!hasEverBeenVisible && e.target && typeof e.target.pause === 'function') {
                    try {
                        e.target.pause();
                    } catch (_) {
                        // ignore
                    }
                    log('paused unexpected background playing event');
                }
            },
            true
        );

        // =====================================================================
        // Module 3: Sniff-and-Prefetch + In-Memory Range Interceptor (fetch & XHR)
        // =====================================================================
        const getM4sKey = (urlStr) => {
            if (!urlStr || typeof urlStr !== 'string') return null;
            try {
                const u = new URL(urlStr, location.href);
                const filename = u.pathname.split('/').pop() || '';
                if (/\.m4s(?:$|\?)/i.test(filename) || filename.includes('.m4s')) {
                    return filename;
                }
            } catch (_) {
                // ignore invalid URL
            }
            return null;
        };

        const isAudioM4sKey = (key) => !!key && AUDIO_M4S_RE.test(key);

        const parseByteRange = (rangeHeader) => {
            if (!rangeHeader || typeof rangeHeader !== 'string') return null;
            const m = rangeHeader.trim().match(/^bytes=(\d+)-(\d*)$/i);
            if (!m) return null;
            const start = parseInt(m[1], 10);
            if (!Number.isFinite(start) || start < 0) return null;
            if (m[2] === '') {
                return { start, end: Infinity };
            }
            const end = parseInt(m[2], 10);
            if (!Number.isFinite(end) || end < start) return null;
            return { start, end };
        };

        const parseContentRangeTotal = (contentRange) => {
            if (!contentRange || typeof contentRange !== 'string') return null;
            const m = contentRange.match(/bytes\s+\d+-\d+\/(\d+|\*)/i);
            if (!m || m[1] === '*') return null;
            const total = parseInt(m[1], 10);
            return Number.isFinite(total) ? total : null;
        };

        const getHeaderFromInit = (input, init, targetName) => {
            const lower = targetName.toLowerCase();
            const searchHeaders = (headers) => {
                if (!headers) return null;
                if (typeof Headers !== 'undefined' && headers instanceof Headers) {
                    return headers.get(targetName);
                }
                if (Array.isArray(headers)) {
                    for (const pair of headers) {
                        if (pair && pair.length >= 2 && String(pair[0]).toLowerCase() === lower) {
                            return String(pair[1]);
                        }
                    }
                    return null;
                }
                if (typeof headers === 'object') {
                    for (const key of Object.keys(headers)) {
                        if (key.toLowerCase() === lower) {
                            return headers[key] == null ? null : String(headers[key]);
                        }
                    }
                }
                return null;
            };

            if (init && init.headers) {
                const found = searchHeaders(init.headers);
                if (found !== null) return found;
            }
            if (input && typeof input === 'object' && input.headers) {
                return searchHeaders(input.headers);
            }
            return null;
        };

        const getRequestUrl = (input) => {
            if (typeof input === 'string') return input;
            if (input && typeof input.url === 'string') return input.url;
            if (input && typeof input.href === 'string') return input.href;
            return '';
        };

        const getPreferredQuality = () => {
            try {
                const raw = window.localStorage.getItem('bpx_player_profile');
                if (raw) {
                    const parsed = JSON.parse(raw);
                    const q = parsed && parsed.media && parsed.media.quality;
                    if (Number.isFinite(Number(q)) && Number(q) > 0) {
                        return Number(q);
                    }
                }
            } catch (_) {
                // ignore
            }
            try {
                const m = document.cookie.match(/(?:^|;\s*)CURRENT_QUALITY=(\d+)/);
                if (m) {
                    const q = parseInt(m[1], 10);
                    if (Number.isFinite(q) && q > 0) return q;
                }
            } catch (_) {
                // ignore
            }
            return 80;
        };

        const getPreferredCodecId = () => {
            try {
                const raw = window.localStorage.getItem('bpx_player_profile');
                if (raw) {
                    const parsed = JSON.parse(raw);
                    const codec = parsed && parsed.media && parsed.media.codec;
                    if (codec === 7 || codec === 12 || codec === 13) return codec;
                    if (codec === 1) return 7;
                    if (codec === 2) return 12;
                    if (codec === 3) return 13;
                }
            } catch (_) {
                // ignore
            }
            try {
                const prefer = window.localStorage.getItem('bilibili_player_codec_prefer_type');
                if (prefer === '1') return 7;
                if (prefer === '2') return 12;
                if (prefer === '3') return 13;
            } catch (_) {
                // ignore
            }
            if (typeof MediaSource !== 'undefined' && typeof MediaSource.isTypeSupported === 'function') {
                if (MediaSource.isTypeSupported('video/mp4; codecs="hev1.1.6.L120.90"')) return 12;
                if (MediaSource.isTypeSupported('video/mp4; codecs="av01.0.04M.08"')) return 13;
                if (MediaSource.isTypeSupported('video/mp4; codecs="avc1.640028"')) return 7;
            }
            return 7;
        };

        const selectVideoStream = (videos) => {
            if (!Array.isArray(videos) || videos.length === 0) return null;
            const preferredQn = getPreferredQuality();
            const preferredCodec = getPreferredCodecId();

            const ids = Array.from(
                new Set(videos.map((v) => Number(v.id)).filter((n) => Number.isFinite(n)))
            ).sort((a, b) => a - b);
            if (ids.length === 0) return videos[0];

            const candidates = ids.filter((id) => id <= preferredQn);
            const targetQn = candidates.length > 0 ? candidates[candidates.length - 1] : ids[0];
            const atQn = videos.filter((v) => Number(v.id) === targetQn);

            const codecMatch = atQn.find((v) => Number(v.codecid) === preferredCodec);
            return codecMatch || atQn[0] || videos[0];
        };

        const selectAudioStream = (audios) => {
            if (!Array.isArray(audios) || audios.length === 0) return null;
            const sorted = audios.slice().sort((a, b) => (Number(b.bandwidth) || 0) - (Number(a.bandwidth) || 0));
            return sorted[0];
        };

        const getStreamUrls = (stream) => {
            if (!stream || typeof stream !== 'object') return [];
            const urls = [];
            const base = stream.baseUrl || stream.base_url;
            if (base) urls.push(base);
            const backups = stream.backupUrl || stream.backup_url;
            if (Array.isArray(backups)) {
                for (const b of backups) {
                    if (b && !urls.includes(b)) urls.push(b);
                }
            }
            return urls;
        };

        const prefetchByUrl = (urlsOrUrl, byteLimit, label, contentTypeHint) => {
            if (!realFetch) return;
            const urls = Array.isArray(urlsOrUrl) ? urlsOrUrl.filter(Boolean) : urlsOrUrl ? [urlsOrUrl] : [];
            if (urls.length === 0) return;

            const key = getM4sKey(urls[0]);
            if (!key || prefetchCache.has(key)) return;

            const entry = {
                status: 'loading',
                bytes: null,
                totalSize: null,
                targetLimit: byteLimit,
                contentType: contentTypeHint || 'application/octet-stream',
                promise: null,
            };
            prefetchCache.set(key, entry);

            const rangeHeader = `bytes=0-${byteLimit - 1}`;
            log(`starting prefetch ${label} (${key}) range=${rangeHeader}`);
            entry.promise = (async () => {
                for (const url of urls) {
                    try {
                        const resp = await realFetch(url, {
                            mode: 'cors',
                            credentials: 'omit',
                            headers: { Range: rangeHeader },
                        });
                        if (!resp || (resp.status !== 206 && resp.status !== 200)) {
                            continue;
                        }
                        const buf = await resp.arrayBuffer();
                        entry.bytes = new Uint8Array(buf);
                        entry.totalSize = parseContentRangeTotal(resp.headers.get('content-range'));
                        if (entry.totalSize === null && resp.status === 200) {
                            entry.totalSize = entry.bytes.byteLength;
                        }
                        entry.contentType = resp.headers.get('content-type') || entry.contentType;
                        entry.status = 'ready';
                        log(
                            `prefetched ${label} (${key}): ${(entry.bytes.byteLength / 1024).toFixed(1)} KB` +
                                (entry.totalSize ? ` / ${(entry.totalSize / 1024 / 1024).toFixed(2)} MB` : '')
                        );
                        return entry;
                    } catch (err) {
                        log(`prefetch ${label} attempt failed for ${url}:`, err);
                    }
                }
                entry.status = 'failed';
                log(`prefetch ${label} (${key}) FAILED`);
                return entry;
            })();
        };

        const sniffAndTrackM4s = (url, key, range) => {
            if (!openedInBackground || hasEverBeenVisible || !range) return;
            if (Number.isFinite(range.end) && range.end >= HEADER_RANGE_THRESHOLD) {
                nativeM4sFetchSeen = true;
                return;
            }
            // Small init/sidx header request — do NOT mark nativeM4sFetchSeen.
            // Immediately prefetch the exact stream URL Bilibili already selected.
            const isAudio = isAudioM4sKey(key);
            prefetchByUrl(
                [url],
                isAudio ? AUDIO_PREFETCH_BYTES : VIDEO_PREFETCH_BYTES,
                isAudio ? 'sniff-audio' : 'sniff-video'
            );
        };

        const maybeStartPrefetch = (dash) => {
            if (!openedInBackground || hasEverBeenVisible || prefetchTriggered) return;
            if (!dash || (!Array.isArray(dash.video) && !Array.isArray(dash.audio))) return;
            latestDashManifest = dash;

            if (graceTimer !== null) return;
            graceTimer = window.setTimeout(() => {
                graceTimer = null;
                if (hasEverBeenVisible || prefetchTriggered || nativeM4sFetchSeen) {
                    if (nativeM4sFetchSeen) {
                        log('native media .m4s fetch already active; skipping fallback manifest prefetch');
                    }
                    return;
                }
                if (prefetchCache.size > 0) {
                    log('sniff prefetch already triggered; skipping fallback manifest prefetch');
                    return;
                }
                const targetDash = latestDashManifest;
                if (!targetDash) return;
                prefetchTriggered = true;

                const videoStream = selectVideoStream(targetDash.video);
                const audioStream = selectAudioStream(targetDash.audio);
                if (videoStream) {
                    prefetchByUrl(
                        getStreamUrls(videoStream),
                        VIDEO_PREFETCH_BYTES,
                        `fallback-video(qn=${videoStream.id},codec=${videoStream.codecid})`,
                        videoStream.mimeType || videoStream.mime_type
                    );
                }
                if (audioStream) {
                    prefetchByUrl(
                        getStreamUrls(audioStream),
                        AUDIO_PREFETCH_BYTES,
                        `fallback-audio(id=${audioStream.id})`,
                        audioStream.mimeType || audioStream.mime_type
                    );
                }
            }, NATIVE_LOAD_GRACE_MS);
        };

        const extractDashFromJson = (json) => {
            if (!json || typeof json !== 'object') return null;
            return (
                (json.data && json.data.dash) ||
                (json.result && json.result.video_info && json.result.video_info.dash) ||
                null
            );
        };

        const inspectPlayinfo = (pi) => {
            const dash = extractDashFromJson(pi);
            if (dash) maybeStartPrefetch(dash);
        };

        try {
            let playinfoVal = window.__playinfo__;
            if (playinfoVal) inspectPlayinfo(playinfoVal);
            const piDesc = Object.getOwnPropertyDescriptor(window, '__playinfo__');
            if (!piDesc || piDesc.configurable) {
                Object.defineProperty(window, '__playinfo__', {
                    configurable: true,
                    enumerable: true,
                    get() {
                        return playinfoVal;
                    },
                    set(val) {
                        playinfoVal = val;
                        inspectPlayinfo(val);
                    },
                });
            }
        } catch (err) {
            log('failed to hook window.__playinfo__', err);
        }

        realAddEventListener.call(document, 'DOMContentLoaded', () => {
            if (window.__playinfo__) inspectPlayinfo(window.__playinfo__);
        });

        const buildCachedResponse = (entry, range) => {
            const slice = entry.bytes.slice(range.start, range.end + 1);
            const totalStr = entry.totalSize !== null ? String(entry.totalSize) : '*';
            const headers = new Headers({
                'Content-Type': entry.contentType || 'application/octet-stream',
                'Content-Range': `bytes ${range.start}-${range.end}/${totalStr}`,
                'Content-Length': String(slice.byteLength),
            });
            return new Response(slice, {
                status: 206,
                statusText: 'Partial Content',
                headers,
            });
        };

        const canServeRange = (entry, range) => {
            if (!entry || entry.status !== 'ready' || !entry.bytes) return false;
            if (!range || !Number.isFinite(range.start) || !Number.isFinite(range.end)) return false;
            return range.start >= 0 && range.end >= range.start && range.end < entry.bytes.byteLength;
        };

        const isMediaChunkRange = (range) =>
            !!range && Number.isFinite(range.end) && range.end >= HEADER_RANGE_THRESHOLD;

        const scheduleDelivery = (fn) => {
            if (typeof queueMicrotask === 'function') {
                queueMicrotask(fn);
            } else {
                window.setTimeout(fn, 0);
            }
        };

        // Intercept window.fetch
        if (realFetch) {
            window.fetch = function (input, init) {
                const url = getRequestUrl(input);

                if (url && PLAYURL_API_RE.test(url)) {
                    const p = realFetch(input, init);
                    p.then((resp) => {
                        if (!resp || !resp.ok || typeof resp.clone !== 'function') return;
                        resp.clone()
                            .json()
                            .then((json) => {
                                const dash = extractDashFromJson(json);
                                if (dash) maybeStartPrefetch(dash);
                            })
                            .catch(() => {});
                    }).catch(() => {});
                    return p;
                }

                const key = getM4sKey(url);
                if (key) {
                    const rangeHeader = getHeaderFromInit(input, init, 'Range');
                    const range = parseByteRange(rangeHeader);
                    const existed = prefetchCache.has(key);
                    sniffAndTrackM4s(url, key, range);
                    const entry = prefetchCache.get(key);
                    if (entry && range && Number.isFinite(range.end)) {
                        if (canServeRange(entry, range)) {
                            log(`fetch HIT ${key} [${range.start}-${range.end}]`);
                            return Promise.resolve(buildCachedResponse(entry, range));
                        }
                        const shouldWait =
                            entry.status === 'loading' &&
                            entry.promise &&
                            range.end < entry.targetLimit &&
                            (isMediaChunkRange(range) || existed);
                        if (shouldWait && isMediaChunkRange(range)) {
                            const signal = (init && init.signal) || (input && input.signal) || null;
                            if (!signal || !signal.aborted) {
                                return entry.promise.then(() => {
                                    if (signal && signal.aborted) {
                                        const abortErr = new Error('The operation was aborted.');
                                        abortErr.name = 'AbortError';
                                        throw abortErr;
                                    }
                                    if (canServeRange(entry, range)) {
                                        log(`fetch WAIT-HIT ${key} [${range.start}-${range.end}]`);
                                        return buildCachedResponse(entry, range);
                                    }
                                    return realFetch(input, init);
                                });
                            }
                        }
                    }
                }

                return realFetch(input, init);
            };
        }

        // Intercept XMLHttpRequest
        if (typeof XMLHttpRequest !== 'undefined' && XMLHttpRequest.prototype) {
            const origOpen = XMLHttpRequest.prototype.open;
            const origSetRequestHeader = XMLHttpRequest.prototype.setRequestHeader;
            const origSend = XMLHttpRequest.prototype.send;
            const origAbort = XMLHttpRequest.prototype.abort;
            const xhrMeta = new WeakMap();

            const deliverXhrSlice = (xhr, meta, entry, range) => {
                if (meta.aborted) return;
                const sliceBuf = entry.bytes.slice(range.start, range.end + 1).buffer;
                const totalStr = entry.totalSize !== null ? String(entry.totalSize) : '*';
                const contentType = entry.contentType || 'application/octet-stream';
                const contentRange = `bytes ${range.start}-${range.end}/${totalStr}`;
                const contentLength = String(sliceBuf.byteLength);
                const respHeaders = {
                    'content-type': contentType,
                    'content-range': contentRange,
                    'content-length': contentLength,
                };
                try {
                    Object.defineProperties(xhr, {
                        readyState: { configurable: true, get: () => 4 },
                        status: { configurable: true, get: () => 206 },
                        statusText: { configurable: true, get: () => 'Partial Content' },
                        response: { configurable: true, get: () => sliceBuf },
                        responseURL: { configurable: true, get: () => meta.url },
                    });
                    xhr.getResponseHeader = (name) =>
                        respHeaders[String(name || '').toLowerCase()] || null;
                    xhr.getAllResponseHeaders = () =>
                        Object.entries(respHeaders)
                            .map(([k, v]) => `${k}: ${v}`)
                            .join('\r\n') + '\r\n';
                    xhr.dispatchEvent(new Event('readystatechange'));
                    xhr.dispatchEvent(
                        new ProgressEvent('progress', {
                            lengthComputable: true,
                            loaded: sliceBuf.byteLength,
                            total: sliceBuf.byteLength,
                        })
                    );
                    xhr.dispatchEvent(
                        new ProgressEvent('load', {
                            lengthComputable: true,
                            loaded: sliceBuf.byteLength,
                            total: sliceBuf.byteLength,
                        })
                    );
                    xhr.dispatchEvent(
                        new ProgressEvent('loadend', {
                            lengthComputable: true,
                            loaded: sliceBuf.byteLength,
                            total: sliceBuf.byteLength,
                        })
                    );
                } catch (err) {
                    log('xhr mock delivery error, falling back', err);
                    if (!meta.aborted) {
                        origSend.apply(xhr);
                    }
                }
            };

            XMLHttpRequest.prototype.open = function (method, url) {
                xhrMeta.set(this, {
                    method: String(method || '').toUpperCase(),
                    url: String(url || ''),
                    range: null,
                    aborted: false,
                });
                return origOpen.apply(this, arguments);
            };

            XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
                const meta = xhrMeta.get(this);
                if (meta && String(name || '').toLowerCase() === 'range') {
                    meta.range = String(value || '');
                }
                return origSetRequestHeader.apply(this, arguments);
            };

            XMLHttpRequest.prototype.abort = function () {
                const meta = xhrMeta.get(this);
                if (meta) meta.aborted = true;
                return origAbort.apply(this, arguments);
            };

            XMLHttpRequest.prototype.send = function () {
                const meta = xhrMeta.get(this);
                if (meta && meta.url) {
                    if (PLAYURL_API_RE.test(meta.url)) {
                        this.addEventListener('load', function () {
                            try {
                                let json = null;
                                if (this.responseType === 'json' && this.response) {
                                    json = this.response;
                                } else if (
                                    (this.responseType === '' || this.responseType === 'text') &&
                                    this.responseText
                                ) {
                                    json = JSON.parse(this.responseText);
                                }
                                const dash = extractDashFromJson(json);
                                if (dash) maybeStartPrefetch(dash);
                            } catch (_) {
                                // ignore parse errors
                            }
                        });
                    }

                    if (meta.method === 'GET' && meta.range && this.responseType === 'arraybuffer') {
                        const key = getM4sKey(meta.url);
                        if (key) {
                            const range = parseByteRange(meta.range);
                            // Sniff tiny init/sidx XHRs to prefetch the exact stream URL Bilibili picked.
                            // Never block tiny init/sidx requests behind the multi-MB prefetch!
                            sniffAndTrackM4s(meta.url, key, range);
                            const entry = prefetchCache.get(key);
                            if (entry && range && Number.isFinite(range.end)) {
                                if (canServeRange(entry, range)) {
                                    log(`xhr HIT ${key} [${range.start}-${range.end}]`);
                                    const xhr = this;
                                    scheduleDelivery(() => deliverXhrSlice(xhr, meta, entry, range));
                                    return;
                                }
                                if (
                                    entry.status === 'loading' &&
                                    entry.promise &&
                                    range.end < entry.targetLimit &&
                                    isMediaChunkRange(range)
                                ) {
                                    const xhr = this;
                                    entry.promise.then(() => {
                                        if (meta.aborted) return;
                                        if (canServeRange(entry, range)) {
                                            log(`xhr WAIT-HIT ${key} [${range.start}-${range.end}]`);
                                            deliverXhrSlice(xhr, meta, entry, range);
                                        } else {
                                            origSend.apply(xhr);
                                        }
                                    });
                                    return;
                                }
                            }
                        }
                    }
                }

                return origSend.apply(this, arguments);
            };
        }
    }

    // =========================================================================
    // Module 4: Instant Spacebar Play/Pause + Pending-Play Queue
    // =========================================================================
    function getDeepActiveElement() {
        let el = document.activeElement;
        while (el && el.shadowRoot && el.shadowRoot.activeElement) {
            el = el.shadowRoot.activeElement;
        }
        return el;
    }

    function isEditableElement(el) {
        if (!el || el.nodeType !== 1) return false;
        const tag = (el.tagName || '').toUpperCase();
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
        if (el.isContentEditable) return true;
        if (typeof el.getAttribute === 'function') {
            const role = (el.getAttribute('role') || '').toLowerCase();
            if (role === 'textbox' || role === 'searchbox' || role === 'combobox') return true;
            const ce = el.getAttribute('contenteditable');
            if (ce === '' || ce === 'true') return true;
        }
        return false;
    }

    function isEditableTarget(e) {
        if (e && typeof e.composedPath === 'function') {
            for (const node of e.composedPath()) {
                if (isEditableElement(node)) return true;
            }
        }
        if (isEditableElement(e && e.target)) return true;
        if (isEditableElement(getDeepActiveElement())) return true;
        return false;
    }

    function getPlayerContainer() {
        return document.querySelector('.bpx-player-container') || document.querySelector('#bilibili-player');
    }

    function getVideoElement() {
        return document.querySelector(
            '.bpx-player-video-wrap video, .bpx-player-video-wrap bwp-video, #bilibili-player video'
        );
    }

    function focusPlayer() {
        const active = getDeepActiveElement();
        if (active && active !== document.body && active !== document.documentElement) {
            return;
        }
        const target =
            document.querySelector('.bpx-player-container') ||
            document.querySelector('.bpx-player-video-area');
        if (!target || typeof target.focus !== 'function') return;
        const curTabIndex = target.getAttribute ? target.getAttribute('tabindex') : null;
        if (curTabIndex === null && (target.tabIndex === undefined || target.tabIndex < 0)) {
            target.tabIndex = -1;
        }
        try {
            target.focus({ preventScroll: true });
        } catch (_) {
            try {
                target.focus();
            } catch (__) {
                // ignore
            }
        }
    }

    function tryFocusPlayerSoon() {
        focusPlayer();
        window.setTimeout(focusPlayer, 150);
    }

    function clearPendingPlayWatcher() {
        pendingUserPlay = false;
        if (pendingPlayTimer !== null) {
            window.clearInterval(pendingPlayTimer);
            pendingPlayTimer = null;
        }
        if (pendingPlayBoundVideo) {
            try {
                pendingPlayBoundVideo.removeEventListener('canplay', onPendingVideoReady);
                pendingPlayBoundVideo.removeEventListener('loadeddata', onPendingVideoReady);
            } catch (_) {
                // ignore
            }
            pendingPlayBoundVideo = null;
        }
    }

    function triggerPlay(video) {
        clearPendingPlayWatcher();
        if (window.player && typeof window.player.play === 'function') {
            try {
                const res = window.player.play();
                if (res && typeof res.catch === 'function') res.catch(() => {});
                return;
            } catch (err) {
                log('window.player.play() failed, falling back', err);
            }
        }
        if (video && typeof video.play === 'function') {
            try {
                const res = video.play();
                if (res && typeof res.catch === 'function') res.catch(() => {});
                return;
            } catch (err) {
                log('video.play() failed, falling back', err);
            }
        }
        const btn = document.querySelector('.bpx-player-ctrl-play');
        if (btn && typeof btn.click === 'function') {
            btn.click();
        }
    }

    function triggerPause(video) {
        if (window.player && typeof window.player.pause === 'function') {
            try {
                window.player.pause();
                return;
            } catch (err) {
                log('window.player.pause() failed, falling back', err);
            }
        }
        if (video && typeof video.pause === 'function') {
            try {
                video.pause();
                return;
            } catch (err) {
                log('video.pause() failed, falling back', err);
            }
        }
        const btn = document.querySelector('.bpx-player-ctrl-play');
        if (btn && typeof btn.click === 'function') {
            btn.click();
        }
    }

    function onPendingVideoReady() {
        if (!pendingUserPlay) {
            clearPendingPlayWatcher();
            return;
        }
        const video = getVideoElement();
        if (video && video.readyState >= 2) {
            log('pending Space play executing now (readyState=' + video.readyState + ')');
            triggerPlay(video);
            focusPlayer();
        }
    }

    function startPendingPlayWatcher() {
        pendingPlayDeadline = Date.now() + PENDING_PLAY_TIMEOUT_MS;
        const bindVideoEvents = () => {
            const v = getVideoElement();
            if (v && v !== pendingPlayBoundVideo) {
                if (pendingPlayBoundVideo) {
                    try {
                        pendingPlayBoundVideo.removeEventListener('canplay', onPendingVideoReady);
                        pendingPlayBoundVideo.removeEventListener('loadeddata', onPendingVideoReady);
                    } catch (_) {
                        // ignore
                    }
                }
                pendingPlayBoundVideo = v;
                try {
                    v.addEventListener('canplay', onPendingVideoReady);
                    v.addEventListener('loadeddata', onPendingVideoReady);
                } catch (_) {
                    // ignore
                }
            }
            return v;
        };

        bindVideoEvents();
        if (pendingPlayTimer !== null) return;

        pendingPlayTimer = window.setInterval(() => {
            if (!pendingUserPlay || Date.now() > pendingPlayDeadline) {
                clearPendingPlayWatcher();
                return;
            }
            const v = bindVideoEvents();
            if (v && v.readyState >= 2) {
                log('pending Space play triggered by poll (readyState=' + v.readyState + ')');
                triggerPlay(v);
                focusPlayer();
            }
        }, PENDING_PLAY_POLL_MS);
    }

    function onKeyDown(e) {
        if (
            (e.code !== 'Space' && e.key !== ' ') ||
            e.ctrlKey ||
            e.metaKey ||
            e.altKey ||
            e.shiftKey
        ) {
            return;
        }
        if (isEditableTarget(e)) return;

        const active = getDeepActiveElement();
        const playerContainer = getPlayerContainer();
        if (active && active.nodeType === 1) {
            const tag = (active.tagName || '').toUpperCase();
            const isOutsideInteractive =
                (tag === 'A' || tag === 'BUTTON' || tag === 'SUMMARY') &&
                !(playerContainer && typeof playerContainer.contains === 'function' && playerContainer.contains(active));
            if (isOutsideInteractive) return;
        }

        const video = getVideoElement();

        if (!video || video.readyState < 2) {
            e.preventDefault();
            e.stopImmediatePropagation();
            if (!e.repeat) {
                pendingUserPlay = true;
                log('queued pending Space play (video not ready yet)');
                startPendingPlayWatcher();
            }
            return;
        }

        if (video.paused) {
            e.preventDefault();
            e.stopImmediatePropagation();
            if (!e.repeat) {
                triggerPlay(video);
                focusPlayer();
            }
            return;
        }

        if (playerContainer && typeof playerContainer.contains === 'function' && playerContainer.contains(active)) {
            return;
        }

        e.preventDefault();
        e.stopImmediatePropagation();
        if (!e.repeat) {
            triggerPause(video);
        }
    }

    realAddEventListener.call(window, 'keydown', onKeyDown, true);
})();
