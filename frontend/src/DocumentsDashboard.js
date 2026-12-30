import { useEffect, useMemo, useState } from "react"
import { useNavigate } from "react-router-dom"
import {
  ArrowUpDown,
  Copy,
  FileText,
  Loader2,
  LayoutGrid,
  List,
  MoreHorizontal,
  PanelLeft,
  Plus,
  RotateCw,
  Search,
  Star,
  Trash2,
  TriangleAlert,
  ExternalLink,
} from "lucide-react"
import { useAuth } from "./AuthContext"
import useDocuments from "./hooks/useDocuments"
import AppSidebar from "./components/AppSidebar"
import Menu, { MenuItem } from "./components/ui/Menu"
import { ConfirmDialog } from "./components/ui/Dialog"
import { useToast } from "./components/ui/Toast"
import { timeAgo } from "./lib/format"
import { userIdOf } from "./lib/api"
import styles from "./styles/DocumentsDashboard.module.css"

const TITLES = { all: "All documents", starred: "Starred", owned: "Owned by me", shared: "Shared with me" }
const SORTS = {
  updated: "Last modified",
  title: "Title",
  created: "Date created",
}

function lsGet(key, fallback) {
  try {
    return window.localStorage.getItem(key) || fallback
  } catch {
    return fallback
  }
}
function lsSet(key, value) {
  try {
    window.localStorage.setItem(key, value)
  } catch {
    /* storage unavailable - preference simply isn't remembered */
  }
}

export default function DocumentsDashboard() {
  const { user } = useAuth()
  const { documents, loading, error, reload, remove, setStar, duplicate } = useDocuments()
  const toast = useToast()
  const navigate = useNavigate()

  const [filter, setFilter] = useState("all")
  const [query, setQuery] = useState("")
  const [view, setView] = useState(() => lsGet("ode_view", "grid"))
  const [sort, setSort] = useState(() => lsGet("ode_sort", "updated"))
  const [drawer, setDrawer] = useState(false)
  const [toDelete, setToDelete] = useState(null)
  const [deleting, setDeleting] = useState(false)
  const [busy, setBusy] = useState({}) // { [docId]: "star" | "duplicate" }

  useEffect(() => lsSet("ode_view", view), [view])
  useEffect(() => lsSet("ode_sort", sort), [sort])

  const myId = userIdOf(user)
  const isOwner = (d) => String(d.owner) === String(myId)
  const roleOf = (d) => (d.collaborators || []).find((c) => String(c.userId) === String(myId))?.role

  const counts = useMemo(
    () => ({
      all: documents.length,
      starred: documents.filter((d) => d.starred).length,
      owned: documents.filter(isOwner).length,
      shared: documents.filter((d) => !isOwner(d)).length,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [documents, myId]
  )

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase()
    const list = documents.filter((d) => {
      if (filter === "owned" && !isOwner(d)) return false
      if (filter === "shared" && isOwner(d)) return false
      if (filter === "starred" && !d.starred) return false
      return !q || `${d.title || "Untitled document"} ${d.snippet || ""}`.toLowerCase().includes(q)
    })
    const by = {
      updated: (a, b) => new Date(b.updatedAt) - new Date(a.updatedAt),
      created: (a, b) => new Date(b.createdAt) - new Date(a.createdAt),
      title: (a, b) => (a.title || "Untitled document").localeCompare(b.title || "Untitled document"),
    }[sort]
    return list.sort(by)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [documents, filter, query, sort, myId])

  const confirmDelete = async () => {
    setDeleting(true)
    try {
      await remove(toDelete._id)
      toast.success(`Deleted “${toDelete.title || "Untitled document"}”`)
      setToDelete(null)
    } catch (e) {
      toast.error(e.message)
    } finally {
      setDeleting(false)
    }
  }

  const open = (d) => navigate(`/documents/${d._id}`)

  const withBusy = async (id, kind, fn) => {
    if (busy[id]) return
    setBusy((b) => ({ ...b, [id]: kind }))
    try {
      await fn()
    } finally {
      setBusy((b) => {
        const { [id]: _done, ...rest } = b
        return rest
      })
    }
  }

  const toggleStar = (d) =>
    withBusy(d._id, "star", async () => {
      try {
        await setStar(d._id, !d.starred)
      } catch (e) {
        toast.error(`Couldn’t ${d.starred ? "unstar" : "star"} “${d.title || "Untitled document"}”: ${e.message}`)
      }
    })

  const copyDocument = (d) =>
    withBusy(d._id, "duplicate", async () => {
      try {
        const copy = await duplicate(d._id)
        toast.success(`Created “${copy.title}”`)
      } catch (e) {
        toast.error(`Couldn’t duplicate “${d.title || "Untitled document"}”: ${e.message}`)
      }
    })

  return (
    <div className={styles.shell}>
      <aside className={`${styles.sidebarSlot} ${drawer ? styles.sidebarOpen : ""}`}>
        <AppSidebar
          variant="library"
          filter={filter}
          onFilter={setFilter}
          counts={counts}
          onClose={() => setDrawer(false)}
          closeOnlyMobile
          onNavigate={() => setDrawer(false)}
        />
      </aside>
      {drawer && <div className={styles.scrim} onClick={() => setDrawer(false)} aria-hidden="true" />}

      <div className={styles.main}>
        <header className={styles.toolbar}>
          <button type="button" className={`icon-btn ${styles.menuBtn}`} onClick={() => setDrawer(true)} aria-label="Open sidebar">
            <PanelLeft size={17} />
          </button>
          <h1 className={styles.heading}>{TITLES[filter]}</h1>

          <div className={styles.search}>
            <Search size={14} aria-hidden="true" />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search documents"
              aria-label="Search documents"
            />
          </div>

          <Menu label="Sort documents" trigger={<ArrowUpDown size={16} />}>
            {Object.entries(SORTS).map(([key, label]) => (
              <MenuItem key={key} checked={sort === key} onSelect={() => setSort(key)}>
                {label}
              </MenuItem>
            ))}
          </Menu>

          <div className={styles.segment} role="group" aria-label="View">
            <button type="button" className="icon-btn" aria-pressed={view === "grid"} onClick={() => setView("grid")} aria-label="Grid view" title="Grid view">
              <LayoutGrid size={15} />
            </button>
            <button type="button" className="icon-btn" aria-pressed={view === "list"} onClick={() => setView("list")} aria-label="List view" title="List view">
              <List size={15} />
            </button>
          </div>

          <button type="button" className={`btn btn-primary btn-sm ${styles.newTop}`} onClick={() => navigate("/documents/new")}>
            <Plus size={14} /> <span>New</span>
          </button>
        </header>

        <main className={styles.content}>
          {loading && (
            <div className={view === "grid" ? styles.grid : styles.list} aria-busy="true" aria-label="Loading documents">
              {[0, 1, 2, 3, 4, 5].map((i) => (
                <div key={i} className={`skeleton ${view === "grid" ? styles.skelCard : styles.skelRow}`} />
              ))}
            </div>
          )}

          {!loading && error && (
            <div className={styles.state} role="alert">
              <TriangleAlert size={28} />
              <h2>Couldn’t load your documents</h2>
              <p>{error}</p>
              <button type="button" className="btn" onClick={reload}>
                <RotateCw size={14} /> Try again
              </button>
            </div>
          )}

          {!loading && !error && visible.length === 0 && (
            <div className={styles.state}>
              <FileText size={30} />
              {documents.length === 0 ? (
                <>
                  <h2>Create your first document</h2>
                  <p>Start writing, then invite teammates to edit with you in real time.</p>
                  <button type="button" className="btn btn-primary" onClick={() => navigate("/documents/new")}>
                    <Plus size={15} /> New document
                  </button>
                </>
              ) : (
                <>
                  <h2>{query ? "No matching documents" : filter === "starred" ? "No starred documents" : filter === "shared" ? "Nothing shared with you yet" : "No documents here yet"}</h2>
                  <p>
                    {query
                      ? `Nothing matches “${query}”.`
                      : filter === "starred"
                        ? "Star a document to keep it handy here."
                        : filter === "shared"
                          ? "Documents other people share with you will appear here."
                          : "Documents you own will appear here."}
                  </p>
                  {query && (
                    <button type="button" className="btn" onClick={() => setQuery("")}>
                      Clear search
                    </button>
                  )}
                </>
              )}
            </div>
          )}

          {!loading && !error && visible.length > 0 && (
            <ul className={view === "grid" ? styles.grid : styles.list}>
              {visible.map((d) => {
                const mine = isOwner(d)
                return (
                  <li key={d._id} className={view === "grid" ? styles.card : styles.row}>
                    <button type="button" className={styles.cardMain} onClick={() => open(d)}>
                      <span className={styles.thumb} aria-hidden="true">
                        {view === "grid" && d.snippet ? (
                          <span className={styles.snippet}>{d.snippet}</span>
                        ) : (
                          <FileText size={view === "grid" ? 30 : 18} strokeWidth={1.4} />
                        )}
                      </span>
                      <span className={styles.info}>
                        <span className={styles.title}>{d.title || "Untitled document"}</span>
                        <span className={styles.meta}>
                          {!mine && <span className={styles.badge}>{roleOf(d) === "viewer" ? "View only" : "Shared"}</span>}
                          Edited {timeAgo(d.updatedAt)}
                          {d.wordCount > 0 && <span className={styles.words}>· {d.wordCount.toLocaleString()} words</span>}
                        </span>
                        {view === "list" && d.snippet && <span className={styles.listSnippet}>{d.snippet}</span>}
                      </span>
                    </button>
                    {busy[d._id] && (
                      <span className={styles.busy} role="status" aria-label={busy[d._id] === "duplicate" ? "Duplicating" : "Updating star"}>
                        <Loader2 size={14} className={styles.spin} />
                      </span>
                    )}
                    <button
                      type="button"
                      className={`icon-btn ${styles.starBtn} ${d.starred ? styles.starOn : ""}`}
                      aria-pressed={!!d.starred}
                      aria-label={`${d.starred ? "Unstar" : "Star"} ${d.title || "Untitled document"}`}
                      title={d.starred ? "Unstar" : "Star"}
                      disabled={!!busy[d._id]}
                      onClick={() => toggleStar(d)}
                    >
                      <Star size={15} fill={d.starred ? "currentColor" : "none"} />
                    </button>
                    <div className={styles.actions}>
                      <Menu label={`Actions for ${d.title || "Untitled document"}`} trigger={<MoreHorizontal size={16} />}>
                        <MenuItem icon={<ExternalLink size={14} />} onSelect={() => open(d)}>
                          Open
                        </MenuItem>
                        <MenuItem icon={<Star size={14} />} onSelect={() => toggleStar(d)}>
                          {d.starred ? "Remove star" : "Add star"}
                        </MenuItem>
                        <MenuItem icon={<Copy size={14} />} onSelect={() => copyDocument(d)}>
                          Duplicate
                        </MenuItem>
                        {mine && (
                          <MenuItem icon={<Trash2 size={14} />} danger onSelect={() => setToDelete(d)}>
                            Delete…
                          </MenuItem>
                        )}
                      </Menu>
                    </div>
                  </li>
                )
              })}
            </ul>
          )}
        </main>
      </div>

      {toDelete && (
        <ConfirmDialog
          title="Delete this document?"
          message={`“${toDelete.title || "Untitled document"}” will be permanently deleted for you and everyone it is shared with. This can’t be undone.`}
          confirmLabel="Delete"
          destructive
          busy={deleting}
          onConfirm={confirmDelete}
          onCancel={() => setToDelete(null)}
        />
      )}
    </div>
  )
}
