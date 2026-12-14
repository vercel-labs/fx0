'use client'

import { createContext, useContext, useEffect, useState } from 'react'
import ImagePreview from './image-preview'

export interface CapturePreview {
  sessionId: string
  turnId: number
  toolCallId: string
  images: Blob[]
}

export const CapturePreviews = createContext<CapturePreview[]>([])

export default function ScreenshotPreview({ turnId, toolCallId }: { turnId?: number; toolCallId: string }) {
  const previews = useContext(CapturePreviews)
  const images = previews.findLast((shot) => shot.turnId === turnId && shot.toolCallId === toolCallId)?.images
  const [urls, setUrls] = useState<string[]>([])

  useEffect(() => {
    const sources = images?.map((image) => URL.createObjectURL(image)) ?? []
    setUrls(sources)
    return () => sources.forEach((url) => URL.revokeObjectURL(url))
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
