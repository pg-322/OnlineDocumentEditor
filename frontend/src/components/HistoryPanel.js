import { useCallback, useEffect, useState } from "react"
import { Bookmark, Clock, RotateCcw, TriangleAlert, RotateCw } from "lucide-react"
import Avatar from "./ui/Avatar"
import { api } from "../lib/api"
import { timeAgo } from "../lib/format"
import styles from "../styles/HistoryPanel.module.css"

const PAGE = 30

export const versionTitle = (v) =>
  v.name || (v.kind === "restore" ? `Restored from version ${v.restoredFrom}` : "Automatic snapshot")

export const fullDate = (v) =>
  new Date(v.createdAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })

function Icon({ kind }) {
  if (kind === "checkpoint") return <Bookmark size={14} />
  if (kind === "restore") return <RotateCcw size={14} />
  return <Clock size={14} />
}

/**
 * Revision list for a document. Revisions are immutable; this panel only
 * reads them, creates checkpoints, and hands the selected one to the viewer.
 */
export default function HistoryPanel({
  apiBaseUrl,
  token,
  documentId,
  refreshKey,
  canEdit,
  offline,
  onOpen,
  onCreateCheckpoint,
  onLoaded,
  selected,
}) {
  const [versions, setVersions] = useState([])
  const [hasMore, setHasMore] = useState(false)
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState("")
  const [namedOnly, setNamedOnly] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    setError("")
    try {
      const data = await api(apiBaseUrl, token, `/documents/${documentId}/versions?limit=${PAGE}`)
      setVersions(data.versions)
      setHasMore(data.hasMore)
    } catch (e) {
      setError(e.message)
    } finally {
      setLoading(false)
    }
  }, [apiBaseUrl, token, documentId])

  useEffect(() => {
    load()
  }, [load, refreshKey])

  useEffect(() => {
    onLoaded && onLoaded(versions)
  }, [versions, onLoaded])

  const more = async () => {
    setLoadingMore(true)
    try {
      const last = versions[versions.length - 1]
      const data = await api(apiBaseUrl, token, `/documents/${documentId}/versions?limit=${PAGE}&before=${last.versionNumber}`)
      setVersions((v) => [...v, ...data.versions])
      setHasMore(data.hasMore)
    } catch (e) {
      setError(e.message)
    } finally {
      setLoadingMore(false)
    }
  }

  const shown = namedOnly ? versions.filter((v) => v.kind === "checkpoint") : versions

  return (
    <div className={styles.wrap}>
      <div className={styles.top}>
        {canEdit && (
          <button type="button" className="btn btn-sm btn-primary" onClick={onCreateCheckpoint} disabled={offline} title={offline ? "Unavailable while offline" : undefined}>
            <Bookmark size={13} /> Save checkpoint
          </button>
        )}
        <label className={styles.check}>
          <input type="checkbox" checked={namedOnly} onChange={(e) => setNamedOnly(e.target.checked)} /> Checkpoints only
        </label>
      </div>

      {loading && (
        <div aria-busy="true" aria-label="Loading history">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className={`skeleton ${styles.skel}`} />
          ))}
        </div>
      )}

      {!loading && error && (
        <div className={styles.error} role="alert">
          <TriangleAlert size={14} /> {error}
          <button type="button" className={styles.retry} onClick={load}>
            <RotateCw size={12} /> Retry
          </button>
        </div>
      )}

      {!loading && !error && shown.length === 0 && (
        <div className={styles.empty}>
          <Clock size={22} />
          <p>{namedOnly ? "No named checkpoints yet" : "No history yet"}</p>
          <span>
            {namedOnly
              ? "Save a checkpoint to mark an important moment."
              : "Revisions appear here as the document is edited. You can also save a named checkpoint."}
          </span>
        </div>
      )}

      {!loading && shown.length > 0 && (
        <ul className={styles.list}>
          {shown.map((v) => (
            <li key={v._id || v.versionNumber}>
              <button
                type="button"
                className={`${styles.item} ${selected === v.versionNumber ? styles.active : ""}`}
                onClick={() => onOpen(v)}
                aria-label={`Open version ${v.versionNumber}: ${versionTitle(v)}, ${fullDate(v)}`}
              >
                <span className={`${styles.icon} ${styles[v.kind] || ""}`}>
                  <Icon kind={v.kind} />
                </span>
                <span className={styles.body}>
                  <span className={styles.title}>{versionTitle(v)}</span>
                  <span className={styles.meta}>
                    <Avatar name={v.editedBy?.name || "?"} src={v.editedBy?.avatar} size={14} />
                    <span className={styles.author}>{v.editedBy?.name || "Unknown"}</span>
                    <span title={fullDate(v)}>· {timeAgo(v.createdAt)}</span>
                  </span>
                  <span className={styles.meta2}>
                    v{v.versionNumber} · {(v.wordCount || 0).toLocaleString()} words
                  </span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}

      {!loading && hasMore && !namedOnly && (
        <button type="button" className="btn btn-sm btn-ghost" style={{ width: "100%", marginTop: 6 }} onClick={more} disabled={loadingMore}>
          {loadingMore ? "Loading…" : "Load older versions"}
        </button>
      )}
      {!loading && hasMore && namedOnly && (
        <p className={styles.note}>Older revisions exist. Turn off “Checkpoints only” and load more to find older checkpoints.</p>
      )}
    </div>
  )
}
