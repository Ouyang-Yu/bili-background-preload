'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const scriptPath = path.join(__dirname, '..', 'bili-background-preload.user.js');
const code = fs.readFileSync(scriptPath, 'utf8');

function createEventTarget() {
    const map = new Map();
    return {
        addEventListener(type, fn, opts) {
            if (!map.has(type)) map.set(type, []);
            map.get(type).push({ fn, capture: opts === true || !!(opts && opts.capture) });
        },
        removeEventListener(type, fn) {
            if (!map.has(type)) return;
            map.set(type, map.get(type).filter((x) => x.fn !== fn));
        },
        dispatchEvent(ev, ctxThis) {
            ev.target = ev.target || ctxThis || this;
            const all = (map.get(ev.type) || []).slice();
            const list = all.filter((x) => x.capture).concat(all.filter((x) => !x.capture));
            let stopped = false;
            ev.stopImmediatePropagation = () => { stopped = true; };
            for (const item of list) {
                if (stopped) break;
                item.fn.call(ctxThis || this, ev);
            }
        },
    };
}

class MockEvent {
    constructor(type, init = {}) {
        this.type = type;
        this.defaultPrevented = false;
        this.cancelable = true;
        Object.assign(this, init);
    }
    preventDefault() { this.defaultPrevented = true; }
    stopImmediatePropagation() {}
}

class MockProgressEvent extends MockEvent {}

function makeEnv({ initialHidden, videoEl, playerContainer, activeEl, delayPrefetchMs = 0 }) {
    let realHidden = initialHidden;
    let realVisibilityState = initialHidden ? 'hidden' : 'visible';

    const docTarget = createEventTarget();
    const winTarget = createEventTarget();

    function EventTarget() {}
    EventTarget.prototype.addEventListener = function (type, fn, opts) {
        if (this && this.nodeType === 9) return docTarget.addEventListener(type, fn, opts);
        return winTarget.addEventListener(type, fn, opts);
    };
    EventTarget.prototype.removeEventListener = function (type, fn) {
        if (this && this.nodeType === 9) return docTarget.removeEventListener(type, fn);
        return winTarget.removeEventListener(type, fn);
    };

    function Document() {}
    Object.defineProperty(Document.prototype, 'hidden', { configurable: true, get() { return realHidden; } });
    Object.defineProperty(Document.prototype, 'visibilityState', { configurable: true, get() { return realVisibilityState; } });
    Object.defineProperty(Document.prototype, 'webkitHidden', { configurable: true, get() { return realHidden; } });
    Object.defineProperty(Document.prototype, 'webkitVisibilityState', { configurable: true, get() { return realVisibilityState; } });

    const bodyEl = { tagName: 'BODY', nodeType: 1 };
    const doc = Object.create(Document.prototype);
    doc.nodeType = 9;
    doc.body = bodyEl;
    doc.documentElement = { tagName: 'HTML', nodeType: 1 };
    doc.activeElement = activeEl || bodyEl;
    doc.cookie = '';
    doc.addEventListener = docTarget.addEventListener.bind(docTarget);
    doc.removeEventListener = docTarget.removeEventListener.bind(docTarget);
    doc.dispatchEvent = (ev) => docTarget.dispatchEvent(ev, doc);
    doc.querySelector = (sel) => {
        if (sel.includes('video')) return videoEl || null;
        if (sel.includes('bpx-player-container') || sel.includes('#bilibili-player')) return playerContainer || null;
        return null;
    };

    const htmlMediaPlayCalls = [];
    function HTMLMediaElement() {}
    HTMLMediaElement.prototype.play = function () {
        htmlMediaPlayCalls.push(this);
        this.paused = false;
        return Promise.resolve();
    };
    HTMLMediaElement.prototype.pause = function () { this.paused = true; };

    let nextTimerId = 1;
    const timeouts = new Map();
    const intervals = new Map();

    const fakeSize = 400 * 1024;
    const fakeBytes = new Uint8Array(fakeSize);
    for (let i = 0; i < fakeSize; i++) fakeBytes[i] = i % 251;

    const fetchCalls = [];
    const realFetchFn = async (input, init) => {
        const url = typeof input === 'string' ? input : input.url;
        const headers = init && init.headers ? init.headers : {};
        const range = headers.Range || headers.range || null;
        fetchCalls.push({ url, range });
        if (delayPrefetchMs > 0) {
            await new Promise((r) => setTimeout(r, delayPrefetchMs));
        }
        const m = range && range.match(/bytes=(\d+)-(\d+)/);
        const start = m ? parseInt(m[1], 10) : 0;
        const end = m ? Math.min(parseInt(m[2], 10), fakeSize - 1) : fakeSize - 1;
        const slice = fakeBytes.slice(start, end + 1);
        return new Response(slice, {
            status: 206,
            headers: {
                'content-type': 'video/mp4',
                'content-range': `bytes ${start}-${end}/${fakeSize * 10}`,
                'content-length': String(slice.byteLength),
            },
        });
    };

    const xhrOrigSendCalls = [];
    function XMLHttpRequest() {
        this.responseType = '';
        this.responseText = '';
        this.response = null;
        this._t = createEventTarget();
    }
    XMLHttpRequest.prototype.addEventListener = function (t, fn, o) { return this._t.addEventListener(t, fn, o); };
    XMLHttpRequest.prototype.removeEventListener = function (t, fn) { return this._t.removeEventListener(t, fn); };
    XMLHttpRequest.prototype.dispatchEvent = function (ev) { return this._t.dispatchEvent(ev, this); };
    XMLHttpRequest.prototype.open = function (method, url) { this._url = url; };
    XMLHttpRequest.prototype.setRequestHeader = function (k, v) { if (k.toLowerCase() === 'range') this._range = v; };
    XMLHttpRequest.prototype.abort = function () {};
    XMLHttpRequest.prototype.send = function () { xhrOrigSendCalls.push({ url: this._url, range: this._range }); };

    const win = {
        location: { href: 'https://www.bilibili.com/video/BV1test/' },
        document: doc,
        EventTarget,
        Document,
        HTMLMediaElement,
        XMLHttpRequest,
        Headers,
        Response,
        URL,
        MediaSource: { isTypeSupported: (t) => t.includes('avc1') },
        Event: MockEvent,
        ProgressEvent: MockProgressEvent,
        WeakMap, Map, Set, Promise, Object, Array, Number, String, RegExp, Date, Error, JSON, parseInt,
        queueMicrotask,
        localStorage: { getItem: () => null },
        console: { debug() {}, log() {}, warn() {}, error() {} },
        fetch: realFetchFn,
        addEventListener: winTarget.addEventListener.bind(winTarget),
        removeEventListener: winTarget.removeEventListener.bind(winTarget),
        dispatchEvent: (ev) => winTarget.dispatchEvent(ev, win),
        setTimeout: (fn, ms) => { const id = nextTimerId++; timeouts.set(id, { fn, ms }); return id; },
        clearTimeout: (id) => timeouts.delete(id),
        setInterval: (fn, ms) => { const id = nextTimerId++; intervals.set(id, { fn, ms }); return id; },
        clearInterval: (id) => intervals.delete(id),
    };
    win.window = win;

    const triggerRealVisibilityChange = (hidden) => {
        realHidden = hidden;
        realVisibilityState = hidden ? 'hidden' : 'visible';
        docTarget.dispatchEvent(new MockEvent('visibilitychange'), doc);
    };

    const ctx = vm.createContext(win);
    vm.runInContext(code, ctx, { filename: scriptPath });
    return { win, doc, winTarget, fetchCalls, fakeBytes, fakeSize, htmlMediaPlayCalls, xhrOrigSendCalls, triggerRealVisibilityChange };
}

(async () => {
    // Suite 1: Background tab sniff+prefetch, non-blocking init, XHR WAIT-HIT/HIT, out-of-range fallback, visibility restore
    {
        const env = makeEnv({ initialHidden: true, delayPrefetchMs: 40 });
        assert.strictEqual(env.doc.hidden, false);
        assert.strictEqual(env.doc.visibilityState, 'visible');

        let biliVisCalls = 0;
        env.doc.addEventListener('visibilitychange', () => { biliVisCalls++; });
        env.triggerRealVisibilityChange(true);
        assert.strictEqual(biliVisCalls, 0);

        const setting = { aid: 1, autoplay: true };
        env.win.nano = { createPlayer(s) { return s; } };
        env.win.nano.createPlayer(setting);
        assert.strictEqual(setting.autoplay, false);

        const v = Object.create(env.win.HTMLMediaElement.prototype);
        v.paused = false;
        v.muted = false;
        await v.play();
        assert.strictEqual(v.paused, true);
        assert.strictEqual(v.muted, false);
        assert.strictEqual(env.htmlMediaPlayCalls.length, 0);

        const initVideoXhr = new env.win.XMLHttpRequest();
        initVideoXhr.responseType = 'arraybuffer';
        initVideoXhr.open('GET', 'https://cdn1.bilivideo.com/upgcxcode/137649199_da2-1-100027.m4s?e=1', true);
        initVideoXhr.setRequestHeader('Range', 'bytes=0-900');
        initVideoXhr.send();
        assert.strictEqual(env.xhrOrigSendCalls.length, 1, 'tiny init XHR must pass through immediately');
        assert.strictEqual(env.fetchCalls.length, 1, 'init XHR must trigger sniff-video prefetch');
        assert.strictEqual(env.fetchCalls[0].range, `bytes=0-${6 * 1024 * 1024 - 1}`, 'video prefetch must be 6MB');

        const initAudioXhr = new env.win.XMLHttpRequest();
        initAudioXhr.responseType = 'arraybuffer';
        initAudioXhr.open('GET', 'https://cdn1.bilivideo.com/upgcxcode/137649199_da2-1-30280.m4s?e=1', true);
        initAudioXhr.setRequestHeader('Range', 'bytes=0-800');
        initAudioXhr.send();
        assert.strictEqual(env.xhrOrigSendCalls.length, 2, 'tiny audio init XHR must pass through immediately');
        assert.strictEqual(env.fetchCalls.length, 2, 'audio init XHR must trigger sniff-audio prefetch');
        assert.strictEqual(env.fetchCalls[1].range, `bytes=0-${1 * 1024 * 1024 - 1}`, 'audio prefetch must be 1MB');

        const waitXhr = new env.win.XMLHttpRequest();
        waitXhr.responseType = 'arraybuffer';
        let waitLoaded = false;
        waitXhr.addEventListener('load', () => { waitLoaded = true; });
        waitXhr.open('GET', 'https://cdn2.bilivideo.com/upgcxcode/137649199_da2-1-100027.m4s?e=2', true);
        waitXhr.setRequestHeader('Range', 'bytes=2000-200000');
        waitXhr.send();
        await new Promise((r) => setTimeout(r, 80));
        assert.strictEqual(waitLoaded, true, 'in-flight media chunk XHR should WAIT-HIT');
        assert.strictEqual(waitXhr.status, 206);
        assert.deepStrictEqual(new Uint8Array(waitXhr.response), env.fakeBytes.slice(2000, 200001));
        assert.strictEqual(env.xhrOrigSendCalls.length, 2, 'WAIT-HIT must NOT call origSend');

        const hitXhr = new env.win.XMLHttpRequest();
        hitXhr.responseType = 'arraybuffer';
        let hitLoaded = false;
        hitXhr.addEventListener('load', () => { hitLoaded = true; });
        hitXhr.open('GET', 'https://cdn3.bilivideo.com/upgcxcode/137649199_da2-1-30280.m4s?e=3', true);
        hitXhr.setRequestHeader('Range', 'bytes=100-150000');
        hitXhr.send();
        await new Promise((r) => setTimeout(r, 10));
        assert.strictEqual(hitLoaded, true, 'completed prefetch should serve XHR HIT immediately');
        assert.strictEqual(hitXhr.status, 206);
        assert.deepStrictEqual(new Uint8Array(hitXhr.response), env.fakeBytes.slice(100, 150001));
        assert.strictEqual(env.xhrOrigSendCalls.length, 2, 'HIT must NOT call origSend');

        const missXhr = new env.win.XMLHttpRequest();
        missXhr.responseType = 'arraybuffer';
        missXhr.open('GET', 'https://cdn3.bilivideo.com/upgcxcode/137649199_da2-1-100027.m4s?e=3', true);
        missXhr.setRequestHeader('Range', `bytes=${env.fakeSize + 10}-${env.fakeSize + 200000}`);
        missXhr.send();
        assert.strictEqual(env.xhrOrigSendCalls.length, 3, 'out-of-range XHR must fall back to origSend');

        const logText = env.win.__biliBgLog.join('\n');
        assert.ok(logText.includes('sniff-video'), 'log should contain sniff-video');
        assert.ok(logText.includes('sniff-audio'), 'log should contain sniff-audio');
        assert.ok(logText.includes('xhr WAIT-HIT'), 'log should contain xhr WAIT-HIT');
        assert.ok(logText.includes('xhr HIT'), 'log should contain xhr HIT');

        env.triggerRealVisibilityChange(false);
        assert.strictEqual(biliVisCalls, 1);
        env.triggerRealVisibilityChange(true);
        assert.strictEqual(env.doc.hidden, true);
        await v.play();
        assert.strictEqual(env.htmlMediaPlayCalls.length, 1);
    }

    // Suite 2: Foreground tab non-interference
    {
        const env = makeEnv({ initialHidden: false });
        env.triggerRealVisibilityChange(true);
        assert.strictEqual(env.doc.hidden, true);
        const s = { autoplay: true };
        env.win.nano = { createPlayer(x) { return x; } };
        env.win.nano.createPlayer(s);
        assert.strictEqual(s.autoplay, true);
    }

    // Suite 3: Spacebar play/pause, input ignore, native 2x preservation, pending-play queue
    {
        const et = createEventTarget();
        const video = {
            readyState: 3,
            paused: true,
            playCalls: 0,
            pauseCalls: 0,
            play() { this.playCalls++; this.paused = false; return Promise.resolve(); },
            pause() { this.pauseCalls++; this.paused = true; },
            addEventListener: et.addEventListener.bind(et),
            removeEventListener: et.removeEventListener.bind(et),
            dispatchEvent: et.dispatchEvent.bind(et),
        };
        const pc = {
            focused: false,
            contains(el) { return el === this; },
            focus() { this.focused = true; },
            getAttribute() { return null; },
        };
        const env = makeEnv({ initialHidden: false, videoEl: video, playerContainer: pc });

        const e1 = new MockEvent('keydown', { code: 'Space', key: ' ' });
        env.winTarget.dispatchEvent(e1);
        assert.strictEqual(e1.defaultPrevented, true);
        assert.strictEqual(video.playCalls, 1);
        assert.strictEqual(pc.focused, true);

        env.doc.activeElement = pc;
        const e2 = new MockEvent('keydown', { code: 'Space', key: ' ' });
        env.winTarget.dispatchEvent(e2);
        assert.strictEqual(e2.defaultPrevented, false);
        assert.strictEqual(video.pauseCalls, 0);

        env.doc.activeElement = env.doc.body;
        const e3 = new MockEvent('keydown', { code: 'Space', key: ' ' });
        env.winTarget.dispatchEvent(e3);
        assert.strictEqual(e3.defaultPrevented, true);
        assert.strictEqual(video.pauseCalls, 1);

        const inp = { tagName: 'INPUT', nodeType: 1 };
        env.doc.activeElement = inp;
        video.paused = true;
        const e4 = new MockEvent('keydown', { code: 'Space', key: ' ', target: inp });
        env.winTarget.dispatchEvent(e4);
        assert.strictEqual(e4.defaultPrevented, false);
        assert.strictEqual(video.playCalls, 1);

        env.doc.activeElement = env.doc.body;
        video.readyState = 0;
        video.paused = true;
        const e5 = new MockEvent('keydown', { code: 'Space', key: ' ' });
        env.winTarget.dispatchEvent(e5);
        assert.strictEqual(e5.defaultPrevented, true);
        video.readyState = 3;
        video.dispatchEvent(new MockEvent('canplay'));
        assert.strictEqual(video.playCalls, 2);
    }

    console.log('ALL USERSCRIPT TESTS PASSED');
})().catch((err) => {
    console.error('TEST FAILED:', err);
    process.exit(1);
});
