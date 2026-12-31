// @ts-expect-error Node strip-types tests require the source extension.
import { MAX_RENDER_HTML_LENGTH, previewUpdateRuntime, type PreviewPayload } from './preview-update.ts'

export const MAX_DESIGN_ARTIFACT_BYTES = 512 * 1024
export const MAX_REMOTE_IMAGE_URL_LENGTH = 2048

export function remoteImagesEnabled(): boolean {
  return process.env.FX0_REMOTE_IMAGES !== '0'
}

/** A remote image fx0 may fetch: absolute https, no credentials, bounded; else null. */
export function remoteImageUrl(value: string): string | null {
  if (!/^https:\/\//i.test(value) || value.length > MAX_REMOTE_IMAGE_URL_LENGTH) return null
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' || url.username || url.password || !url.hostname) return null
  return url.href.length <= MAX_REMOTE_IMAGE_URL_LENGTH ? url.href : null
}

// An image the user attached, stored by fx0 (lib/design-assets.ts) and named in a design
// as fx0-asset:<id>. Like a remote image it is embedded before the design runs.
const ASSET_REFERENCE = /^fx0-asset:[A-Za-z0-9_-]{24}$/
export function assetReference(value: string): string | null {
  return ASSET_REFERENCE.test(value) ? value : null
}

// Google Fonts, the one remote stylesheet a design may name. Like a remote image it is
// fetched and embedded before the design runs (lib/google-fonts.ts); it is never an image.
export const MAX_FONT_STYLESHEETS = 4
// It must name a family: an unquoted href ends at its first "=" in fx0's parser.
const GOOGLE_FONTS_STYLESHEET = /^https:\/\/fonts\.googleapis\.com\/css2?\?(?:[^\s"'<>()\\&]*&)*family=[^\s"'<>()\\]+$/
const GOOGLE_FONTS_ORIGIN = /^https:\/\/fonts\.(?:googleapis|gstatic)\.com\/?$/
export function googleFontsStylesheetUrl(value: string): string | null {
  const url = value.trim()
  return url.length <= MAX_REMOTE_IMAGE_URL_LENGTH && GOOGLE_FONTS_STYLESHEET.test(url) ? url : null
}

// Anything the design may name as an image besides data:, as the rewriter sees it.
const imageReference = (value: string) => assetReference(value) ?? (googleFontsStylesheetUrl(value) ? null : remoteImageUrl(value))

export const DESIGN_ARTIFACT_EMBEDDED_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  'img-src data:',
  'font-src data:',
  'media-src data:',
  "connect-src 'none'",
  "child-src 'none'",
  "frame-src 'none'",
  "worker-src 'none'",
  "object-src 'none'",
  "manifest-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ')

// The wrapper that frames the design. Its blob: frame inherits this policy on top of
// the embedded one, so anything the design may load must be allowed here too.
// `imageRoute` is the absolute /api/artifact-image URL the wrapper itself loads a
// design's images from; the design's own policy still allows it no connection.
export function designFrameCsp(imageRoute?: string): string {
  return [
    "default-src 'none'",
    'frame-src blob:',
    ...(imageRoute ? [`connect-src ${imageRoute}`] : []),
    "script-src 'unsafe-inline'",
    "style-src 'unsafe-inline'",
    'img-src data:',
    'font-src data:',
    'media-src data:',
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'self'",
  ].join('; ')
}

export const DESIGN_FRAME_CSP = designFrameCsp()
// Counted per place an image is written, so a repeated image cannot expand the design past it.
export const MAX_EMBEDDED_IMAGE_BYTES = 4 * 1024 * 1024

// The screenshot hook. `relay` is wrapper script, run before the design loads; `script`
// returns the capture runtime for a child document carrying the given token.
export interface DesignFrameCapture {
  relay: string
  script?: (readyToken: string) => string
}

const BOOTSTRAP_TOKEN = 'fx0-bootstrap-token'
const RUNTIME_TOKEN = 'fx0-runtime-token'

// Escape only sequences that can leave HTML5's script data state (</, <!--) or
// close a script-data comment (-->), avoiding inflating every HTML "<" by 5 bytes.
function scriptJson(value: unknown): string {
  return JSON.stringify(value).replace(/<\/|<!--|-->/g, (match) =>
    match[0] === '<' ? `\\u003c${match.slice(1)}` : '--\\u003e')
}

const MAX_PREPARED_HTML_LENGTH = MAX_RENDER_HTML_LENGTH + Math.ceil((MAX_EMBEDDED_IMAGE_BYTES * 4) / 3) + 65536

const CHILD_BOOTSTRAP = scriptJson(designArtifactBootstrap(BOOTSTRAP_TOKEN))
const CHILD_BOOTSTRAP_TARGET = scriptJson(JSON.stringify(BOOTSTRAP_TOKEN))
const CHILD_CSP = scriptJson(`<meta http-equiv="Content-Security-Policy" content="${escapeAttribute(DESIGN_ARTIFACT_EMBEDDED_CSP)}">`)
const UPDATER_SOURCE = scriptJson(previewUpdateRuntime.toString())
const RUNTIME_TARGET = scriptJson(JSON.stringify(RUNTIME_TOKEN))
const serializedCaptureRuntimes = new WeakMap<(readyToken: string) => string, string>()

function serializedCaptureRuntime(script: (readyToken: string) => string): string {
  let cached = serializedCaptureRuntimes.get(script)
  if (cached === undefined) {
    cached = scriptJson(script(RUNTIME_TOKEN))
    serializedCaptureRuntimes.set(script, cached)
  }
  return cached
}

// The page artifact-frame serves under designFrameCsp(): it frames the prepared design
// and relays its heartbeat, paint and link messages to the app. Each image marker in the
// design becomes its image, loaded from `src` (cached by the browser across revisions),
// within MAX_EMBEDDED_IMAGE_BYTES counted per occurrence; a missing image is blank. Only
// then does the design start, so it never needs the network. `capture` is the screenshot
// hook (lib/design-capture.ts): its relay runs in this wrapper, and every child document
// the wrapper builds from a preview gets the runtime bound to that child's own token.
export function designFrameHtml(preparedArtifact: string, readyToken: string, images: { marker: string; src: string }[] = [], preview?: PreviewPayload, capture?: DesignFrameCapture): string {
  // The design reaches its frame as a blob: URL the wrapper makes from this string,
  // not as a data: URL: browsers refuse data: URLs past 2 MiB, which embedded images
  // reach. A blob: document is local like data:, so it inherits this wrapper's CSP and
  // resolves no relative URLs against fx0. When `preview` is supplied, `design` and
  // `images` are unused; `sourceHtml` is also omitted on the wire when equal to `renderHtml`.
  const hasPreview = preview != null
  const serializedArtifact = hasPreview ? 'null' : scriptJson(preparedArtifact)
  const serializedReadyToken = scriptJson(readyToken)
  const serializedImages = hasPreview ? '[]' : scriptJson(images)
  const wirePreview = !hasPreview
    ? null
    : preview.sourceHtml === preview.renderHtml
      ? { protocol: preview.protocol, sessionId: preview.sessionId, revision: preview.revision, renderHtml: preview.renderHtml, images: preview.images }
      : preview
  // Built once with a placeholder token, then bound in the browser to each child's token: a
  // child rebuilt by a restore must not keep the token of the document it replaced.
  const runtimeJs = hasPreview && capture?.script ? serializedCaptureRuntime(capture.script) : 'null'
  // The wrapper paints nothing of its own, so a design that has not painted yet
  // shows the app's background. Sharing the app's color scheme keeps it
  // transparent; a design that sets no background still gets the browser's white.
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Design artifact preview</title>
<style>:root{color-scheme:light dark}html,body,#frame-root,iframe{width:100%;height:100%;margin:0;border:0;overflow:hidden}</style>
</head>
<body>
<div id="frame-root"></div>
<script>
const design=${serializedArtifact};
const images=${serializedImages};
const preview=${scriptJson(wirePreview)};
if(preview&&preview.sourceHtml===undefined)preview.sourceHtml=preview.renderHtml;
const shell=Boolean(preview&&preview.sessionId===''&&preview.revision===0);
let artifact=null;
let token=shell?null:${serializedReadyToken};
let documentId=token;
let current=null;
let pending=null;
let hotReady=false;
let hasPainted=false;
let hasLoaded=false;
let replaced=false;
const frame=document.createElement('iframe');
frame.title='Interactive design artifact';
frame.setAttribute('sandbox','allow-scripts');
frame.referrerPolicy='no-referrer';
frame.setAttribute('credentialless','');
let readySignals=0;
let consumedSignals=0;
let lastHeartbeat=Date.now();
// A capture can hold off restores while the design is busy photographing itself (lib/design-capture.ts).
let holdUntil=0;
// The capture runtime, bound to each child's own token by the restore that builds that child.
const captureRuntimeJs=${runtimeJs};
const safe=value=>JSON.stringify(value).replaceAll('<',String.fromCharCode(92)+'u003c');
// A child's rAF can run before this wrapper finishes loading. Revealing that
// still-loading wrapper exposes the app background (black in dark mode).
const painted=()=>{if(!hasLoaded||(preview&&!current))return;parent.postMessage(preview?{type:'fx0-artifact-painted',protocol:1,sessionId:current.sessionId??preview.sessionId,revision:current.revision,documentId,updateReady:hotReady}:{type:'fx0-artifact-painted'},location.origin);};
addEventListener('load',()=>{hasLoaded=true;if(hasPainted)painted();else if(shell&&!current)parent.postMessage({type:'fx0-shell-ready',protocol:1},location.origin);},{once:true});
const reply=(task,status,reason)=>parent.postMessage({type:'fx0-preview-result',protocol:1,sessionId:preview.sessionId,requestId:task.requestId,documentId:task.documentId,revision:task.payload.revision,status,...(reason?{reason}:{})},location.origin);
const finish=(task,status,reason)=>{if(pending!==task)return;pending=null;task.controller.abort();reply(task,status,reason);};
const restore=()=>{
  if(!current)return;
  if(pending)finish(pending,'reload','document-restarted');
  hotReady=hasPainted=false;readySignals=consumedSignals=0;holdUntil=0;lastHeartbeat=Date.now();
  const html=current.renderHtml;
  const parts=[html];
  if(preview){
    documentId=token=crypto.randomUUID();
    const seed={sessionId:current.sessionId??preview.sessionId,revision:current.revision,...(current.sourceHtml===html?{}:{sourceHtml:current.sourceHtml}),renderHtml:html,documentId,parentOrigin:location.origin,token};
    const bootstrap=${CHILD_BOOTSTRAP}.replace(${CHILD_BOOTSTRAP_TARGET},JSON.stringify(token));
    const runtime=captureRuntimeJs?captureRuntimeJs.replaceAll(${RUNTIME_TARGET},JSON.stringify(token)):'';
    parts.length=0;
    parts.push('<!doctype html>',${CHILD_CSP},bootstrap,runtime,'<script>(s=>{if(s.sourceHtml===undefined)s.sourceHtml=s.renderHtml;(',${UPDATER_SOURCE},')(s)})(',safe(seed),')</scr','ipt>',html.slice('<!doctype html>'.length));
  }
  const previous=artifact;
  artifact=URL.createObjectURL(new Blob([...parts],{type:'text/html;charset=utf-8'}));
  frame.src=artifact;
  if(previous)URL.revokeObjectURL(previous);
};
const validPayload=value=>value&&value.protocol===1&&value.sessionId===preview.sessionId&&Number.isSafeInteger(value.revision)&&value.revision>0&&typeof value.sourceHtml==='string'&&new TextEncoder().encode(value.sourceHtml).length<=${MAX_DESIGN_ARTIFACT_BYTES}&&typeof value.renderHtml==='string'&&value.renderHtml.length<=${MAX_RENDER_HTML_LENGTH}&&Array.isArray(value.images)&&value.images.length<=12&&value.images.every(image=>{
  if(!image||typeof image.marker!=='string'||!image.marker||image.marker.length>256||typeof image.src!=='string')return false;
  try{const url=new URL(image.src,location.href);return url.origin===location.origin&&url.pathname==='/api/artifact-image'&&!url.username&&!url.password;}catch{return false;}
});
addEventListener('message',event=>{
  const data=event.data;
  if(event.source===parent&&event.origin===location.origin&&preview){
    if(data?.type==='fx0-preview-status'&&data.protocol===1){if(hasPainted)painted();else if(shell&&!current&&hasLoaded)parent.postMessage({type:'fx0-shell-ready',protocol:1},location.origin);return;}
    if(!shell&&data?.type==='fx0-preview-snapshot'&&data.protocol===1&&typeof data.requestId==='string'&&data.requestId&&data.requestId.length<=128){
      if(current&&current.revision===data.revision&&current.renderHtml.length<=${MAX_PREPARED_HTML_LENGTH}){
        parent.postMessage({type:'fx0-preview-snapshot-reply',protocol:1,requestId:data.requestId,sessionId:current.sessionId??preview.sessionId,revision:current.revision,sourceHtml:current.sourceHtml,renderHtml:current.renderHtml},location.origin);
      }
      return;
    }
    const replaceSessionOk=shell?(typeof data?.sessionId==='string'&&/^[a-z0-9-]{1,40}$/.test(data.sessionId)):data?.sessionId===preview.sessionId;
    if(data?.type==='fx0-preview-replace'&&data.protocol===1&&replaceSessionOk&&Number.isSafeInteger(data.revision)&&data.revision>0&&typeof data.sourceHtml==='string'&&data.sourceHtml.length<=${MAX_DESIGN_ARTIFACT_BYTES}&&new TextEncoder().encode(data.sourceHtml).length<=${MAX_DESIGN_ARTIFACT_BYTES}&&typeof data.renderHtml==='string'&&data.renderHtml.length<=${MAX_PREPARED_HTML_LENGTH}&&/^<!doctype html>/i.test(data.renderHtml)){
      replaced=true;
      initialController.abort();
      current={sessionId:data.sessionId,sourceHtml:data.sourceHtml,renderHtml:data.renderHtml,revision:data.revision};
      restore();
      if(!frame.isConnected)document.querySelector('#frame-root').append(frame);
      return;
    }
    if(shell)return;
    if(!data||data.protocol!==1||data.documentId!==documentId||typeof data.requestId!=='string'||!data.requestId||data.requestId.length>128)return;
    if(data.type==='fx0-preview-cancel'){
      if(pending&&pending.requestId===data.requestId&&pending.phase==='prepare')finish(pending,'error','cancelled');
      return;
    }
    if(data.type!=='fx0-preview-update'||!validPayload(data.payload))return;
    const task={requestId:data.requestId,documentId,payload:data.payload,controller:new AbortController(),phase:'prepare',remaining:5000};
    if(pending){reply(task,'error','update-busy');return;}
    if(!hotReady||data.baseRevision!==current.revision||data.payload.revision<=current.revision){reply(task,'reload','stale-base-revision');return;}
    pending=task;
    prepare(task.payload,task.controller).then(renderHtml=>{
      if(pending!==task||documentId!==task.documentId)return;
      task.renderHtml=renderHtml;task.phase='apply';
      frame.contentWindow.postMessage({type:'fx0-preview-apply',protocol:1,token,documentId,requestId:task.requestId,baseRevision:current.revision,revision:task.payload.revision,sourceHtml:task.payload.sourceHtml,renderHtml},'*');
    }).catch(()=>finish(task,'error','preparation-failed'));
    return;
  }
  if(!frame.contentWindow||!token||event.source!==frame.contentWindow||data?.token!==token)return;
  lastHeartbeat=Date.now();
  if(data.type==='ready')readySignals++;
  if(data.type==='fx0-preview-ready'&&data.protocol===1&&data.documentId===documentId&&data.revision===current?.revision){hotReady=data.ready===true;return;}
  if(data.type==='fx0-preview-result'&&data.protocol===1&&data.documentId===documentId){
    const task=pending;
    if(!task||task.phase!=='apply'||data.requestId!==task.requestId)return;
    if(data.status==='applied'&&data.revision===task.payload.revision){
      current={sourceHtml:task.payload.sourceHtml,renderHtml:task.renderHtml,revision:task.payload.revision};
      finish(task,'applied');
    }else if(data.status==='reload'){
      hotReady=false;
      finish(task,'reload',typeof data.reason==='string'?data.reason.slice(0,120):'incompatible-update');
    }
    return;
  }
  // Paint and link messages are observations, never authority to fetch or mutate the host.
  if(data.type==='painted'&&current){hasPainted=true;painted();}
  if(data.type==='interacted'&&preview&&!shell&&current){parent.postMessage({type:'fx0-artifact-interacted',protocol:1,sessionId:preview.sessionId,revision:current.revision},location.origin);}
  if(data.type==='open'&&!shell&&current&&typeof data.url==='string'&&navigator.userActivation?.isActive!==false){
    parent.postMessage({type:'fx0-artifact-open',url:data.url},location.origin);
  }
});
frame.addEventListener('load',()=>{
  const loadedDocument=documentId;
  setTimeout(()=>{
    if(loadedDocument!==documentId)return;
    if(readySignals>consumedSignals){consumedSignals=readySignals;return;}
    restore();
  },100);
});
// Hidden time and suspended timers are browser pauses, not design failures.
let lastCheck=Date.now();
document.addEventListener('visibilitychange',()=>{lastHeartbeat=lastCheck=Date.now();});
setInterval(()=>{
  const now=Date.now(),elapsed=now-lastCheck,paused=elapsed>3000;
  lastCheck=now;
  if(document.visibilityState!=='visible'||paused){lastHeartbeat=now;return;}
  if(pending?.phase==='apply'){
    pending.remaining-=Math.max(0,elapsed);
    if(pending.remaining<=0){finish(pending,'reload','application-timeout');restore();return;}
  }
  if(now-lastHeartbeat>3000&&now>holdUntil)restore();
},500);
${capture?.relay ?? ''}
const read=(blob,signal)=>new Promise(done=>{
  const reader=new FileReader();
  const abort=()=>{reader.abort();complete(null);};
  const complete=value=>{signal.removeEventListener('abort',abort);reader.onload=reader.onerror=reader.onabort=null;done(value);};
  reader.onload=()=>complete(String(reader.result));reader.onerror=reader.onabort=()=>complete(null);
  if(signal.aborted){complete(null);return;}
  signal.addEventListener('abort',abort,{once:true});reader.readAsDataURL(blob);
});
const load=async(src,signal,deadline)=>{
  try{
    const response=await fetch(src,{credentials:'same-origin',signal});
    if(!response.ok)return null;
    const blob=await response.blob();
    if(signal.aborted||Date.now()>=deadline||!/^image\\/(png|jpeg|gif|webp|avif)$/.test(blob.type))return null;
    const data=await read(blob,signal);
    return !signal.aborted&&Date.now()<deadline?data:null;
  }catch{return null;}
};
const prepare=async(payload,controller)=>{
  const deadline=Date.now()+10000;
  const timer=setTimeout(()=>controller.abort(),10000);
  try{
    const loaded=await Promise.all(payload.images.map(image=>load(image.src,controller.signal,deadline)));
    let html=payload.renderHtml,total=0;
    payload.images.forEach((image,index)=>{
      const data=loaded[index],size=data?(data.length-data.indexOf(',')-1)*3/4-(data.endsWith('==')?2:data.endsWith('=')?1:0):0;
      html=html.split(image.marker).map((part,at)=>at===0?part:(data&&total+size<=${MAX_EMBEDDED_IMAGE_BYTES}?(total+=size,data):${JSON.stringify(BLANK_IMAGE)})+part).join('');
    });
    return html;
  }finally{clearTimeout(timer);}
};
const initialController=new AbortController();
let disposed=false;
addEventListener('pagehide',()=>{disposed=true;initialController.abort();if(pending)finish(pending,'error','unmounted');if(artifact)URL.revokeObjectURL(artifact);});
const initial=preview??{renderHtml:design,sourceHtml:design,revision:0,images};
if(!shell){
  prepare(initial,initialController).then(renderHtml=>{
    if(disposed||replaced)return;
    current={sourceHtml:initial.sourceHtml,renderHtml,revision:initial.revision};
    restore();
    document.querySelector('#frame-root').append(frame);
  });
}
</script>
</body>
</html>`
}

/** Empty, cacheable wrapper shell with no session data; populated via same-origin fx0-preview-replace. */
export function designCaptureShellHtml(capture: DesignFrameCapture): string {
  return designFrameHtml('', 'shell', [], { protocol: 1, sessionId: '', revision: 0, sourceHtml: '', renderHtml: '', images: [] }, capture)
}

function designArtifactBootstrap(readyToken?: string): string {
  // The sandbox grants no popups, so a clicked https link asks the app to open it
  // (see app/api/artifact-frame): the app shows the address and opens it only on the
  // user's own click there, instead of the design navigating the preview away.
  const heartbeat = readyToken
    ? `const token=${JSON.stringify(readyToken)};const send=type=>parent.postMessage({type,token},"*");send("heartbeat");setInterval(()=>send("heartbeat"),500);addEventListener("load",()=>{send("ready");requestAnimationFrame(()=>requestAnimationFrame(()=>send("painted")))},{once:true});let _int=false;const _markInt=()=>{if(_int)return;_int=true;send("interacted");};for(const ev of ["pointerdown","keydown","wheel","input"])addEventListener(ev,_markInt,{capture:true,passive:true,once:true});addEventListener("click",event=>{const link=event.target instanceof Element&&event.target.closest("a[href]");const url=link?link.getAttribute("href")||"":"";if(/^https:/i.test(url)){event.preventDefault();parent.postMessage({type:"open",token,url},"*")}},true);`
    : ''
  // Epoch-gated pause/resume for requestAnimationFrame so screenshot capture can suspend
  // live animation loops (which stall rasterization/encoding) and resume them cleanly.
  const rafControl = `const _raf=requestAnimationFrame.bind(globalThis),_caf=cancelAnimationFrame.bind(globalThis);let _re=0,_rp=false,_rq=[],_rid=0;const _rm=new Map();Object.defineProperty(globalThis,"__fx0RafPause",{value(p){if(p){if(!_rp){_rp=true;_re++;}}else if(_rp){_rp=false;const q=_rq;_rq=[];for(const[id,cb]of q){if(_rm.delete(id))_raf(cb);}}},configurable:false,writable:false});globalThis.requestAnimationFrame=cb=>{const id=++_rid,e=_re;const n=_raf(ts=>{_rm.delete(id);if(_rp&&e<_re){_rm.set(id,0);_rq.push([id,cb]);return;}cb(ts);});_rm.set(id,n);return id;};globalThis.cancelAnimationFrame=id=>{const n=_rm.get(id);if(n!==undefined){_rm.delete(id);if(n)_caf(n);}};`
  return `<script>(()=>{for(const name of ["RTCPeerConnection","webkitRTCPeerConnection","RTCIceGatherer"]){try{Object.defineProperty(globalThis,name,{value:undefined,writable:false,configurable:false})}catch{}}${rafControl}${heartbeat}})()</script>`
}

function escapeAttribute(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

const DOCTYPE = '<!doctype html>'

// The one form of a design that is validated, stored, and rendered. Before the
// doctype the HTML parser ignores only ASCII whitespace; anything else, such as
// U+00A0 or U+FEFF, starts the body, so a CSP placed after the doctype would be
// ignored. Trimming the ends and rewriting the doctype leaves it first, exactly.
export function normalizeDesignArtifactHtml(html: string): string {
  return html.trim().replace(/^<!doctype\s+html\s*>/i, DOCTYPE)
}

// The CSP and bootstrap go right after the doctype, so they are the first things
// the parser puts in <head>. A design stored before normalization renders the same
// way; one without a doctype is not rendered at all (null), never without its CSP.
// `scripts` follow the bootstrap, under the same CSP (lib/design-capture.ts).
export function prepareDesignArtifactHtml(html: string, embeddedCsp?: string, readyToken?: string, scripts = ''): string | null {
  const document = normalizeDesignArtifactHtml(html)
  if (!document.startsWith(DOCTYPE)) return null
  const csp = embeddedCsp
    ? `<meta http-equiv="Content-Security-Policy" content="${escapeAttribute(embeddedCsp)}">`
    : ''
  return DOCTYPE + csp + designArtifactBootstrap(readyToken) + scripts + document.slice(DOCTYPE.length)
}

// The start of a document, with invisible characters spelled out, so a rejected
// publish says exactly what came before the doctype.
function visibleStart(html: string): string {
  const start = html.length > 24 ? `${html.slice(0, 24)}…` : html
  return JSON.stringify(start).replace(/[^\x20-\x7e…]/g, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

// `html` is the normalized document: the exact value to store.
export type DesignArtifactValidation = { ok: true; bytes: number; html: string } | { ok: false; error: string }

// Where an attribute's raw value sits in the source, quotes included, so a prepared
// copy can replace exactly that value.
interface SourceRange {
  start: number
  end: number
}

interface HtmlTag {
  name: string
  // The whole opening tag.
  range: SourceRange
  attributes: ReadonlyMap<string, string>
  valueRanges: ReadonlyMap<string, SourceRange>
  duplicateAttribute: string | null
  // The raw text of a <style> element.
  content?: SourceRange
}

interface ParsedTags {
  tags: readonly HtmlTag[]
  lower?: string
}

const EMPTY_ATTRIBUTES: ReadonlyMap<string, string> = new Map()
const EMPTY_VALUE_RANGES: ReadonlyMap<string, SourceRange> = new Map()
const ATTRIBUTE_PATTERN = /([^\s"'<>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/dg
const CLOSE_SCRIPT = /<\/script(?=[\t\n\f\r />])/gi
const CLOSE_STYLE = /<\/style(?=[\t\n\f\r />])/gi
const PARSED_TAGS_CACHE_MAX = 2
const PARSED_TAGS_CACHE_MAX_TAGS = 4096
const parsedTagsCache = new Map<string, ParsedTags>()
const asciiLower = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase())

const PROHIBITED_TAGS = new Map([
  ['base', '<base> elements'],
  ['form', 'forms'],
  ['iframe', '<iframe> elements'],
  ['object', '<object> elements'],
  ['embed', '<embed> elements'],
])

function isHtmlWhitespace(code: number): boolean {
  return code === 9 || code === 10 || code === 12 || code === 13 || code === 32
}

function isTagNameTerminator(code: number): boolean {
  return isHtmlWhitespace(code) || code === 47 || code === 62
}

function findTagEnd(source: string, start: number): number {
  let state: 'beforeName' | 'name' | 'afterName' | 'beforeValue' | 'unquoted' = 'beforeName'
  let quote = 0
  for (let index = start; index < source.length; index++) {
    const code = source.charCodeAt(index)
    if (quote) {
      if (code === quote) {
        quote = 0
        state = 'beforeName'
      }
      continue
    }
    if (code === 62) return index
    if (isHtmlWhitespace(code)) {
      if (state === 'name') state = 'afterName'
      else if (state === 'unquoted') state = 'beforeName'
      continue
    }
    if (code === 47) {
      if (state === 'name' || state === 'afterName') state = 'beforeName'
      else if (state === 'beforeValue') state = 'unquoted'
      continue
    }
    if (state === 'beforeValue') {
      if (code === 34 || code === 39) quote = code
      else state = 'unquoted'
    } else if (code === 61 && (state === 'name' || state === 'afterName')) {
      state = 'beforeValue'
    } else if (state === 'beforeName' || state === 'afterName') {
      state = 'name'
    }
  }
  return -1
}

function parseAttributes(source: string, offset: number): Pick<HtmlTag, 'attributes' | 'valueRanges' | 'duplicateAttribute'> {
  const attributes = new Map<string, string>()
  const valueRanges = new Map<string, SourceRange>()
  let duplicateAttribute: string | null = null
  ATTRIBUTE_PATTERN.lastIndex = 0
  for (let match; (match = ATTRIBUTE_PATTERN.exec(source));) {
    const name = match[1].toLowerCase()
    if (name === '/') continue
    if (attributes.has(name)) {
      duplicateAttribute ??= name
      continue
    }
    attributes.set(name, match[2] ?? match[3] ?? match[4] ?? '')
    const quoted = match.indices![2] ?? match.indices![3]
    const bare = match.indices![4]
    if (quoted) valueRanges.set(name, { start: offset + quoted[0] - 1, end: offset + quoted[1] + 1 })
    else if (bare) valueRanges.set(name, { start: offset + bare[0], end: offset + bare[1] })
  }
  return { attributes, valueRanges, duplicateAttribute }
}

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
}

function parseOpeningTags(source: string): HtmlTag[] {
  const tags: HtmlTag[] = []
  let cursor = 0
  while (cursor < source.length) {
    const start = source.indexOf('<', cursor)
    if (start < 0) break
    if (source.startsWith('<!--', start)) {
      const end = source.indexOf('-->', start + 4)
      cursor = end < 0 ? source.length : end + 3
      continue
    }
    const marker = source[start + 1]
    if (!marker || marker === '/' || marker === '!' || marker === '?') {
      cursor = start + 2
      continue
    }
    if (!isAsciiLetter(source.charCodeAt(start + 1))) {
      cursor = start + 1
      continue
    }
    let nameEnd = start + 2
    while (nameEnd < source.length && !isTagNameTerminator(source.charCodeAt(nameEnd))) nameEnd++
    const end = findTagEnd(source, nameEnd)
    if (end < 0) break
    const name = asciiLower(source.slice(start + 1, nameEnd))
    let attributeStart = nameEnd
    while (attributeStart < end && isHtmlWhitespace(source.charCodeAt(attributeStart))) attributeStart++
    const parsed = attributeStart === end || (attributeStart + 1 === end && source.charCodeAt(attributeStart) === 47)
      ? { attributes: EMPTY_ATTRIBUTES, valueRanges: EMPTY_VALUE_RANGES, duplicateAttribute: null }
      : parseAttributes(source.slice(attributeStart, end), attributeStart)
    const tag: HtmlTag = { name, range: { start, end: end + 1 }, ...parsed }
    tags.push(tag)
    if (name === 'script' || name === 'style') {
      const closePattern = name === 'script' ? CLOSE_SCRIPT : CLOSE_STYLE
      closePattern.lastIndex = end + 1
      const closing = closePattern.exec(source)
      cursor = closing ? closing.index : source.length
      if (name === 'style') tag.content = { start: end + 1, end: cursor }
    } else {
      cursor = end + 1
    }
  }
  return tags
}

// Memoize the last couple of parsed documents so back-to-back calls across validation,
// font lookup, image marking and inlining share one parse and at most one lowercased copy.
function getParsedTags(source: string, normalized?: string): ParsedTags {
  if (source.length <= MAX_DESIGN_ARTIFACT_BYTES) {
    const cached = parsedTagsCache.get(source)
    if (cached) {
      if (normalized !== undefined && cached.lower === undefined) cached.lower = normalized
      parsedTagsCache.delete(source)
      parsedTagsCache.set(source, cached)
      return cached
    }
  }
  const entry: ParsedTags = { tags: parseOpeningTags(source), ...(normalized !== undefined ? { lower: normalized } : {}) }
  if (source.length <= MAX_DESIGN_ARTIFACT_BYTES && entry.tags.length <= PARSED_TAGS_CACHE_MAX_TAGS) {
    if (parsedTagsCache.size >= PARSED_TAGS_CACHE_MAX) {
      const oldest = parsedTagsCache.keys().next().value
      if (oldest !== undefined) parsedTagsCache.delete(oldest)
    }
    parsedTagsCache.set(source, entry)
  }
  return entry
}

function decodeCodePoint(digits: string, radix: number): string {
  const codePoint = Number.parseInt(digits, radix)
  return codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : '\ufffd'
}

function decodeAttribute(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);?/gi, (_, digits: string) => decodeCodePoint(digits, 16))
    .replace(/&#([0-9]+);?/g, (_, digits: string) => decodeCodePoint(digits, 10))
    .replace(/&(colon|tab|newline|amp);?/gi, (_, entity: string) => {
      const decoded: Record<string, string> = { colon: ':', tab: '\t', newline: '\n', amp: '&' }
      return decoded[entity.toLowerCase()]
    })
    .trim()
}

function compactUrlScheme(value: string): string {
  return decodeAttribute(value)
    .replace(/[\u0000-\u0020\u007f]+/g, '')
    .toLowerCase()
}

function isEmbeddedSource(tag: string, value: string): boolean {
  const decoded = decodeAttribute(value)
  if (tag === 'img' || tag === 'input') return /^data:image\//i.test(decoded)
  if (tag === 'audio') return /^data:audio\//i.test(decoded)
  if (tag === 'video') return /^data:video\//i.test(decoded)
  if (tag === 'track') return /^data:text\/vtt(?:[;,]|$)/i.test(decoded)
  if (tag === 'source') return /^data:(?:image|audio|video)\//i.test(decoded)
  return false
}

function isEmbeddedSrcset(tag: string, value: string): boolean {
  if (tag !== 'img' && tag !== 'source') return false
  const decoded = decodeAttribute(value)
  const comma = decoded.indexOf(',')
  if (comma < 0 || decoded.indexOf(',', comma + 1) >= 0) return false
  const metadata = decoded.slice(0, comma)
  const payload = decoded.slice(comma + 1)
  return /^data:image\/[a-z0-9.+-]+(?:;[^;,\s]*)*$/i.test(metadata) && /^\S+(?:\s+(?:\d+(?:\.\d+)?[wx]))?$/.test(payload)
}

interface SrcsetCandidate {
  url: string
  descriptor: string
}

// A srcset of remote image candidates, split the way the HTML parser splits it (a URL
// runs to whitespace; trailing commas end it), or null when any candidate is not one.
function remoteSrcset(value: string, accept: (url: string) => string | null = imageReference): SrcsetCandidate[] | null {
  const candidates: SrcsetCandidate[] = []
  let index = 0
  while (index < value.length) {
    while (index < value.length && /[\s,]/.test(value[index])) index++
    if (index >= value.length) break
    const urlStart = index
    while (index < value.length && !/\s/.test(value[index])) index++
    let raw = value.slice(urlStart, index)
    let descriptor = ''
    if (raw.endsWith(',')) {
      raw = raw.replace(/,+$/, '')
    } else {
      const descriptorStart = index
      while (index < value.length && value[index] !== ',') index++
      descriptor = value.slice(descriptorStart, index).trim()
    }
    const url = accept(raw)
    if (!url || !/^(?:\d+(?:\.\d+)?[wx])?$/.test(descriptor)) return null
    candidates.push({ url, descriptor })
  }
  return candidates.length ? candidates : null
}

const remoteImageValue = (rawValue: string) => imageReference(decodeAttribute(rawValue))

// A <link> to Google Fonts: its stylesheet, or a preconnect to its hosts, which models add
// out of habit. Returns the stylesheet URL, '' for a preconnect, or null for any other link.
function googleFontsLink(tag: HtmlTag): string | null {
  if (tag.name !== 'link') return null
  const rel = decodeAttribute(tag.attributes.get('rel') ?? '').toLowerCase().split(/\s+/)
  const href = decodeAttribute(tag.attributes.get('href') ?? '')
  if (rel.includes('stylesheet')) return googleFontsStylesheetUrl(href)
  return (rel.includes('preconnect') || rel.includes('dns-prefetch')) && GOOGLE_FONTS_ORIGIN.test(href) ? '' : null
}

function validateTag(tag: HtmlTag, remote: boolean): string | null {
  const allowed = (value: string) => assetReference(value) ?? (remote ? remoteImageUrl(value) : null)
  const allowedValue = (rawValue: string) => allowed(decodeAttribute(rawValue))
  if (tag.duplicateAttribute) {
    return `design artifact must not repeat the ${tag.duplicateAttribute} attribute`
  }

  const prohibited = PROHIBITED_TAGS.get(tag.name)
  if (prohibited) return `design artifact must not contain ${prohibited}`
  if (tag.name === 'script' && tag.attributes.has('src')) {
    return 'design artifact scripts must be inline'
  }

  if (tag.name === 'meta' && decodeAttribute(tag.attributes.get('http-equiv') ?? '').toLowerCase() === 'refresh') {
    return 'design artifact must not contain meta refresh'
  }

  for (const [name, rawValue] of tag.attributes) {
    const compactValue = compactUrlScheme(rawValue)
    if (compactValue.startsWith('javascript:') || compactValue.startsWith('vbscript:')) {
      return 'design artifact must not use scripted URLs'
    }

    if (name === 'action' || name === 'formaction') {
      return `design artifact must not contain ${name} attributes`
    }
    if (name === 'href' || name === 'xlink:href') {
      const value = decodeAttribute(rawValue)
      const isSafeSvgImage = tag.name === 'image' && (/^data:image\//i.test(value) || !!allowed(value))
      // Links to https pages (cited sources, references) open in a new tab; see the bootstrap.
      const isExternalLink = tag.name === 'a' && name === 'href' && /^https:\/\/[^\s]+$/i.test(value)
      // Google Fonts are embedded before the design runs (lib/google-fonts.ts).
      const isFontLink = remote && name === 'href' && googleFontsLink(tag) != null
      if (!value.startsWith('#') && !isSafeSvgImage && !isExternalLink && !isFontLink) {
        return `design artifact ${name} values must be local fragments, https links, or compatible embedded data: URLs`
      }
    }
    if (name === 'src' && !isEmbeddedSource(tag.name, rawValue) && !(tag.name === 'img' && allowedValue(rawValue))) {
      return remote
        ? 'design artifact src values must be an https image URL on <img> or a compatible embedded data: URL'
        : 'design artifact src values must use a compatible embedded data: URL'
    }
    if (name === 'srcset' && !isEmbeddedSrcset(tag.name, rawValue) &&
      !((tag.name === 'img' || tag.name === 'source') && remoteSrcset(decodeAttribute(rawValue), allowed))) {
      return remote
        ? 'design artifact srcset values must list https image URLs or contain one embedded data:image URL'
        : 'design artifact srcset values must contain one embedded data:image URL'
    }
    if (name === 'poster' && !/^data:image\//i.test(decodeAttribute(rawValue)) && !allowedValue(rawValue)) {
      return remote
        ? 'design artifact poster values must use an https image URL or an embedded data:image URL'
        : 'design artifact poster values must use an embedded data:image URL'
    }
  }

  return null
}

function visitTagImages(
  html: string,
  entry: ParsedTags,
  tag: HtmlTag,
  onImage: (url: string, range: SourceRange, css: boolean) => void,
): void {
  const getLower = () => (entry.lower ??= asciiLower(html))
  for (const [name, range] of tag.valueRanges) {
    const raw = tag.attributes.get(name)!
    let url: string | null = null
    if (name === 'src' && tag.name === 'img') url = remoteImageValue(raw)
    else if (name === 'poster' && tag.name === 'video') url = remoteImageValue(raw)
    else if ((name === 'href' || name === 'xlink:href') && tag.name === 'image') url = remoteImageValue(raw)
    else if (name === 'srcset' && (tag.name === 'img' || tag.name === 'source')) url = largestCandidate(decodeAttribute(raw))
    if (url) {
      onImage(url, range, false)
    } else if (name === 'style') {
      const quoted = html[range.start] === '"' || html[range.start] === "'"
      const inner = quoted ? { start: range.start + 1, end: range.end - 1 } : range
      for (const edit of cssUrlEdits(html, getLower(), inner, true)) onImage(edit.url, edit, true)
    }
  }
  if (tag.content) {
    for (const edit of cssUrlEdits(html, getLower(), tag.content, false)) onImage(edit.url, edit, true)
  }
}

function visitTagFontImports(html: string, content: SourceRange, onImport: (url: string, start: number, end: number) => void): void {
  const css = html.slice(content.start, content.end)
  if (!css.includes('@')) return
  for (const match of css.matchAll(GOOGLE_FONTS_IMPORT)) {
    const url = googleFontsStylesheetUrl(match[2] ?? match[4])
    if (!url) continue
    const start = content.start + match.index
    onImport(url, start, start + match[0].length)
  }
}

// Walks remote image and Google Fonts references in a single pass without building a
// rewritten copy, used by streaming prefetch.
export function scanDesignMedia(html: string, onImage?: (url: string) => void, onFont?: (url: string) => void): void {
  if (!onImage && !onFont) return
  const entry = getParsedTags(html)
  for (const tag of entry.tags) {
    if (onImage) visitTagImages(html, entry, tag, (url) => onImage(url))
    if (onFont) {
      const link = googleFontsLink(tag)
      if (link && tag.valueRanges.has('href')) onFont(link)
      if (tag.content) visitTagFontImports(html, tag.content, (url) => onFont(url))
    }
  }
}

// Prepared copies only: every remote image the markup or its CSS names, in the
// places validation accepts it, becomes `embed(url)`, a data: image URL. The stored
// design is untouched; text, scripts and anything else that merely contains a URL are
// never rewritten. A srcset keeps only its largest candidate, so each image is fetched once.
export function rewriteRemoteImages(html: string, embed: (url: string) => string | null): string {
  const edits: (SourceRange & { text: string })[] = []
  // embed() returning null leaves that reference as written (the export keeps remote URLs).
  const image = (url: string) => { const value = embed(url); return value == null ? null : embeddedImage(value) }
  const entry = getParsedTags(html)
  for (const tag of entry.tags) {
    visitTagImages(html, entry, tag, (url, range, css) => {
      const value = image(url)
      if (value) edits.push({ start: range.start, end: range.end, text: css ? `url(${value})` : `"${value}"` })
    })
  }
  return applyEdits(html, edits)
}

// One pass, so the cost grows with the output, not with the number of edits. An
// insertion (an empty range) goes before a replacement that starts at the same place.
function applyEdits(html: string, edits: (SourceRange & { text: string })[]): string {
  if (!edits.length) return html
  const parts: string[] = []
  let cursor = 0
  for (const edit of edits.sort((a, b) => a.start - b.start || a.end - b.end)) {
    parts.push(html.slice(cursor, edit.start), edit.text)
    cursor = edit.end
  }
  parts.push(html.slice(cursor))
  return parts.join('')
}

const GOOGLE_FONTS_IMPORT = /@import\s+(?:url\(\s*(["']?)([^"'()\s]+)\1\s*\)|(["'])([^"'\s]+)\3)[^;{}<]*;?/gi

// The Google Fonts stylesheets a design names, in document order and at most
// MAX_FONT_STYLESHEETS, and the edits that take every reference to them out of a
// prepared copy. A <link> keeps its place with an empty href, which fetches nothing, and
// an @import is removed: no element moves, so live updates still pair the rendered design
// with its source (lib/preview-update.ts).
function googleFontReferences(html: string) {
  const urls: string[] = []
  const edits: (SourceRange & { text: string })[] = []
  let insertAt = -1
  let inHead = false
  const add = (url: string) => { if (!urls.includes(url) && urls.length < MAX_FONT_STYLESHEETS) urls.push(url) }
  for (const tag of getParsedTags(html).tags) {
    if (tag.name === 'head' && insertAt < 0) {
      insertAt = tag.range.end
      inHead = true
    } else if (inHead && (tag.name === 'body' || tag.name === 'template')) {
      inHead = false
    } else if (inHead && tag.name === 'meta' && tag.attributes.has('charset')) {
      // Keep <meta charset> inside HTML5's 1024-byte prescan window for offline exports.
      insertAt = tag.range.end
    }
    const link = googleFontsLink(tag)
    const href = tag.valueRanges.get('href')
    if (link != null && href) {
      if (link) add(link)
      edits.push({ ...href, text: '""' })
    }
    if (tag.content) {
      visitTagFontImports(html, tag.content, (url, start, end) => {
        add(url)
        edits.push({ start, end, text: '' })
      })
    }
  }
  return { urls, edits, insertAt }
}

export function googleFontStylesheets(html: string): string[] {
  return googleFontReferences(html).urls
}

// A prepared copy without its Google Fonts references, with `css` (their embedded faces,
// from lib/google-fonts.ts) placed in a dedicated unconditional <style data-fx0-fonts>
// inside <head> (after <meta charset> if present). Keeping fonts out of authored <style>
// elements avoids re-serializing up to 768 KiB of @font-face CSS on every hot edit and
// ensures faces never inherit a conditional, disabled, alternate or non-CSS style.
export function inlineGoogleFonts(html: string, css: string): string {
  const { urls, edits, insertAt } = googleFontReferences(html)
  // The faces are fx0's own serialization; anything that could close the element is dropped.
  if (urls.length && css && !css.includes('<') && insertAt >= 0) {
    edits.push({ start: insertAt, end: insertAt, text: `<style data-fx0-fonts>${css}</style>` })
  }
  return edits.length ? applyEdits(html, edits) : html
}

// The embedded value lands unquoted in CSS url() and quoted in attributes, so it must
// be a base64 data: image, whose characters need no escaping in either.
const EMBEDDED_IMAGE = /^data:image\/(?:png|jpeg|gif|webp|avif);base64,[A-Za-z0-9+/]+={0,2}$/
export const BLANK_IMAGE = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'
// A marker the wrapper replaces with its image (see markRemoteImages in remote-image.ts).
const IMAGE_MARKER = /^fx0-image-[0-9a-f]{32}-\d{1,2}$/
function embeddedImage(value: string): string {
  return EMBEDDED_IMAGE.test(value) || IMAGE_MARKER.test(value) ? value : BLANK_IMAGE
}

function largestCandidate(value: string): string | null {
  const candidates = remoteSrcset(value)
  if (!candidates) return null
  const size = ({ descriptor }: SrcsetCandidate) => Number.parseFloat(descriptor) || 1
  return candidates.reduce((best, candidate) => (size(candidate) > size(best) ? candidate : best)).url
}

// In a style attribute the browser decodes character references first, so quotes may
// be spelled as references there.
const ATTRIBUTE_QUOTES = ['"', "'", '&quot;', '&#34;', '&#x22;', '&apos;', '&#39;', '&#x27;']
const STYLE_QUOTES = ['"', "'"]

// The url() tokens in a CSS range whose argument is a remote image URL, skipping
// comments and strings. An argument with a CSS escape is left alone (and stays blocked).
// `lower` is the whole source ASCII-lowercased once by the caller; every scan runs on a slice of `range`.
function cssUrlEdits(source: string, lower: string, range: SourceRange, inAttribute: boolean): (SourceRange & { url: string })[] {
  const lowerSlice = lower.slice(range.start, range.end)
  if (!lowerSlice.includes('url(')) return []
  const slice = source.slice(range.start, range.end)
  const limit = slice.length
  const quotes = inAttribute ? ATTRIBUTE_QUOTES : STYLE_QUOTES
  const quoteAt = (index: number) => quotes.find((quote) => lowerSlice.startsWith(quote, index))
  // The next ")" at or after a position, remembered: positions only grow, so the
  // whole slice is searched once however many url( tokens never close.
  let nextClose = -1
  const closeAfter = (index: number) => {
    if (nextClose < index) {
      nextClose = slice.indexOf(')', index)
      if (nextClose < 0) nextClose = Number.POSITIVE_INFINITY
    }
    return nextClose
  }
  const edits: (SourceRange & { url: string })[] = []
  let index = 0
  while (index < limit) {
    if (lowerSlice.startsWith('/*', index)) {
      const close = lowerSlice.indexOf('*/', index + 2)
      index = close < 0 ? limit : close + 2
      continue
    }
    const quote = quoteAt(index)
    if (quote) {
      index = stringEnd(lowerSlice, index + quote.length, quote, limit)
      continue
    }
    if (lowerSlice.startsWith('url(', index) && !/[\w-]/.test(lowerSlice[index - 1] ?? '')) {
      const token = cssUrlToken(slice, lowerSlice, index + 4, limit, quoteAt, closeAfter)
      if (token) {
        const value = (inAttribute ? decodeAttribute(token.value) : token.value).trim()
        const url = value.includes('\\') ? null : imageReference(value)
        if (url) edits.push({ start: range.start + index, end: range.start + token.end, url })
        index = token.end
        continue
      }
    }
    index++
  }
  return edits
}

function stringEnd(lower: string, index: number, quote: string, limit: number): number {
  while (index < limit) {
    if (lower[index] === '\\') index += 2
    else if (lower.startsWith(quote, index)) return index + quote.length
    else index++
  }
  return limit
}

function cssUrlToken(source: string, lower: string, index: number, limit: number, quoteAt: (index: number) => string | undefined, closeAfter: (index: number) => number) {
  while (index < limit && /\s/.test(source[index])) index++
  const quote = quoteAt(index)
  let value: string
  if (quote) {
    const close = stringEnd(lower, index + quote.length, quote, limit)
    value = source.slice(index + quote.length, close - quote.length)
    index = close
    while (index < limit && /\s/.test(source[index])) index++
  } else {
    const close = closeAfter(index)
    if (close >= limit) return null
    value = source.slice(index, close)
    index = close
  }
  return source[index] === ')' ? { value, end: index + 1 } : null
}

function findSingleTagBounds(
  normalized: string,
  tag: string,
): { openStart: number; openEnd: number; closeStart: number; closeEnd: number } | null {
  const openNeedle = `<${tag}`
  let openStart = -1
  let openEnd = -1
  for (let cursor = 0; ; ) {
    const start = normalized.indexOf(openNeedle, cursor)
    if (start < 0) break
    const after = start + openNeedle.length
    const boundary = normalized[after]
    if (boundary === '>' || (boundary !== undefined && /\s/.test(boundary))) {
      const end = boundary === '>' ? after : normalized.indexOf('>', after + 1)
      if (end < 0) break
      if (openStart >= 0) return null
      openStart = start
      openEnd = end + 1
      cursor = openEnd
    } else {
      cursor = after
    }
  }
  if (openStart < 0) return null

  const closeNeedle = `</${tag}`
  let closeStart = -1
  let closeEnd = -1
  for (let cursor = 0; ; ) {
    const start = normalized.indexOf(closeNeedle, cursor)
    if (start < 0) break
    let after = start + closeNeedle.length
    while (after < normalized.length && /\s/.test(normalized[after])) after++
    if (normalized[after] === '>') {
      if (closeStart >= 0) return null
      closeStart = start
      closeEnd = after + 1
      cursor = closeEnd
    } else {
      cursor = start + closeNeedle.length
    }
  }
  if (closeStart < 0) return null
  return { openStart, openEnd, closeStart, closeEnd }
}

export function validateDesignArtifactHtml(html: string, { remoteImages = remoteImagesEnabled() } = {}): DesignArtifactValidation {
  const source = normalizeDesignArtifactHtml(html)
  const bytes = Buffer.byteLength(source, 'utf8')
  if (bytes > MAX_DESIGN_ARTIFACT_BYTES) {
    return { ok: false, error: 'design artifact exceeds 512 KiB' }
  }

  if (source.includes('<!--')) {
    return { ok: false, error: 'design artifact must not contain HTML comments' }
  }
  if (!source.startsWith(DOCTYPE)) {
    return { ok: false, error: `design artifact must start with <!doctype html>, but it starts with ${visibleStart(source)}` }
  }
  const afterDoctype = source.slice(DOCTYPE.length)
  if (/<(?:!|\?)/.test(afterDoctype)) {
    return { ok: false, error: 'design artifact must not contain markup declarations' }
  }

  const normalized = asciiLower(source)
  const htmlBounds = findSingleTagBounds(normalized, 'html')
  if (!htmlBounds) return { ok: false, error: 'design artifact must contain exactly one <html> element' }
  const headBounds = findSingleTagBounds(normalized, 'head')
  if (!headBounds) return { ok: false, error: 'design artifact must contain exactly one <head> element' }
  const bodyBounds = findSingleTagBounds(normalized, 'body')
  if (!bodyBounds) return { ok: false, error: 'design artifact must contain exactly one <body> element' }

  if (
    htmlBounds.openEnd > headBounds.openStart ||
    headBounds.openEnd > headBounds.closeStart ||
    headBounds.closeEnd > bodyBounds.openStart ||
    bodyBounds.openEnd > bodyBounds.closeStart ||
    bodyBounds.closeEnd > htmlBounds.closeStart ||
    normalized.slice(htmlBounds.closeEnd).trim().length > 0
  ) {
    return { ok: false, error: 'design artifact must be one complete html document with head and body' }
  }

  for (const tag of getParsedTags(source, normalized).tags) {
    const error = validateTag(tag, remoteImages)
    if (error) return { ok: false, error }
  }

  return { ok: true, bytes, html: source }
}
