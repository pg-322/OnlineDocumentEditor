import { useCallback, useEffect, useRef, useState } from "react"
import { CaseSensitive, ChevronDown, ChevronUp, X } from "lucide-react"
import {
  clearHighlight,
  findMatches,
  indexedText,
  inlineFormatAt,
  scrollToIndex,
  setHighlight,
} from "../lib/rangeHighlight"
import styles from "../styles/FindReplaceBar.module.css"

export default function FindReplaceBar({ quill, canEdit, onClose, initialTerm = "" }) {
  const [term, setTerm] = useState(initialTerm)
  const [replacement, setReplacement] = useState("")
  const [matchCase, setMatchCase] = useState(false)
  const [matches, setMatches] = useState([])
  const [current, setCurrent] = useState(0)
  const findRef = useRef(null)

  useEffect(() => {
    findRef.current?.focus()
    findRef.current?.select()
  }, [])

  const recompute = useCallback(() => {
    const found = findMatches(indexedText(quill), term, matchCase)
    setMatches(found)
    setCurrent((c) => (found.length ? Math.min(c, found.length - 1) : 0))
  }, [quill, term, matchCase])

  // Recompute on term/case change and whenever the document changes.
  useEffect(() => {
    recompute()
    let timer
    const onChange = () => {
      clearTimeout(timer)
      timer = setTimeout(recompute, 150)
    }
    quill.on("text-change", onChange)
    return () => {
      clearTimeout(timer)
      quill.off("text-change", onChange)
    }
  }, [quill, recompute])

  // Paint highlights + scroll the active match into view.
  useEffect(() => {
    const len = term.length
    setHighlight("find-match", quill, matches.map((index) => ({ index, length: len })))
    if (matches[current] !== undefined) {
      setHighlight("find-current", quill, [{ index: matches[current], length: len }])
      scrollToIndex(quill, matches[current])
    } else {
      clearHighlight("find-current")
    }
  }, [quill, matches, current, term])

  useEffect(
    () => () => {
      clearHighlight("find-match")
      clearHighlight("find-current")
    },
    []
  )

  const step = (dir) => {
    if (!matches.length) return
    setCurrent((c) => (c + dir + matches.length) % matches.length)
  }

  const replaceAt = (index) => {
    const fmt = inlineFormatAt(quill, index)
    quill.deleteText(index, term.length, "user")
    if (replacement) quill.insertText(index, replacement, fmt, "user")
  }

  const replaceOne = () => {
    if (!canEdit || matches[current] === undefined) return
    replaceAt(matches[current])
  }

  const replaceAll = () => {
    if (!canEdit || !matches.length) return
    // From the end so earlier indexes stay valid.
    ;[...matches].reverse().forEach(replaceAt)
  }

  const onKeyDown = (e) => {
    if (e.key === "Enter") {
      e.preventDefault()
      step(e.shiftKey ? -1 : 1)
    } else if (e.key === "Escape") {
      e.preventDefault()
      onClose()
    }
  }

  const label = !term ? "" : matches.length ? `${current + 1} of ${matches.length}` : "No results"

  return (
    <div className={styles.bar} role="search" aria-label="Find and replace">
      <div className={styles.field}>
        <input
          ref={findRef}
          className={styles.input}
          value={term}
          onChange={(e) => {
            setTerm(e.target.value)
            setCurrent(0)
          }}
          onKeyDown={onKeyDown}
          placeholder="Find"
          aria-label="Find"
        />
        <span className={styles.count} aria-live="polite">
          {label}
        </span>
        <button
          type="button"
          className="icon-btn"
          aria-pressed={matchCase}
          onClick={() => setMatchCase((m) => !m)}
          aria-label="Match case"
          title="Match case"
        >
          <CaseSensitive size={16} />
        </button>
      </div>

      {canEdit && (
        <div className={styles.field}>
          <input
            className={styles.input}
            value={replacement}
            onChange={(e) => setReplacement(e.target.value)}
            onKeyDown={(e) => e.key === "Escape" && onClose()}
            placeholder="Replace with"
            aria-label="Replace with"
          />
        </div>
      )}

      <div className={styles.actions}>
        <button type="button" className="icon-btn" onClick={() => step(-1)} disabled={!matches.length} aria-label="Previous match" title="Previous (Shift+Enter)">
          <ChevronUp size={16} />
        </button>
        <button type="button" className="icon-btn" onClick={() => step(1)} disabled={!matches.length} aria-label="Next match" title="Next (Enter)">
          <ChevronDown size={16} />
        </button>
        {canEdit && (
          <>
            <button type="button" className="btn btn-sm" onClick={replaceOne} disabled={!matches.length}>
              Replace
            </button>
            <button type="button" className="btn btn-sm" onClick={replaceAll} disabled={!matches.length}>
              Replace all
            </button>
          </>
        )}
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Close find and replace" title="Close (Esc)">
          <X size={16} />
        </button>
      </div>
    </div>
  )
}
