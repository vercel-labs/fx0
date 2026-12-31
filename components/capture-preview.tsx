'use client'

import { createContext, useContext, useEffect, useState } from 'react'
import { isCaptureMimeType } from '../lib/capture-protocol'
import ImagePreview from './image-preview'

export interface CapturePreview {
  sessionId: string
  turnId: number
  toolCallId: string
  images: Blob[]
}

export const CapturePreviews = createContext<CapturePreview[]>([])

// Re-encode sandbox-supplied Blobs through createImageBitmap + canvas before creating an
// app-origin object URL, so a raster/HTML polyglot or spoofed MIME type (e.g. text/html)
// can never execute if the user opens the screenshot in a new tab (fx0/3).
async function sanitizeScreenshotBlob(blob: Blob): Promise<Blob | null> {
  if (!(blob instanceof Blob) || !isCaptureMimeType(blob.type) || typeof createImageBitmap !== 'function') return null
  const normalized = new Blob([await blob.arrayBuffer()], { type: blob.type })
  let bitmap: ImageBitmap | null = null
  try {
    bitmap = await createImageBitmap(normalized)
    if (bitmap.width < 1 || bitmap.height < 1) return null
    const canvas = document.createElement('canvas')
    canvas.width = bitmap.width
    canvas.height = bitmap.height
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    ctx.drawImage(bitmap, 0, 0)
    const targetType = blob.type === 'image/png' ? 'image/png' : blob.type === 'image/webp' ? 'image/webp' : 'image/jpeg'
    const clean = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, targetType, 0.92))
    return clean && isCaptureMimeType(clean.type) ? clean : null
  } catch {
    return null
  } finally {
    bitmap?.close()
  }
}

export default function ScreenshotPreview({ turnId, toolCallId }: { turnId?: number; toolCallId: string }) {
  const previews = useContext(CapturePreviews)
  const images = previews.findLast((shot) => shot.turnId === turnId && shot.toolCallId === toolCallId)?.images
  const [urls, setUrls] = useState<string[]>([])

  useEffect(() => {
    if (!images?.length) {
      setUrls([])
      return
    }
    let cancelled = false
    let sources: string[] = []
    void Promise.all(images.map(sanitizeScreenshotBlob)).then((cleaned) => {
      if (cancelled) return
      sources = cleaned.filter((blob): blob is Blob => blob !== null).map((blob) => URL.createObjectURL(blob))
      setUrls(sources)
    })
    return () => {
      cancelled = true
      sources.forEach((url) => URL.revokeObjectURL(url))
    }
  }, [images])

  if (!images || !urls.length) return null
  return (
    <div className="flex flex-wrap gap-2 px-2 pb-2">
      {urls.map((src, index) => (
        <ImagePreview
          key={src}
          src={src}
          alt={urls.length === 1 ? 'Design screenshot' : `Design screenshot, part ${index + 1} of ${urls.length}`}
          fitWindow
          className="h-30 max-w-60 rounded-md border border-border object-contain"
        />
      ))}
    </div>
  )
}
