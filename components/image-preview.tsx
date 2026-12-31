'use client'

import { memo, useState } from 'react'
import { Dialog, DialogContent, DialogTitle } from './ui/dialog'

export default memo(function ImagePreview({ src, alt, className, fitWindow = false }: {
  src: string
  alt: string
  className: string
  fitWindow?: boolean
}) {
  const [open, setOpen] = useState(false)
  // History keeps only small JPEGs of attachments. Enlarge those at most 2×.
  const [width, setWidth] = useState<number>()
  return (
    <>
      <button
        type="button"
        aria-label={`View ${alt.charAt(0).toLowerCase()}${alt.slice(1)}`}
        onClick={() => setOpen(true)}
        className="block cursor-zoom-in outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={src} alt={alt} decoding="async" loading="lazy" className={className} />
      </button>
      {open && (
        <Dialog open onOpenChange={setOpen}>
          <DialogContent
            aria-describedby={undefined}
            onClick={() => setOpen(false)}
            className={`cursor-zoom-out border-0 bg-transparent p-0 shadow-none ${
              fitWindow ? 'w-[calc(100vw-2rem)] max-w-none' : 'w-auto max-w-[calc(100vw-2rem)]'
            }`}
          >
            <DialogTitle className="sr-only">{alt}</DialogTitle>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={src}
              alt={alt}
              onLoad={fitWindow ? undefined : (event) => setWidth(event.currentTarget.naturalWidth * 2)}
              style={!fitWindow && width ? { width } : undefined}
              className={fitWindow ? 'h-[calc(100dvh-2rem)] w-full object-contain' : 'h-auto max-h-[calc(100dvh-4rem)] max-w-full object-contain'}
            />
          </DialogContent>
        </Dialog>
      )}
    </>
  )
})
