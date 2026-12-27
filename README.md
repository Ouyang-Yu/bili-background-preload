简体中文 | [English](./README.en.md)

# Bilibili 后台预加载 & 切回空格秒播

![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)
![Version](https://img.shields.io/badge/version-1.1.0-00a1d6.svg)
![Userscript](https://img.shields.io/badge/userscript-Tampermonkey%20%7C%20Violentmonkey-green.svg)

解决在 Chrome / Edge / Arc 等 Chromium 浏览器中**中键后台打开 B 站视频**后，切过去仍停留在「你感兴趣的视频都在B站」黑屏加载好一会儿的痛点。

脚本会在后台**提前预拉取**播放器实际选中的 DASH 首段音视频流并保持**干净暂停**（不偷跑出声、不强行静音），切回标签页后无需先点击播放器，**直接按空格键即可立刻播放**。

---

## 一键安装

确保浏览器已安装 [Tampermonkey](https://www.tampermonkey.net/) 或 [Violentmonkey](https://violentmonkey.github.io/) 扩展，然后点击下方链接即可安装（后续支持自动更新）：

> **[点击安装 bili-background-preload.user.js](https://raw.githubusercontent.com/Ouyang-Yu/bili-background-preload/main/bili-background-preload.user.js)**

也可以手动安装：打开脚本管理器 → 添加新脚本 → 复制粘贴 [`bili-background-preload.user.js`](./bili-background-preload.user.js) 全文 → 保存。

---

## 核心特性

- **后台精准预加载（零清晰度错配）**：在 `document-start` 注入，伪装初始前台状态绕过 B 站 `audioOnlyStartup`；嗅探播放器自己发出的 `init`/`sidx` 请求，用它实际选中的清晰度/编码 URL 提前把**视频前 6 MB + 音频前 1 MB** 拉进内存（支持跨 CDN 镜像匹配与 `playurl` 兜底）。
- **XHR / fetch 零延迟切片返回**：拦截 `XMLHttpRequest` 和 `fetch` 的 `.m4s` `Range` 请求，命中缓存时直接以 `206 Partial Content` 秒回；如果切回瞬间预拉取刚下了一半，自动执行 `WAIT-HIT` 等待合并返回，避免重复发冷请求。
- **后台干净暂停（不偷跑、不静音）**：在 `nano.createPlayer` 处设置 `autoplay = false`，并兜底拦截后台 `video.play()`（返回 `Promise.resolve()` 而不是抛 `NotAllowedError`，避免触发 B 站自动静音重试逻辑）。
- **切回直接空格秒播**：捕获阶段监听空格键——视频暂停时直接开播并聚焦播放器；刚切过来尚未就绪（`readyState < 2`）时自动排队，等 `canplay` 一触发立刻开播；输入评论/弹幕/搜索时完全忽略；播放中且焦点已在播放器内时完全放行，保留 B 站原生**长按空格倍速**功能。
- **自动还原 & 自动释放内存**：首次真正切回标签页后立即撤销可见性伪装、恢复浏览器真实状态；25 秒后自动清空内存预拉取缓存，不影响后续站内跳转和内存占用。

---

## 工作原理

```mermaid
flowchart LR
    A["中键后台打开视频"] --> B["document-start 记录真实状态"]
    B --> C["伪装 visibilityState = visible"]
    C --> D["nano.createPlayer 设为 autoplay = false"]
    C --> E["嗅探 init/sidx 的精确 .m4s URL"]
    E --> F["后台 fetch 预拉取 视频 6MB / 音频 1MB"]
    F --> G["切回标签页：撤销伪装并恢复真实状态"]
    G --> H["XHR / fetch 命中内存缓存秒回 206"]
    H --> I["无需点击播放器，按空格立即播放"]
```

### 为什么需要同时处理两层限制？

1. **B 站前端限制**：检测到 `document.visibilityState === 'hidden'` 时会跳过提前注入播放器脚本，并触发 `audioOnlyStartup` 只拉音频不拉视频轨。
2. **Chromium 后台媒体限制**：即使伪装了 `visibilityState`，后台标签页在拉完几百字节的 `init` 和 `sidx` 后，播放器往往仍会停在 `readyState: 1`、`buffered: []`，直到切回前台才发起真正的第 1 段媒体分片请求（实测通常耗时 1 秒以上）。本脚本利用普通 `fetch()` 在后台不被冻结的特性，趁后台等待时间先把首段流拉入内存。

---

## 推荐配合的浏览器设置

为防止浏览器把后台标签页直接休眠/冻结导致预加载中断，建议将 `bilibili.com` 加入常驻白名单：

- **Chrome**：打开 `chrome://settings/performance` →「始终保持这些网站处于活动状态」→ 添加 `[*.]bilibili.com`
- **Edge**：打开 `edge://settings/system` →「绝不使这些站点进入睡眠状态」→ 添加 `bilibili.com`
- **Arc**：在设置中排除 `bilibili.com` 的后台归档/节能休眠

---

## 支持的页面

- `https://www.bilibili.com/video/*`（普通视频）
- `https://www.bilibili.com/bangumi/play/*`（番剧 / 影视）
- `https://www.bilibili.com/list/*`（播单 / 稍后再看列表）
- `https://www.bilibili.com/medialist/play/*`（收藏夹播放页）
- `https://www.bilibili.com/festival/*`（活动专题页）

---

## 调试与本地测试

### 查看运行日志

打开目标视频页的 DevTools Console，可过滤 `[BiliBGPreload]` 或直接查看内存环形日志：

```js
window.__biliBgLog
```

正常命中时会看到 `sniff-video`、`sniff-audio`、`prefetched ...`、`xhr HIT` / `xhr WAIT-HIT` 等记录。

### 运行单元测试

仓库内置零依赖 Node.js VM 单元测试（覆盖后台嗅探预拉取、非阻塞 `init`、`WAIT-HIT` / `HIT` / 越界透传、可见性恢复、前台不干扰及空格键全场景）：

```bash
node --check bili-background-preload.user.js
node tests/userscript.test.js
```

---

## 常见问题

**Q：直接左键前台点开视频会更快吗？**  
A：不会。脚本加速的是利用“中键后台打开到切过去之间”的空闲时间提前拉流；前台直接点开时没有这段提前窗口，脚本也不会干扰前台的自动播放与加载流程（仅保留全局空格键控制）。

**Q：内存缓存会一直占用吗？**  
A：不会。每个后台标签页最多预拉取视频 6 MB + 音频 1 MB，并在首次切回标签页 **25 秒后**自动清空缓存。

**Q：影响 B 站原生长按空格 2x/3x 倍速吗？**  
A：不影响。当视频处于播放状态且焦点已在播放器容器内时，脚本完全放行给 B 站原生键盘处理器。

**Q：为什么没有使用 `@grant` 权限？**  
A：脚本需要直接在页面主世界劫持 `window.nano`、`fetch`、`XMLHttpRequest` 和 `document.visibilityState`，使用 `@grant none` 体积更小、零沙箱通信开销、安全性更透明。

---

## 开源协议

基于 [MIT License](./LICENSE) 开源。欢迎提交 Issue 与 PR！
