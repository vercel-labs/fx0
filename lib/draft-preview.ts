const DRAFT_CSP = "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:; base-uri 'none'; form-action 'none'"
export const EMPTY_DRAFT_DOCUMENT = `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${DRAFT_CSP}"><meta name="color-scheme" content="light dark"></head><body></body></html>`

const HTML_NS = 'http://www.w3.org/1999/xhtml'
const BLOCKED_SELECTOR = 'meta,base,script,noscript,template,iframe,frame,object,embed,form,animate,set,animateMotion,animateTransform'
const SHADOWROOT_ATTRIBUTE = /^shadowroot/i
const CLOSE_SCRIPT = /<\/script(?=[\t\n\f\r />])/gi
const CLOSE_STYLE = /<\/style(?=[\t\n\f\r />])/gi
const DATA_URL = /^data:/i
const DATA_IMAGE_URL = /^data:image\//i

// A template parses inertly but drops html/body wrappers. Capture their opening
// attributes separately, respecting quoted '>' and skipping raw script/style text.
function rootAttributes(html: string): Map<string, string> {
  const roots = new Map<string, string>()
  const tags = /<!--[\s\S]*?(?:-->|$)|<([a-z][a-z0-9:-]*)(?=[\t\n\f\r />])/gi
  for (let match; (match = tags.exec(html));) {
    if (!match[1]) continue
    let end = tags.lastIndex
    let quote = ''
    for (; end < html.length; end++) {
      const char = html[end]
      if (quote) { if (char === quote) quote = '' }
      else if (char === '"' || char === "'") quote = char
      else if (char === '>') break
    }
    if (end === html.length) break
    const name = match[1].toLowerCase()
    if ((name === 'html' || name === 'body') && !roots.has(name)) {
      roots.set(name, html.slice(tags.lastIndex, end))
      if (roots.size === 2) break
    }
    if (name === 'script' || name === 'style') {
      const closePattern = name === 'script' ? CLOSE_SCRIPT : CLOSE_STYLE
      closePattern.lastIndex = end + 1
      const closing = closePattern.exec(html)
      tags.lastIndex = closing ? closing.index : html.length
    } else tags.lastIndex = end + 1
  }
  return roots
}

// A remote image has no network in the draft; it shows this soft 16:9 block until the
// published design embeds the real one, never the browser's broken-image icon.
const DRAFT_IMAGE_PLACEHOLDER = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="900"><rect width="100%" height="100%" fill="#808080" fill-opacity="0.15"/></svg>')}`

let cachedDocGetters: {
  documentElement: () => HTMLElement
  head: () => HTMLHeadElement | null
  body: () => HTMLElement | null
} | null = null

function docGetters() {
  if (!cachedDocGetters) {
    cachedDocGetters = {
      documentElement: Object.getOwnPropertyDescriptor(Document.prototype, 'documentElement')!.get as () => HTMLElement,
      head: Object.getOwnPropertyDescriptor(Document.prototype, 'head')!.get as () => HTMLHeadElement | null,
      body: Object.getOwnPropertyDescriptor(Document.prototype, 'body')!.get as () => HTMLElement | null,
    }
  }
  return cachedDocGetters
}

function getDocumentElement(doc: Document): HTMLElement {
  return docGetters().documentElement.call(doc)
}

function getDocumentHead(doc: Document): HTMLHeadElement | null {
  return docGetters().head.call(doc)
}

function getDocumentBody(doc: Document): HTMLElement | null {
  return docGetters().body.call(doc)
}

function createDocElement<K extends keyof HTMLElementTagNameMap>(doc: Document, tag: K): HTMLElementTagNameMap[K] {
  return Document.prototype.createElement.call(doc, tag) as HTMLElementTagNameMap[K]
}

function clean(element: Element) {
  const image = element.localName === 'img'
  const attrs = element.attributes
  for (let index = attrs.length - 1; index >= 0; index--) {
    const attribute = attrs[index]
    const name = attribute.name.toLowerCase()
    const value = attribute.value.trim()
    if (name.startsWith('on') || SHADOWROOT_ATTRIBUTE.test(attribute.name) || (image && name === 'name') ||
      name === 'target' || name === 'srcdoc' || name === 'srcset' ||
      ((name === 'src' || name === 'poster' || name === 'background') && !DATA_URL.test(value)) ||
      ((name === 'href' || name === 'xlink:href') && !value.startsWith('#') && !(element.localName === 'image' && DATA_IMAGE_URL.test(value)))) {
      element.removeAttribute(attribute.name)
    }
  }
  if (image && !element.hasAttribute('src')) element.setAttribute('src', DRAFT_IMAGE_PLACEHOLDER)
}

function cleanRootAttributes(raw: string | undefined): Element | null {
  if (!raw || !raw.trim()) return null
  const wrapper = createDocElement(document, 'template')
  wrapper.innerHTML = `<div ${raw}></div>`
  const element = wrapper.content.firstElementChild!
  clean(element)
  return element.attributes.length ? element : null
}

function prepareDraft(html: string) {
  const template = createDocElement(document, 'template')
  template.innerHTML = html
  for (const node of template.content.querySelectorAll(BLOCKED_SELECTOR)) node.remove()
  for (const node of template.content.querySelectorAll('*')) clean(node)
  const roots = rootAttributes(html)
  return { template, htmlAttrs: cleanRootAttributes(roots.get('html')), bodyAttrs: cleanRootAttributes(roots.get('body')) }
}

function serializeAttributes(element: Element | null): string {
  if (!element) return ''
  return [...element.attributes].map(attribute => ` ${attribute.name}="${attribute.value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')}"`).join('')
}

/** Model markup cannot execute scripts or fetch resources while being cleaned. */
export function draftDocument(html: string): string {
  const { template, htmlAttrs, bodyAttrs } = prepareDraft(html)
  return `<!doctype html><html${serializeAttributes(htmlAttrs)}><head><meta http-equiv="Content-Security-Policy" content="${DRAFT_CSP}"><meta name="color-scheme" content="light dark"></head><body${serializeAttributes(bodyAttrs)}>${template.innerHTML}</body></html>`
}

function sameNode(a: Node, b: Node): boolean {
  if (a.nodeType !== b.nodeType) return false
  if (a.nodeType !== 1) return true
  const left = a as Element, right = b as Element
  return left.namespaceURI === right.namespaceURI && left.localName === right.localName && left.id === right.id
}

function syncAttributes(element: Element, next: Element | null) {
  const currentAttrs = element.attributes
  const nextAttrs = next?.attributes
  if (currentAttrs.length === 0 && (!nextAttrs || nextAttrs.length === 0)) return
  for (let index = currentAttrs.length - 1; index >= 0; index--) {
    const attr = currentAttrs[index]
    if (!next?.hasAttributeNS(attr.namespaceURI, attr.localName)) element.removeAttributeNS(attr.namespaceURI, attr.localName)
  }
  if (!nextAttrs) return
  for (let index = 0; index < nextAttrs.length; index++) {
    const attr = nextAttrs[index]
    if (element.getAttributeNS(attr.namespaceURI, attr.localName) !== attr.value) {
      element.setAttributeNS(attr.namespaceURI, attr.name, attr.value)
    }
  }
}

function patchChildren(target: Node, source: Node) {
  if (!target.firstChild && !source.firstChild) return
  const owner = target.ownerDocument!
  let keyed: Map<string, Element> | null = null
  for (let child = target.firstChild; child; child = child.nextSibling) {
    if (child.nodeType === 1 && (child as Element).id) {
      keyed ??= new Map()
      keyed.set((child as Element).id, child as Element)
    }
  }
  let current = target.firstChild
  for (let desired = source.firstChild; desired; desired = desired.nextSibling) {
    if (!current || !sameNode(current, desired)) {
      const match = keyed && desired.nodeType === 1 ? keyed.get((desired as Element).id) : undefined
      if (match?.parentNode === target && sameNode(match, desired)) {
        target.insertBefore(match, current)
        current = match
      } else {
        target.insertBefore(Document.prototype.importNode.call(owner, desired, true), current)
        continue
      }
    }
    patchNode(current, desired)
    current = current.nextSibling
  }
  while (current) {
    const removed = current
    current = current.nextSibling
    target.removeChild(removed)
  }
}

function patchNode(target: Node, source: Node) {
  if (target.nodeType !== 1) {
    if (target.nodeValue !== source.nodeValue) target.nodeValue = source.nodeValue
    return
  }
  syncAttributes(target as Element, source as Element)
  patchChildren(target, source)
}

function isExpectedDraftHead(head: HTMLHeadElement): boolean {
  if (head.namespaceURI !== HTML_NS || head.localName !== 'head' || head.attributes.length !== 0 || head.childNodes.length !== 2) return false
  const first = head.childNodes[0] as Element
  const second = head.childNodes[1] as Element
  return first.nodeType === 1 && first.namespaceURI === HTML_NS && first.localName === 'meta' && first.attributes.length === 2 &&
    first.getAttribute('http-equiv') === 'Content-Security-Policy' && first.getAttribute('content') === DRAFT_CSP &&
    second.nodeType === 1 && second.namespaceURI === HTML_NS && second.localName === 'meta' && second.attributes.length === 2 &&
    second.getAttribute('name') === 'color-scheme' && second.getAttribute('content') === 'light dark'
}

function ensureDraftHead(target: Document, root: HTMLElement): HTMLHeadElement {
  let head = getDocumentHead(target)
  if (!head || head.namespaceURI !== HTML_NS || head.localName !== 'head' || head.parentNode !== root) {
    head = createDocElement(target, 'head')
    root.insertBefore(head, root.firstChild)
  }
  if (!isExpectedDraftHead(head)) {
    syncAttributes(head, null)
    const csp = createDocElement(target, 'meta')
    csp.setAttribute('http-equiv', 'Content-Security-Policy')
    csp.setAttribute('content', DRAFT_CSP)
    const scheme = createDocElement(target, 'meta')
    scheme.setAttribute('name', 'color-scheme')
    scheme.setAttribute('content', 'light dark')
    head.replaceChildren(csp, scheme)
  }
  return head
}

// Only sanitized, scriptless markup enters the existing sandboxed document.
// Unchanged elements, styles, scroll position and the browsing context survive.
export function patchDraftDocument(target: Document, html: string): void {
  const { template, htmlAttrs, bodyAttrs } = prepareDraft(html)
  const root = getDocumentElement(target)
  syncAttributes(root, htmlAttrs)
  const head = ensureDraftHead(target, root)
  const rawBody = getDocumentBody(target)
  let body = rawBody?.namespaceURI === HTML_NS && rawBody.localName === 'body' && rawBody.parentNode === root ? rawBody : null
  if (!body) {
    body = createDocElement(target, 'body')
    root.appendChild(body)
  }
  for (let child = root.firstChild; child;) {
    const next = child.nextSibling
    if (child !== head && child !== body) root.removeChild(child)
    child = next
  }
  if (head.nextSibling !== body) root.insertBefore(body, head.nextSibling)
  syncAttributes(body, bodyAttrs)
  patchChildren(body, template.content)
}
