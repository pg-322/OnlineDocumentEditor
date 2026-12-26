import { FileText, Plus, LogOut, Library, Star, UserRound, Users, X } from "lucide-react"
import { NavLink, useNavigate } from "react-router-dom"
import { useAuth } from "../AuthContext"
import Avatar from "./ui/Avatar"
import styles from "../styles/AppSidebar.module.css"

/**
 * Workspace sidebar.
 *  - variant "library": navigation between document collections (dashboard)
 *  - variant "documents": recent documents list (editor)
 */
export default function AppSidebar({
  variant = "library",
  filter,
  onFilter,
  counts = {},
  documents = [],
  activeId,
  loading,
  onNavigate,
  onClose,
  closeOnlyMobile = false,
}) {
  const { user, signOut } = useAuth()
  const navigate = useNavigate()

  const go = (path) => {
    navigate(path)
    onNavigate && onNavigate()
  }

  return (
    <nav className={styles.sidebar} aria-label="Workspace">
      <div className={styles.brandRow}>
        <button type="button" className={styles.brand} onClick={() => go("/")} aria-label="All documents">
          <span className={styles.logo}>
            <FileText size={15} strokeWidth={2.2} />
          </span>
          <span>Docs</span>
        </button>
        {onClose && (
          <button type="button" className={`icon-btn ${closeOnlyMobile ? styles.mobileOnly : ""}`} onClick={onClose} aria-label="Close sidebar">
            <X size={16} />
          </button>
        )}
      </div>

      <button type="button" className={`btn btn-primary ${styles.newBtn}`} onClick={() => go("/documents/new")}>
        <Plus size={15} /> New document
      </button>

      {variant === "library" ? (
        <div className={styles.section}>
          <div className={styles.sectionTitle}>Library</div>
          {[
            ["all", "All documents", Library],
            ["starred", "Starred", Star],
            ["owned", "Owned by me", UserRound],
            ["shared", "Shared with me", Users],
          ].map(([key, label, Icon]) => (
            <button
              key={key}
              type="button"
              className={`${styles.item} ${filter === key ? styles.active : ""}`}
              aria-current={filter === key ? "page" : undefined}
              onClick={() => {
                onFilter(key)
                onNavigate && onNavigate()
              }}
            >
              <Icon size={15} />
              <span className={styles.itemLabel}>{label}</span>
              <span className={styles.count}>{counts[key] ?? ""}</span>
            </button>
          ))}
        </div>
      ) : (
        <div className={`${styles.section} ${styles.grow}`}>
          <div className={styles.sectionTitle}>Documents</div>
          <div className={styles.docList}>
            {loading && [0, 1, 2, 3].map((i) => <div key={i} className={`skeleton ${styles.skel}`} />)}
            {!loading && documents.length === 0 && <div className={styles.emptyNote}>No documents yet</div>}
            {documents.slice(0, 30).map((d) => (
              <NavLink
                key={d._id}
                to={`/documents/${d._id}`}
                onClick={onNavigate}
                className={`${styles.item} ${d._id === activeId ? styles.active : ""}`}
                aria-current={d._id === activeId ? "page" : undefined}
              >
                <FileText size={15} />
                <span className={styles.itemLabel}>{d.title || "Untitled document"}</span>
              </NavLink>
            ))}
          </div>
        </div>
      )}

      <div className={styles.footer}>
        <Avatar name={user?.name || user?.email || "?"} src={user?.avatar} size={28} />
        <div className={styles.who}>
          <div className={styles.whoName}>{user?.name}</div>
          <div className={styles.whoEmail}>{user?.email}</div>
        </div>
        <button type="button" className="icon-btn" onClick={signOut} aria-label="Sign out" title="Sign out">
          <LogOut size={15} />
        </button>
      </div>
    </nav>
  )
}
