import type { MouseEvent, PointerEvent } from 'react'

// Tracks touch pointerdown so touch taps activate on click (letting scrolls cancel
// the press) without double-firing after mouse or pen pointerdown.
let touchDown = false

// Fires on pointer-down for mouse/pen; touch taps and keyboard clicks (detail 0)
// go through onClick.
export function fastClick(action: () => void) {
  return {
    onPointerDown: (event: PointerEvent) => {
      if (event.pointerType === 'touch') {
        touchDown = true
        return
      }
      touchDown = false
      if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey) return
      action()
    },
    onClick: (event: MouseEvent) => {
      if (event.detail === 0 || touchDown) {
        touchDown = false
        action()
      }
    },
  }
}
