import { useEffect, useRef, useState } from "react"
import Quill from "quill"
import { Bookmark, Clock, RotateCcw, TriangleAlert } from "lucide-react"
import Dialog, { ConfirmDialog } from "./ui/Dialog"
import Avatar from "./ui/Avatar"
import { api } from "../lib/api"
import { fullDate, versionTitle } from "./HistoryPanel"
import styles from "../styles/VersionViewer.module.css"

function Preview({ content }) {
  const ref = useRef(null)
  useEffect(() => {
    const host = ref.current
    const q = new Quill(host, { theme: "snow", readOnly: true, modules: { toolbar: false } })
    q.setContents(content && Array.isArray(content.ops) ? content : [], "silent")
    return () => {
      host.innerHTML = ""
      host.className = styles.previewHost
    }
  }, [content])
  return <div ref={ref} className={styles.previewHost} aria-label="Document as it was in this version" />
}

function Diff({ data }) {
  const { segments, stats } = data
  if (stats.identical) {
    return <div className={styles.same}>No text differences between these two versions.</div>
  }
  return (
    <>
      <div className={styles.stats} aria-label="Summary of changes">
        <span className={styles.statIns}>+{stats.insertedWords} {stats.insertedWords === 1 ? "word" : "words"} added</span>
        <span className={styles.statDel}>−{stats.removedWords} {stats.removedWords === 1 ? "word" : "words"} removed</span>
        {stats.changed > 0 && <span>{stats.changed} {stats.changed === 1 ? "passage" : "passages"} changed</span>}
      </div>
      <div className={styles.diff} role="region" aria-label="Text comparison">
        {segments.map((s, i) =>
          s.type === "insert" ? (
            <ins key={i} className={s.replaced ? styles.insChanged : styles.ins}>
              {s.text}
            </ins>
          ) : s.type === "delete" ? (
            <del key={i} className={s.replaced ? styles.delChanged : styles.del}>
              {s.text}
            </del>
          ) : (
            <span key={i}>{s.text}</span>
          )
        )}
      </div>
      <p className={styles.legend}>
        <ins className={styles.ins}>added</ins> <del className={styles.del}>removed</del> — a removed passage immediately followed by an added one is a change. Formatting-only changes are not shown.
      </p>
    </>
  )
}

/**
 * Read-only look at one revision, with Preview / Changes tabs and a guarded Restore.
 * Nothing here touches the live document until Restore is confirmed.
 */
export default function VersionViewer({ apiBaseUrl, token, documentId, version, previousNumber, canRestore, onClose, onRestore }) {
  const [tab, setTab] = useState("preview")
  const [detail, setDetail] = useState(null)
  const [error, setError] = useState("")
  const [compareWith, setCompareWith] = useState(previousNumber != null ? "previous" : "current")
  const [diff, setDiff] = useState(null)
  const [diffError, setDiffError] = useState("")
  const [diffLoading, setDiffLoading] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [restoring, setRestoring] = useState(false)
  const [restoreError, setRestoreError] = useState("")

  const n = version.versionNumber

  useEffect(() => {
    let cancelled = false
    setDetail(null)
    setError("")
    api(apiBaseUrl, token, `/documents/${documentId}/versions/${n}`)
      .then((d) => !cancelled && setDetail(d))
      .catch((e) => !cancelled && setError(e.message))
    return () => {
      cancelled = true
    }
  }, [apiBaseUrl, token, documentId, n])

  useEffect(() => {
    if (tab !== "changes") return
    let cancelled = false
    setDiff(null)
    setDiffError("")
    setDiffLoading(true)
    const path =
      compareWith === "previous"
        ? `/documents/${documentId}/versions/${previousNumber}/compare?to=${n}`
        : `/documents/${documentId}/versions/${n}/compare?to=current`
    api(apiBaseUrl, token, path)
      .then((d) => !cancelled && setDiff(d))
      .catch((e) => !cancelled && setDiffError(e.message))
      .finally(() => !cancelled && setDiffLoading(false))
    return () => {
      cancelled = true
    }
  }, [tab, compareWith, apiBaseUrl, token, documentId, n, previousNumber])

  const doRestore = async () => {
    setRestoring(true)
    setRestoreError("")
    try {
      await onRestore(version)
    } catch (e) {
      setRestoreError(e.message)
      setConfirming(false)
    } finally {
      setRestoring(false)
    }
  }

  const author = version.editedBy?.name || "an unknown user"

  return (
    <>
      <Dialog
        title={`Version ${n} · ${versionTitle(version)}`}
        onClose={onClose}
        width={920}
        footer={
          <>
            <span className={styles.footNote}>
              {canRestore ? "Restoring adds a new version; nothing is deleted." : "You have view-only access, so you can’t restore versions."}
            </span>
            <button type="button" className="btn" onClick={onClose} data-autofocus>
              Close
            </button>
            {canRestore && (
              <button type="button" className="btn btn-primary" onClick={() => setConfirming(true)} disabled={!detail}>
                <RotateCcw size={14} /> Restore this version…
              </button>
            )}
          </>
        }
      >
        <div className={styles.meta}>
          <span className={`${styles.kind} ${styles[version.kind]}`}>
            {version.kind === "checkpoint" ? <Bookmark size={12} /> : version.kind === "restore" ? <RotateCcw size={12} /> : <Clock size={12} />}
            {version.kind === "checkpoint" ? "Checkpoint" : version.kind === "restore" ? "Restore" : "Automatic"}
          </span>
          <Avatar name={version.editedBy?.name || "?"} src={version.editedBy?.avatar} size={18} />
          <span>{author}</span>
          <span className={styles.dim}>· {fullDate(version)}</span>
          <span className={styles.dim}>· {(version.wordCount || 0).toLocaleString()} words</span>
        </div>

        <div className={styles.tabs} role="tablist">
          <button type="button" role="tab" aria-selected={tab === "preview"} className={styles.tab} onClick={() => setTab("preview")}>
            Preview
          </button>
          <button type="button" role="tab" aria-selected={tab === "changes"} className={styles.tab} onClick={() => setTab("changes")}>
            Changes
          </button>
          {tab === "changes" && (
            <label className={styles.compare}>
              Compare with
              <select className="input" value={compareWith} onChange={(e) => setCompareWith(e.target.value)} aria-label="Compare with">
                {previousNumber != null && <option value="previous">Previous version (v{previousNumber}) → this version</option>}
                <option value="current">This version → current document</option>
              </select>
            </label>
          )}
        </div>

        {restoreError && (
          <div className={styles.error} role="alert">
            <TriangleAlert size={14} /> Couldn’t restore: {restoreError}
          </div>
        )}

        {tab === "preview" && (
          <div className={styles.pane}>
            {error && <div className={styles.error} role="alert">{error}</div>}
            {!error && !detail && <div className={`skeleton ${styles.skel}`} aria-busy="true" />}
            {detail && <Preview content={detail.content} />}
          </div>
        )}

        {tab === "changes" && (
          <div className={styles.pane}>
            {diffLoading && <div className={`skeleton ${styles.skel}`} aria-busy="true" />}
            {diffError && <div className={styles.error} role="alert">{diffError}</div>}
            {diff && <Diff data={diff} />}
          </div>
        )}
      </Dialog>

      {confirming && (
        <ConfirmDialog
          title={`Restore version ${n}?`}
          message={
            <>
              <strong>{versionTitle(version)}</strong> — saved {fullDate(version)} by {author}.
              <br />
              <br />
              The document will be replaced with this version for everyone editing it. <strong>This creates a new version</strong>; your current content is kept in the history first, and no version is deleted or changed.
            </>
          }
          confirmLabel="Restore as new version"
          busy={restoring}
          onConfirm={doRestore}
          onCancel={() => setConfirming(false)}
        />
      )}
    </>
  )
}
