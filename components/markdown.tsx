'use client'

import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { memo, useMemo } from 'react'

const REMARK_PLUGINS = [remarkGfm]
const REFERENCE_DEF_RE = /^ {0,3}\[(?:\\[\s\S]|[^\\[\]]){1,999}\]:/m
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})/
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/
const BLANK_LINE_RE = /^[ \t]*$/
const HTML_BLOCK_RE = /^ {0,3}<[a-zA-Z!?/]/
const INDENTED_FENCE_RE = /^ {1,3}(?:`{3,}|~{3,})/
const CONTAINER_LINE_RE = /^ {0,3}(?:>|[*+-]|\d{1,9}[.)])/
const INDENTED_RE = /^(?: {2,}|\t)/

// Split on top-level blank lines outside fenced code blocks so streaming deltas
// only re-parse the trailing block. Documents containing link or footnote
// reference definitions stay intact so cross-block lookups continue to resolve.
export function splitMarkdownBlocks(source: string): string[] {
  if (!source) return []
  if (source.includes(']:') && REFERENCE_DEF_RE.test(source)) return [source]

  const blocks: string[] = []
  const lineBreak = /\r\n|\r|\n/g
  let blockStart = 0
  let hasContent = false
  let pendingSplit = -1
  let fenceChar = ''
  let fenceLen = 0
  let pos = 0

  while (pos < source.length) {
    lineBreak.lastIndex = pos
    const br = lineBreak.exec(source)
    const lineEnd = br ? br.index : source.length
    const line = source.slice(pos, lineEnd)
    const nextPos = br ? lineEnd + br[0].length : source.length

    if (fenceLen > 0) {
      const close = FENCE_CLOSE_RE.exec(line)
      if (close && close[1][0] === fenceChar && close[1].length >= fenceLen) {
        fenceChar = ''
        fenceLen = 0
      }
    } else if (BLANK_LINE_RE.test(line)) {
      if (pendingSplit === -1 && hasContent) pendingSplit = pos
    } else {
      if (
        HTML_BLOCK_RE.test(line)
        || INDENTED_FENCE_RE.test(line)
        || (CONTAINER_LINE_RE.test(line) && (line.includes('```') || line.includes('~~~')))
      ) {
        return [source]
      }
      if (pendingSplit !== -1) {
        if (!INDENTED_RE.test(line)) {
          blocks.push(source.slice(blockStart, pendingSplit))
          blockStart = pos
        }
        pendingSplit = -1
      }
      hasContent = true
      const open = FENCE_OPEN_RE.exec(line)
      const info = open ? line.slice(open[0].length) : ''
      if (open && !(open[1][0] === '`' && info.includes('`'))) {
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
