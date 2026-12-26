import { useEffect, useMemo, useRef, useState } from "react"
import { Check, History, ListTree, MessageSquare, RotateCcw, Send, Trash2, X } from "lucide-react"
import HistoryPanel from "./HistoryPanel"
import Avatar from "./ui/Avatar"
import { timeAgo } from "../lib/format"
import styles from "../styles/SidePanel.module.css"

/** Headings of the document, computed from the Quill delta. */
function useOutline(quill) {
  const [items, setItems] = useState([])

  useEffect(() => {
    if (!quill) return
    const compute = () => {
      const out = []
      let index = 0
      let line = ""
      for (const op of quill.getContents().ops) {
        if (typeof op.insert !== "string") {
          index += 1
          line += " "
          continue
        }
        const parts = op.insert.split("\n")
        for (let i = 0; i < parts.length; i++) {
          line += parts[i]
          index += parts[i].length
          if (i < parts.length - 1) {
            const level = op.attributes && op.attributes.header
            if (level && line.trim()) out.push({ level, text: line.trim(), index: index - line.length })
            line = ""
            index += 1 // the newline
          }
        }
      }
      setItems(out)
    }
    let timer
    const schedule = () => {
      clearTimeout(timer)
      timer = setTimeout(compute, 250)
    }
    compute()
    quill.on("text-change", schedule)
    return () => {
      clearTimeout(timer)
      quill.off("text-change", schedule)
    }
  }, [quill])

  return items
}

function Outline({ quill, onJump }) {
  const items = useOutline(quill)
  if (!items.length) {
    return (
      <div className={styles.empty}>
        <ListTree size={22} />
        <p>No headings yet</p>
        <span>Format text as a heading and it will appear here.</span>
      </div>
    )
  }
  return (
    <ul className={styles.outline}>
      {items.map((h) => (
        <li key={`${h.index}-${h.text}`}>
          <button type="button" className={styles.outlineItem} style={{ paddingLeft: 8 + (h.level - 1) * 12 }} onClick={() => onJump(h.index)}>
            {h.text}
          </button>
        </li>
      ))}
    </ul>
  )
}

function CommentCard({ comment, canReply, canDelete, onClick, onReply, onResolve, onDelete }) {
  const [replying, setReplying] = useState(false)
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [acting, setActing] = useState(false)
  const [text, setText] = useState("")
  const [busy, setBusy] = useState(false)
  const name = comment.userId?.name || "Unknown user"

  const send = async () => {
    if (!text.trim()) return
    setBusy(true)
    try {
      await onReply(comment._id, text.trim())
      setText("")
      setReplying(false)
    } finally {
      setBusy(false)
    }
  }

  const act = async (fn) => {
    setActing(true)
    try {
      await fn()
    } finally {
      // only the busy flag: closing the delete confirmation here made it vanish by itself when a resolve/re-open finished meanwhile
      setActing(false)
    }
  }

  return (
    <li className={`${styles.comment} ${comment.resolved ? styles.resolved : ""}`} data-resolved={comment.resolved ? "true" : "false"}>
      <button type="button" className={styles.commentMain} onClick={() => onClick(comment)} aria-label={`Show comment by ${name} in the document`}>
        <span className={styles.commentHead}>
          <Avatar name={name} src={comment.userId?.avatar} size={22} />
          <span className={styles.commentAuthor}>{name}</span>
          <span className={styles.commentTime}>{timeAgo(comment.createdAt)}</span>
        </span>
        <span className={styles.commentText}>{comment.text}</span>
        {comment.orphaned && (
          <span className={styles.orphan} data-testid="orphaned-comment">
            The text this comment was about was removed{comment.quote ? `: “${comment.quote.slice(0, 60)}${comment.quote.length > 60 ? "…" : ""}”` : "."}
          </span>
        )}
      </button>

      {(comment.replies || []).map((r, i) => (
        <div key={r._id || i} className={styles.reply}>
          <span className={styles.commentHead}>
            <Avatar name={r.userId?.name || "?"} src={r.userId?.avatar} size={18} />
            <span className={styles.commentAuthor}>{r.userId?.name || "Unknown user"}</span>
            <span className={styles.commentTime}>{timeAgo(r.createdAt)}</span>
          </span>
          <span className={styles.commentText}>{r.text}</span>
        </div>
      ))}

      {comment.resolved && <span className={styles.resolvedNote}>Resolved</span>}

      <div className={styles.cardActions}>
        {canReply && !replying && !comment.resolved && (
          <button type="button" className={styles.replyLink} onClick={() => setReplying(true)}>
            Reply
          </button>
        )}
        {canReply && (
          <button type="button" className={styles.replyLink} onClick={() => act(() => onResolve(comment._id, !comment.resolved))} disabled={acting}>
            {comment.resolved ? (
              <>
                <RotateCcw size={11} /> Re-open
              </>
            ) : (
              <>
                <Check size={11} /> Resolve
              </>
            )}
          </button>
        )}
        {canDelete &&
          (confirmingDelete ? (
            <span className={styles.confirmDelete} role="alertdialog" aria-label="Confirm deleting this comment thread">
              Delete this thread?
              <button type="button" className={styles.dangerLink} onClick={() => act(async () => { try { await onDelete(comment._id) } finally { setConfirmingDelete(false) } })} disabled={acting}>
                Delete
              </button>
              <button type="button" className={styles.replyLink} onClick={() => setConfirmingDelete(false)} disabled={acting}>
                Cancel
              </button>
            </span>
          ) : (
            <button type="button" className={`${styles.replyLink} ${styles.pushRight}`} onClick={() => setConfirmingDelete(true)} aria-label={`Delete comment by ${name}`} title="Delete comment thread">
              <Trash2 size={11} />
            </button>
          ))}
      </div>

      {canReply &&
        !comment.resolved &&
        replying && (
          <div className={styles.replyBox}>
            <textarea
              className={styles.textarea}
              rows={2}
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder="Reply…"
              aria-label="Reply"
              autoFocus
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) send()
                if (e.key === "Escape") setReplying(false)
              }}
            />
            <div className={styles.row}>
              <button type="button" className="btn btn-sm btn-ghost" onClick={() => setReplying(false)}>
                Cancel
              </button>
              <button type="button" className="btn btn-sm btn-primary" onClick={send} disabled={busy || !text.trim()}>
                <Send size={12} /> Reply
              </button>
            </div>
          </div>
      )}
    </li>
  )
}

export default function SidePanel({
  quill,
  tab,
  onTab,
  onClose,
  comments,
  commentsError,
  canComment,
  draft,
  onDraftText,
  onDraftSubmit,
  onDraftCancel,
  draftBusy,
  onCommentClick,
  onReply,
  onResolve,
  onDeleteComment,
  currentUserId,
  isOwner,
  onJump,
  historyProps,
}) {
  const [showResolved, setShowResolved] = useState(false)
  const draftRef = useRef(null)
  useEffect(() => {
    if (draft && draftRef.current) draftRef.current.focus()
  }, [draft])

  const sorted = useMemo(() => [...(comments || [])].sort((a, b) => (a.position?.index ?? 0) - (b.position?.index ?? 0)), [comments])
  const openCount = sorted.filter((c) => !c.resolved).length
  const resolvedCount = sorted.length - openCount
  const shown = showResolved ? sorted : sorted.filter((c) => !c.resolved)
  const authorId = (c) => String((c.userId && (c.userId._id || c.userId)) || "")

  return (
    <aside className={styles.panel} aria-label="Document panel">
      <div className={styles.tabs} role="tablist">
        <button type="button" role="tab" id="tab-outline" aria-selected={tab === "outline"} aria-controls="panel-outline" className={styles.tab} onClick={() => onTab("outline")}>
          <ListTree size={14} /> Outline
        </button>
        <button type="button" role="tab" id="tab-comments" aria-selected={tab === "comments"} aria-controls="panel-comments" className={styles.tab} onClick={() => onTab("comments")}>
          <MessageSquare size={14} /> Comments
          {openCount > 0 && <span className={styles.badge}>{openCount}</span>}
        </button>
        <button type="button" role="tab" id="tab-history" aria-selected={tab === "history"} aria-controls="panel-history" className={styles.tab} onClick={() => onTab("history")}>
          <History size={14} /> History
        </button>
        <button type="button" className={`icon-btn ${styles.close}`} onClick={onClose} aria-label="Close panel">
          <X size={16} />
        </button>
      </div>

      {tab === "outline" ? (
        <div role="tabpanel" id="panel-outline" aria-labelledby="tab-outline" className={styles.body}>
          <Outline quill={quill} onJump={onJump} />
        </div>
      ) : tab === "history" ? (
        <div role="tabpanel" id="panel-history" aria-labelledby="tab-history" className={styles.body}>
          <HistoryPanel {...historyProps} />
        </div>
      ) : (
        <div role="tabpanel" id="panel-comments" aria-labelledby="tab-comments" className={styles.body}>
          {draft && (
            <div className={styles.draft}>
              <div className={styles.draftLabel}>New comment on the selected text</div>
              <textarea
                ref={draftRef}
                className={styles.textarea}
                rows={3}
                value={draft.text}
                onChange={(e) => onDraftText(e.target.value)}
                placeholder="Write a comment…"
                aria-label="Comment text"
                onKeyDown={(e) => {
                  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) onDraftSubmit()
                  if (e.key === "Escape") onDraftCancel()
                }}
              />
              <div className={styles.row}>
                <button type="button" className="btn btn-sm btn-ghost" onClick={onDraftCancel}>
                  Cancel
                </button>
                <button type="button" className="btn btn-sm btn-primary" onClick={onDraftSubmit} disabled={draftBusy || !draft.text.trim()}>
                  Comment
                </button>
              </div>
            </div>
          )}

          {commentsError && <div className={styles.error} role="alert">{commentsError}</div>}

          {resolvedCount > 0 && (
            <button type="button" className={styles.resolvedToggle} onClick={() => setShowResolved((v) => !v)} aria-pressed={showResolved}>
              {showResolved ? "Hide" : "Show"} resolved ({resolvedCount})
            </button>
          )}

          {shown.length === 0 && !draft && !commentsError ? (
            <div className={styles.empty}>
              <MessageSquare size={22} />
              <p>{sorted.length === 0 ? "No comments yet" : "No open comments"}</p>
              <span>
                {sorted.length > 0
                  ? "All threads are resolved. Use “Show resolved” to review them."
                  : canComment
                    ? "Select some text, then choose Comment in the toolbar."
                    : "You have view-only access to this document."}
              </span>
            </div>
          ) : (
            <ul className={styles.comments}>
              {shown.map((c) => (
                <CommentCard
                  key={c._id}
                  comment={c}
                  canReply={canComment}
                  canDelete={!!isOwner || (!!currentUserId && authorId(c) === String(currentUserId))}
                  onClick={onCommentClick}
                  onReply={onReply}
                  onResolve={onResolve}
                  onDelete={onDeleteComment}
                />
              ))}
            </ul>
          )}
        </div>
      )}
    </aside>
  )
}
