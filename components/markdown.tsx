'use client'

import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { memo, useMemo } from 'react'

const REMARK_PLUGINS = [remarkGfm]
const REFERENCE_DEF_RE = /^ {0,3}\[[^\]]+\]:/m
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/
const INDENTED_RE = /^(?: {2,}|\t)/

// Split on top-level blank lines outside fenced code blocks so streaming deltas
// only re-parse the trailing block. Documents containing link or footnote
// reference definitions stay intact so cross-block lookups continue to resolve.
export function splitMarkdownBlocks(source: string): string[] {
  if (!source) return []
  if (REFERENCE_DEF_RE.test(source)) return [source]

  const blocks: string[] = []
  let blockStart = 0
  let hasContent = false
  let pendingSplit = -1
  let fenceChar = ''
  let fenceLen = 0
  let pos = 0

  while (pos < source.length) {
    const nl = source.indexOf('\n', pos)
    const lineEnd = nl === -1 ? source.length : nl
    const rawLine = source.slice(pos, lineEnd)
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    const nextPos = nl === -1 ? source.length : nl + 1

    if (fenceLen > 0) {
      const close = FENCE_CLOSE_RE.exec(line)
      if (close && close[1][0] === fenceChar && close[1].length >= fenceLen) {
        fenceChar = ''
        fenceLen = 0
      }
    } else if (line.trim().length === 0) {
      if (pendingSplit === -1 && hasContent) pendingSplit = pos
    } else {
      if (pendingSplit !== -1) {
        if (!INDENTED_RE.test(line)) {
          blocks.push(source.slice(blockStart, pendingSplit))
          blockStart = pos
        }
        pendingSplit = -1
      }
      hasContent = true
      const open = FENCE_OPEN_RE.exec(line)
      if (open && !(open[1][0] === '`' && open[2].includes('`'))) {
        fenceChar = open[1][0]
        fenceLen = open[1].length
      }
    }
    pos = nextPos
  }

  if (hasContent && blockStart < source.length) blocks.push(source.slice(blockStart))
  return blocks
}

const MarkdownBlock = memo(function MarkdownBlock({ content }: { content: string }) {
  return <ReactMarkdown remarkPlugins={REMARK_PLUGINS}>{content}</ReactMarkdown>
})

export default memo(function Markdown({ children }: { children: string }) {
  const blocks = useMemo(() => splitMarkdownBlocks(children), [children])
  return (
    <div className="md">
      {blocks.map((block, index) => (
        <MarkdownBlock key={index} content={block} />
      ))}
    </div>
  )
})
