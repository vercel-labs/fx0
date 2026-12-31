import { checkDesignMdUpload, DESIGN_MD_CATALOG, DESIGN_MD_MAX_BYTES } from '../lib/design-md'
import { PROMPT_TEXT_MAX_BYTES } from '../lib/prompt-limits'
import { parseImageSource } from '../lib/image-source'
import type { AttachedImage, DesignMdPick } from './composer'

export interface GuestDraft {
  text: string
  images: AttachedImage[]
  designMd?: DesignMdPick | null
  // Set when sign-in interrupted a send: the prompt goes out once the visitor is back.
  submit?: boolean
}

export const GUEST_DRAFT_KEY = 'fx0-guest-draft:v2'
export const GUEST_DRAFT_TTL = 15 * 60 * 1000
// Escaping can double the text's and the design.md's bytes in JSON.
export const GUEST_DRAFT_MAX_BYTES = 3 * 1024 * 1024 + 2 * PROMPT_TEXT_MAX_BYTES + 2 * DESIGN_MD_MAX_BYTES
const TEXT_CAP = PROMPT_TEXT_MAX_BYTES
const IMAGE_CAP = 3 * 1024 * 1024

type DraftStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
type StoredImage = { data: string; mimeType: string; source?: ReturnType<typeof parseImageSource> }
const encoder = new TextEncoder()
const exceedsBytes = (text: string, limit: number) => text.length > limit || (text.length * 3 > limit && encoder.encode(text).byteLength > limit)
const MIME_TYPE_RE = /^image\/[a-z0-9.+-]{1,64}$/
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/
const exactKeys = (value: object, keys: string[]) => Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key))

function validateImages(rawImages: unknown, strictKeys: boolean): StoredImage[] | null {
  if (!Array.isArray(rawImages) || rawImages.length > 8) return null
  let imageBytes = 0
  const images: StoredImage[] = []
  for (const image of rawImages) {
    if (!image || typeof image !== 'object') return null
    if (strictKeys && !(exactKeys(image, ['data', 'mimeType']) || exactKeys(image, ['data', 'mimeType', 'source']))) return null
    const { data, mimeType, source: rawSource } = image as { data: unknown; mimeType: unknown; source?: unknown }
    if (typeof data !== 'string' || typeof mimeType !== 'string' || !MIME_TYPE_RE.test(mimeType)) return null
    if (!data || !BASE64_RE.test(data) || data.length % 4 !== 0) return null
    imageBytes += data.length
    if (imageBytes > IMAGE_CAP) return null
    const source = parseImageSource(rawSource)
    images.push(source ? { data, mimeType, source } : { data, mimeType })
  }
  return images
}

// Store only unsent input, never identity, tokens, session IDs or conversation history.
export function parseGuestDraft(raw: string, now = Date.now()): GuestDraft | null {
  if (exceedsBytes(raw, GUEST_DRAFT_MAX_BYTES)) return null
  try {
    const value = JSON.parse(raw)
    if (!value || typeof value !== 'object' || !exactKeys(value, ['version', 'expiresAt', 'text', 'images', 'designMd', 'submit'])) return null
    if (typeof value.submit !== 'boolean') return null
    const designMd = parseDesignMd(value.designMd)
    if (designMd === undefined) return null
    if (value.version !== 2 || !Number.isFinite(value.expiresAt) || value.expiresAt <= now || value.expiresAt > now + GUEST_DRAFT_TTL) return null
    if (typeof value.text !== 'string' || exceedsBytes(value.text, TEXT_CAP)) return null
    const stored = validateImages(value.images, true)
    if (!stored) return null
    const images: AttachedImage[] = stored.map(({ data, mimeType, source }) => ({
      data, mimeType, preview: `data:${mimeType};base64,${data}`, ...(source ? { source } : {}),
    }))
    return { text: value.text, images, designMd, submit: value.submit }
  } catch {
    return null
  }
}

// A catalog pick by id, or an upload that passes the same check as the picker.
// undefined means invalid; null means none.
function parseDesignMd(value: unknown): DesignMdPick | null | undefined {
  if (value === null) return null
  if (!value || typeof value !== 'object') return undefined
  if (exactKeys(value, ['id', 'name'])) {
    const { id, name } = value as { id: unknown; name: unknown }
    const option = DESIGN_MD_CATALOG.find((entry) => entry.id === id)
    return option && name === option.name ? { id: option.id, name: option.name } : undefined
  }
  if (exactKeys(value, ['name', 'text'])) {
    const { name, text } = value as { name: unknown; text: unknown }
    const checked = checkDesignMdUpload(name, text)
    return 'error' in checked || checked.name !== name ? undefined : { name: checked.name, text: checked.text }
  }
  return undefined
}

export function saveGuestDraft(storage: DraftStorage, draft: GuestDraft, now = Date.now()): boolean {
  try {
    storage.removeItem(GUEST_DRAFT_KEY)
    const submit = draft.submit ?? false
    const expiresAt = now + GUEST_DRAFT_TTL
    if (!Number.isFinite(now) || !Number.isFinite(expiresAt) || expiresAt <= now || typeof submit !== 'boolean') return false
    if (typeof draft.text !== 'string' || exceedsBytes(draft.text, TEXT_CAP)) return false
    const designMd = parseDesignMd(draft.designMd ?? null)
    if (designMd === undefined) return false
    const images = validateImages(draft.images, false)
    if (!images) return false
    const raw = JSON.stringify({
      version: 2, expiresAt, text: draft.text,
      images, designMd, submit,
    })
    if (exceedsBytes(raw, GUEST_DRAFT_MAX_BYTES)) return false
    storage.setItem(GUEST_DRAFT_KEY, raw)
    return true
  } catch {
    return false
  }
}

export function takeGuestDraft(storage: DraftStorage, now = Date.now()): GuestDraft | null {
  try {
    const raw = storage.getItem(GUEST_DRAFT_KEY)
    storage.removeItem(GUEST_DRAFT_KEY)
    return raw ? parseGuestDraft(raw, now) : null
  } catch {
    return null
  }
}

export function clearGuestDraft(storage: DraftStorage): void {
  try { storage.removeItem(GUEST_DRAFT_KEY) } catch { /* Storage is optional. */ }
}
