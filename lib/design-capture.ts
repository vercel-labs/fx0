// @ts-expect-error Node strip-types tests require the source extension.
import { CAPTURE_LIBRARY_MS, CAPTURE_REPLY, CAPTURE_REQUEST, CAPTURE_TAB_MS, MAX_CAPTURE_BYTES, MAX_CAPTURE_TILES } from './capture-protocol.ts'
// @ts-expect-error Node strip-types tests require the source extension.
import { FAST_HTML_TO_IMAGE } from './vendor/fast-html-to-image.ts'

// The frame side of the screenshot protocol (lib/capture-protocol.ts). The capture library
// runs inside the design's own frame, under the CSP that gives the design no network, so
// it cannot fetch anything the design names either: the photo shows what the screen shows.
// The design's scripts share that realm and can tamper with their own photo; that only
// misleads the model about its own work, and /api/capture still checks the bytes.
// Note: preserveStylesheets stays off because raw-style.js replaces <canvas> with <img>,
// breaking tag selectors like `canvas { position: absolute; inset: 0 }` and pushing content
// off-screen. With __fx0RafPause, the standard pipeline already runs in ~20-25 ms.

function captureHandler(readyToken: string): string {
  // Encodes at once: canvas.toBlob waits for an idle moment a busy page never has. WebP is
  // about half the bytes of a JPEG at the same quality; a browser that cannot write WebP
  // (Safari) returns PNG for it and gets JPEG instead.
  return `(() => {
  const token = ${JSON.stringify(readyToken)}, maxBytes = ${MAX_CAPTURE_BYTES}, maxTiles = ${MAX_CAPTURE_TILES};
  let type = null, lastCssEpoch = (globalThis.__fx0CssEpoch | 0), prewarmed = false;
  const decodeBase64 = (b64) => {
    if (typeof Uint8Array.fromBase64 === "function") return Uint8Array.fromBase64(b64);
    const binary = atob(b64), bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  };
  const encode = (canvas, quality) => {
    if (!type) {
      const probe = document.createElement("canvas");
      probe.width = probe.height = 1;
      type = probe.toDataURL("image/webp").startsWith("data:image/webp") ? "image/webp" : "image/jpeg";
    }
    const url = canvas.toDataURL(type, quality);
    return new Blob([decodeBase64(url.slice(url.indexOf(",") + 1))], { type });
  };
  const encodeAll = (parts, quality, stopOver) => {
    const blobs = [];
    let sum = 0;
    for (const part of parts) {
      const blob = encode(part, quality);
      blobs.push(blob);
      sum += blob.size;
      if (stopOver && sum > maxBytes) return { blobs, sum, exceeded: true };
    }
    return { blobs, sum, exceeded: sum > maxBytes };
  };
  const total = (blobs) => blobs.reduce((sum, blob) => sum + blob.size, 0);
  const viewHeight = () => Math.max(1, innerHeight || document.documentElement.clientHeight || 1);
  // A remainder under 15% of a viewport joins the last tile instead of becoming its own.
  const slack = () => Math.round(viewHeight() * 0.15);
  // The page, cut into viewport-high tiles from the top.
  const tiles = (page) => {
    const height = viewHeight(), count = Math.min(maxTiles, Math.max(1, Math.ceil((page.height - slack()) / height)));
    if (count === 1 && page.height <= height + slack()) return [page];
    return Array.from({ length: count }, (_, i) => {
      const tile = document.createElement("canvas");
      tile.width = page.width;
      tile.height = i === count - 1 ? Math.min(page.height - i * height, height + slack()) : height;
      tile.getContext("2d").drawImage(page, 0, i * height, page.width, tile.height, 0, 0, page.width, tile.height);
      return tile;
    });
  };
  const schedulePrewarm = () => {
    if (prewarmed || typeof FastHtmlToImage === "undefined" || typeof FastHtmlToImage.prewarm !== "function") return;
    prewarmed = true;
    const run = () => { try { FastHtmlToImage.prewarm(); } catch {} };
    if (typeof requestIdleCallback === "function") requestIdleCallback(run, { timeout: 2000 });
    else setTimeout(run, 200);
  };
  if (typeof FastHtmlToImage !== "undefined") schedulePrewarm();
  const ensureRuntime = (source) => {
    if (typeof FastHtmlToImage !== "undefined") return true;
    if (typeof source !== "string" || !source) return false;
    const script = document.createElement("script");
    script.textContent = source;
    (document.head || document.documentElement).append(script);
    script.remove();
    return typeof FastHtmlToImage !== "undefined";
  };
  addEventListener("message", async (event) => {
    if (event.source !== parent || event.data?.type !== "capture" || typeof event.data.cid !== "string") return;
    const { cid, full, runtime } = event.data;
    const reply = (data) => parent.postMessage({ type: "captured", token, cid, ...data }, "*");
    const controller = new AbortController();
    const budgetTimer = setTimeout(() => controller.abort(new Error("capture timeout")), ${CAPTURE_LIBRARY_MS});
    const pauseRaf = typeof globalThis.__fx0RafPause === "function" ? globalThis.__fx0RafPause : null;
    try {
      if (!ensureRuntime(runtime)) return reply({ error: "capture-failed" });
      const t0 = performance.now();
      await Promise.race([
        document.fonts.ready,
        new Promise((_, reject) => controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true })),
      ]);
      const t1 = performance.now();
      const vh = viewHeight(), vw = Math.max(1, innerWidth || document.documentElement.clientWidth || 1);
      const options = {
        pixelRatio: 1,
        backgroundColor: "#ffffff",
        timeoutMs: Math.max(100, ${CAPTURE_LIBRARY_MS} - (t1 - t0)),
        abortSignal: controller.signal,
        prefetch: false,
        disableIframeBridge: true,
        downscaleImages: true,
      };
      // A full page is the document from its top, as tall as its content (which can overflow
      // an html{height:100%} box) but no taller than the tiles can carry.
      const root = document.documentElement, pageHeight = Math.max(root.scrollHeight, document.body?.scrollHeight ?? 0, vh);
      const region = full
        ? { x: 0, y: root.getBoundingClientRect().top, width: vw, height: Math.min(pageHeight, maxTiles * vh + slack()) }
        : { x: 0, y: 0, width: vw, height: vh };
      // Hot updates edit CSSOM declarations without changing the style element. Only append/remove
      // a dummy <style> when preview-update actually mutated a CSSStyleSheet, so repeated captures
      // without stylesheet edits retain fast-html-to-image's caches.
      const cssEpoch = globalThis.__fx0CssEpoch | 0;
      if (cssEpoch !== lastCssEpoch) {
        lastCssEpoch = cssEpoch;
        const invalidation = document.createElement("style");
        document.head.append(invalidation);
        invalidation.remove();
      }
      if (pauseRaf) pauseRaf(true);
      let page;
      try {
        page = await (await FastHtmlToImage.captureRegion(region, options)).toCanvas();
      } finally {
        if (pauseRaf) pauseRaf(false);
      }
      const t2 = performance.now();
      const parts = full ? tiles(page) : [page];
      const initialQuality = (!type || type === "image/webp") ? 0.75 : 0.82;
      let pass = encodeAll(parts, initialQuality, false);
      let blobs = pass.blobs;
      if (pass.exceeded) {
        const startQ = type === "image/webp" ? 0.75 : 0.82;
        const quality = Math.min(startQ - 0.05, Math.max(0.3, startQ * (maxBytes / pass.sum) * 0.9));
        blobs = encodeAll(parts, quality, false).blobs;
      }
      const t3 = performance.now();
      if (total(blobs) > maxBytes) return reply({ error: "too-large" });
      const covered = parts.reduce((sum, part) => sum + part.height, 0);
      const rawPhases = FastHtmlToImage.lastCaptureTimings;
      let phases, bailout;
      if (rawPhases && typeof rawPhases === "object") {
        phases = {};
        for (const [k, v] of Object.entries(rawPhases)) {
          if (typeof v === "number" && Number.isFinite(v) && v >= 0) phases[k] = v;
        }
        if (typeof rawPhases.fastPathBailout === "string" && /^[a-z0-9-]{1,40}$/.test(rawPhases.fastPathBailout)) {
          bailout = rawPhases.fastPathBailout;
        }
      }
      reply({
        blobs, width: page.width, height: page.height, truncated: full && covered < pageHeight,
        timing: { fontsMs: t1 - t0, libraryMs: t2 - t1, encodeMs: t3 - t2, ...(phases ? { phases } : {}), ...(bailout ? { bailout } : {}) },
      });
    } catch {
      reply({ error: "capture-failed" });
    } finally {
      clearTimeout(budgetTimer);
      schedulePrewarm();
    }
  });
})()`
}

/** Lightweight handler without the ~95 KB capture library; the library is sent on first capture. */
export function designCaptureStub(readyToken: string): string {
  return `<script>${captureHandler(readyToken)}</script>`
}

/** The library and its message handler bundled inline (for standalone callers and tests). */
export function designCaptureScript(readyToken: string): string {
  return `<script>${FAST_HTML_TO_IMAGE}</script><script>${captureHandler(readyToken)}</script>`
}

// Added to the wrapper's script (designFrameHtml), where `frame`, `token` and `holdUntil`
// are in scope. Only the app may ask for a photo, and only the design's reply is passed
// on. A large page can block its own heartbeat while it is photographed, so the wrapper
// holds off restoring it until the reply or CAPTURE_TAB_MS.
export const DESIGN_CAPTURE_RELAY = `addEventListener('message',event=>{
  const data=event.data;
  if(event.source===parent&&event.origin===location.origin&&data?.type===${JSON.stringify(CAPTURE_REQUEST)}&&typeof data.cid==='string'){
    holdUntil=Date.now()+${CAPTURE_TAB_MS};
    frame.contentWindow?.postMessage({type:'capture',cid:data.cid,full:data.full===true,...(typeof data.runtime==='string'?{runtime:data.runtime}:{})},'*');
  }else if(frame.contentWindow&&token&&event.source===frame.contentWindow&&data?.token===token&&data.type==='captured'&&typeof data.cid==='string'){
    holdUntil=0;
    const blobs=Array.isArray(data.blobs)?data.blobs.filter(blob=>blob instanceof Blob&&/^image\\/(jpeg|png|webp)$/.test(blob.type)):[];
    const error=typeof data.error==='string'?data.error:undefined;
    parent.postMessage({type:${JSON.stringify(CAPTURE_REPLY)},cid:data.cid,blobs,error,width:data.width,height:data.height,truncated:data.truncated===true,timing:data.timing},location.origin);
  }
});`
