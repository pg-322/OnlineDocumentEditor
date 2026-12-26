import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import Quill from "quill"
import "quill/dist/quill.snow.css"
import QuillCursors from "quill-cursors"
import { io } from "socket.io-client"
import { useNavigate, useParams } from "react-router-dom"
import {
  ChevronLeft,
  FileDown,
  Keyboard,
  LayoutTemplate,
  MessageSquarePlus,
  MoreHorizontal,
  PanelLeft,
  PanelRight,
  Printer,
  Redo2,
  RotateCw,
  Search,
  Share2,
  History as HistoryIcon,
  Sun,
  Moon,
  TriangleAlert,
  Type,
  Undo2,
  WifiOff,
} from "lucide-react"

import { useAuth } from "./AuthContext"
import ShareModal from "./ShareModal"
import AppSidebar from "./components/AppSidebar"
import EditorToolbar from "./components/EditorToolbar"
import EditorStatus from "./components/EditorStatus"
import FindReplaceBar from "./components/FindReplaceBar"
import SidePanel from "./components/SidePanel"
import RecoveryDialog from "./components/RecoveryDialog"
import VersionViewer from "./components/VersionViewer"
import Avatar from "./components/ui/Avatar"
import Dialog from "./components/ui/Dialog"
import Menu, { MenuHeading, MenuItem, MenuSeparator } from "./components/ui/Menu"
import { useToast } from "./components/ui/Toast"
import useDocuments from "./hooks/useDocuments"
import { api, downloadFile, getLiveToken, userIdOf } from "./lib/api"
import { countWords } from "./lib/format"
import { makeAnchor, withLivePositions } from "./lib/commentAnchor"
import { classifyDraft, clearDraft, hashContent, loadDraft, pruneDrafts, rebaseDraft, saveDraft } from "./lib/drafts"
import { CollabSession } from "./lib/collabSession"
import { bindQuill } from "./lib/yQuill"
import { clearHighlight, scrollToIndex, setHighlight } from "./lib/rangeHighlight"
import styles from "./styles/TextEditor.module.css"
import "./styles/editor.css"

Quill.register("modules/cursors", QuillCursors)

const COMMENT_BG = "#fef08a" // kept for compatibility with existing commented documents
const MAX_IMAGE_BYTES = 2.5 * 1024 * 1024
const DRAFT_THROTTLE_MS = 400
const MAX_HASH_LENGTH = 500000
const MAX_BASE_LENGTH = 200000
const PAGES_MIN_WIDTH = 880

const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || "")
const MOD = isMac ? "⌘" : "Ctrl+"

function pref(key, fallback) {
  try {
    return window.localStorage.getItem(key) || fallback
  } catch {
    return fallback
  }
}
function setPref(key, value) {
  try {
    window.localStorage.setItem(key, value)
  } catch {
    /* preference just isn't remembered */
  }
}

const SHORTCUTS = [
  ["Bold", `${MOD}B`],
  ["Italic", `${MOD}I`],
  ["Underline", `${MOD}U`],
  ["Insert link", `${MOD}K`],
  ["Undo", `${MOD}Z`],
  ["Redo", isMac ? "⇧⌘Z" : "Ctrl+Y"],
  ["Find and replace", `${MOD}F`],
  ["Save now", `${MOD}S`],
  ["Keyboard shortcuts", `${MOD}/`],
]

export default function TextEditor() {
  const { id } = useParams()
  const navigate = useNavigate()
  const { token, apiBaseUrl, socketUrl, logout, user } = useAuth()
  const toast = useToast()
  const { documents, loading: docsLoading, rename } = useDocuments()

  // ---- DOM + engine refs ----
  const toolbarRef = useRef(null)
  const mountRef = useRef(null)
  const canvasRef = useRef(null)
  const quillRef = useRef(null)
  const socketRef = useRef(null)
  const [quill, setQuill] = useState(null)

  // ---- document state ----
  const [phase, setPhase] = useState("loading") // loading | ready | error
  const [loadError, setLoadError] = useState(null)
  const [reloadKey, setReloadKey] = useState(0)
  const [title, setTitle] = useState("")
  const [role, setRole] = useState(null)
  const canEdit = role === "owner" || role === "editor"
  const canComment = canEdit || role === "commenter"

  // ---- connection + saving ----
  const [conn, setConn] = useState("connecting") // connecting | online | offline
  const [saveState, setSaveState] = useState("saved") // saved | dirty | saving | error
  const [saveError, setSaveError] = useState("")
  const [lastSaved, setLastSaved] = useState(null)
  const collabRef = useRef(null) // CollabSession (Yjs) for this document
  const bindingRef = useRef(null) // Quill <-> Y.Text binding
  const joinedRef = useRef(false)
  const editableRef = useRef(false)
  const finalFlushRef = useRef(null)
  const titleDirtyRef = useRef(false)
  const epochRef = useRef(0) // document's restoreCount (collaboration epoch) as last seen
  const ackedHashRef = useRef(null) // fingerprint of the content the server last confirmed
  const ackedContentRef = useRef(null) // that content itself (merge base for draft recovery), if small enough
  const unsavedRef = useRef(false) // edits exist that the server has not confirmed
  const draftTimerRef = useRef(null)
  const recoveryRef = useRef(null)
  const stashRef = useRef(null) // draft stashed because the document was restored under us
  const [recovery, setRecovery] = useState(null) // {draft, kind, reason, serverContent}
  const [recoveryBusy, setRecoveryBusy] = useState(false)
  const [collabReady, setCollabReady] = useState(false)

  // ---- version history ----
  const [historyKey, setHistoryKey] = useState(0)
  const [historyList, setHistoryList] = useState([])
  const [viewing, setViewing] = useState(null)
  const [checkpointOpen, setCheckpointOpen] = useState(false)
  const [checkpointName, setCheckpointName] = useState("")
  const [checkpointBusy, setCheckpointBusy] = useState(false)

  // ---- collaboration ----
  const [present, setPresent] = useState([])
  const [typing, setTyping] = useState({})

  // ---- UI state ----
  const [sidebarOpen, setSidebarOpen] = useState(
    () => window.innerWidth > 820 && pref("ode_sidebar", window.innerWidth >= 1180 ? "1" : "0") === "1"
  )
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [panelOpen, setPanelOpen] = useState(false)
  const [panelTab, setPanelTab] = useState("outline")
  const [showFormat, setShowFormat] = useState(() => window.innerWidth > 720)
  const [showFind, setShowFind] = useState(false)
  const [showShare, setShowShare] = useState(false)
  const [showShortcuts, setShowShortcuts] = useState(false)
  const [layoutPref, setLayoutPref] = useState(() => pref("ode_layout", "pages"))
  const [pageTheme, setPageTheme] = useState(() => pref("ode_page", "dark"))
  const [canvasWidth, setCanvasWidth] = useState(1200)
  const effectiveLayout = layoutPref === "pages" && canvasWidth >= PAGES_MIN_WIDTH ? "pages" : "flow"

  // ---- editor-derived state ----
  const [selection, setSelection] = useState(null)
  const lastRangeRef = useRef(null)
  const [counts, setCounts] = useState({ words: 0, chars: 0, selWords: 0 })
  const [comments, setComments] = useState([])
  const [anchorTick, setAnchorTick] = useState(0) // bumps (throttled) when the shared text changes, to re-resolve comment anchors
  const loadCommentsRef = useRef(null)
  const [commentsError, setCommentsError] = useState("")
  const [draft, setDraft] = useState(null)
  const [draftBusy, setDraftBusy] = useState(false)

  /* =====================================================================
     Preferences + chrome
     ===================================================================== */

  useEffect(() => setPref("ode_layout", layoutPref), [layoutPref])
  useEffect(() => {
    setPref("ode_page", pageTheme)
    document.documentElement.dataset.page = pageTheme
    return () => {
      delete document.documentElement.dataset.page
    }
  }, [pageTheme])
  useEffect(() => setPref("ode_sidebar", sidebarOpen ? "1" : "0"), [sidebarOpen])

  useEffect(() => {
    document.title = `${title || "Untitled document"} – Docs`
    return () => {
      document.title = "Docs"
    }
  }, [title])

  useEffect(() => {
    const el = canvasRef.current
    if (!el || typeof ResizeObserver === "undefined") return
    const ro = new ResizeObserver(([entry]) => setCanvasWidth(entry.contentRect.width))
    ro.observe(el)
    return () => ro.disconnect()
  }, [phase])

  /* =====================================================================
     Collaboration: saving = the server has stored our Yjs updates
     ===================================================================== */

  /** Back up unsaved edits locally (throttled). Only for editors with edits the server hasn't confirmed. */
  const writeDraftNow = useCallback(() => {
    draftTimerRef.current = null
    const q = quillRef.current
    if (!q || !unsavedRef.current || !editableRef.current || recoveryRef.current) return
    saveDraft(id, { content: q.getContents(), baseHash: ackedHashRef.current, baseContent: ackedContentRef.current, epoch: epochRef.current })
  }, [id])

  const scheduleDraft = useCallback(() => {
    if (!draftTimerRef.current) draftTimerRef.current = setTimeout(writeDraftNow, DRAFT_THROTTLE_MS)
  }, [writeDraftNow])

  /** The server confirmed everything: drop the local backup and remember what the server has. */
  const markAcked = useCallback(() => {
    unsavedRef.current = false
    clearTimeout(draftTimerRef.current)
    draftTimerRef.current = null
    clearDraft(id)
    const q = quillRef.current
    const small = q && q.getLength() < MAX_HASH_LENGTH
    const contents = small ? q.getContents() : null
    ackedHashRef.current = contents ? hashContent(contents) : null
    ackedContentRef.current = contents && q.getLength() < MAX_BASE_LENGTH ? { ops: contents.ops } : null
  }, [id])

  /** Offer the user a decision about a local draft. The editor stays locked until they choose. */
  const offerRecovery = useCallback((draftObj, kind, reason, serverContent) => {
    const r = { draft: draftObj, kind, reason, serverContent }
    recoveryRef.current = r
    setRecovery(r)
    if (quillRef.current) quillRef.current.disable()
  }, [])

  /**
   * The document was restored (we were told, or the server refused our stale epoch).
   * Unsaved edits are stashed as a recoverable draft; the session restarts from the
   * restored content on a fresh Y.Doc so old updates can never be merged back in.
   */
  const handleEpochChange = useCallback(
    (newEpoch) => {
      const c = collabRef.current
      const q = quillRef.current
      if (!c || !q || c.epoch === newEpoch) return
      if (editableRef.current && unsavedRef.current && !recoveryRef.current) {
        const stashed = { content: q.getContents(), baseHash: ackedHashRef.current, epoch: epochRef.current, savedAt: Date.now() }
        saveDraft(id, stashed)
        stashRef.current = stashed
      }
      if (bindingRef.current) bindingRef.current.destroy()
      bindingRef.current = null
      clearTimeout(draftTimerRef.current)
      draftTimerRef.current = null
      unsavedRef.current = false
      epochRef.current = newEpoch
      setSaveState("saved")
      setSaveError("")
      setCollabReady(false)
      setHistoryKey((k) => k + 1)
      c.reset(newEpoch) // -> onSynced rebinds the editor to the restored content
    },
    [id]
  )

  const saveNow = useCallback(() => {
    const c = collabRef.current
    return c ? c.flush() : Promise.resolve(true)
  }, [])

  /* =====================================================================
     Quill lifecycle
     ===================================================================== */

  useEffect(() => {
    const container = mountRef.current
    const toolbarEl = toolbarRef.current
    const pristineToolbar = toolbarEl.innerHTML
    const toolbarClass = toolbarEl.className

    const imageHandler = function imageHandler() {
      const input = document.createElement("input")
      input.type = "file"
      input.accept = "image/png,image/jpeg,image/gif,image/webp"
      input.onchange = () => {
        const file = input.files && input.files[0]
        if (!file) return
        if (file.size > MAX_IMAGE_BYTES) {
          toast.error("That image is larger than 2.5 MB. Please use a smaller image.")
          return
        }
        const reader = new FileReader()
        reader.onload = () => {
          const range = q.getSelection(true)
          q.insertEmbed(range.index, "image", reader.result, "user")
          q.setSelection(range.index + 1, 0, "silent")
        }
        reader.readAsDataURL(file)
      }
      input.click()
    }

    const q = new Quill(container, {
      theme: "snow",
      placeholder: "Start writing…",
      modules: {
        toolbar: { container: toolbarEl, handlers: { image: imageHandler } },
        cursors: true,
        history: { delay: 800, maxStack: 200, userOnly: true },
      },
    })
    q.disable()
    quillRef.current = q
    setQuill(q)

    return () => {
      if (finalFlushRef.current) finalFlushRef.current(q)
      quillRef.current = null
      setQuill(null)
      container.innerHTML = ""
      container.classList.remove("ql-container", "ql-snow", "ql-disabled")
      toolbarEl.innerHTML = pristineToolbar
      toolbarEl.className = toolbarClass
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  /* =====================================================================
     Load document
     ===================================================================== */

  useEffect(() => {
    if (!quill || !token) return
    const controller = new AbortController()
    let cancelled = false
    setPhase("loading")
    setLoadError(null)

    api(apiBaseUrl, token, `/documents/${id}`, { signal: controller.signal })
      .then((doc) => {
        if (cancelled) return
        setTitle(doc.title || "")
        setRole(doc.role)
        const content = doc.content && Array.isArray(doc.content.ops) ? doc.content : { ops: [] }
        quill.setContents(content, "silent")
        quill.history.clear()
        titleDirtyRef.current = false
        editableRef.current = doc.role === "owner" || doc.role === "editor"
        epochRef.current = doc.restoreCount || 0
        ackedHashRef.current = hashContent(content)
        ackedContentRef.current = JSON.stringify(content).length < MAX_BASE_LENGTH ? content : null
        unsavedRef.current = false
        recoveryRef.current = null
        setRecovery(null)
        pruneDrafts()
        if (editableRef.current) {
          const found = loadDraft(id)
          const verdict = classifyDraft(found, { content, updatedAt: doc.updatedAt, restoreCount: doc.restoreCount || 0 })
          if (verdict.kind === "identical") clearDraft(id)
          else if (verdict.kind === "recover" || verdict.kind === "stale") offerRecovery(found, verdict.kind, verdict.reason, content)
        }
        setPhase("ready")
      })
      .catch((e) => {
        if (cancelled || e.name === "AbortError") return
        if (e.status === 401) logout()
        setLoadError(e)
        setPhase("error")
      })

    return () => {
      cancelled = true
      controller.abort()
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quill, token, apiBaseUrl, id, logout, reloadKey])

  /* =====================================================================
     Realtime connection (socket.io + Yjs session)
     ===================================================================== */

  useEffect(() => {
    if (phase !== "ready" || !quill || !socketUrl) return

    const socket = io(socketUrl, {
      transports: ["websocket"],
      auth: (cb) => cb({ token: getLiveToken() || token }), // evaluated on EVERY (re)connect: always the freshest access token
      reconnectionDelayMax: 5000,
    })
    socketRef.current = socket
    joinedRef.current = false
    const cursors = quill.getModule("cursors")
    let leaving = false

    const goHome = (message) => {
      if (leaving) return
      leaving = true
      toast.error(message)
      navigate("/")
    }

    const session = new CollabSession(socket, id, {
      onState: ({ save, error }) => {
        setSaveState(save)
        setSaveError(error || "")
        if (save !== "saved") {
          unsavedRef.current = true
          scheduleDraft()
        }
      },
      onBase: () => markAcked(),
      onIdle: () => {
        markAcked()
        setLastSaved(Date.now())
      },
      onRole: (r) => {
        editableRef.current = r === "owner" || r === "editor"
        setRole(r)
      },
      onSynced: () => {
        joinedRef.current = true
        epochRef.current = session.epoch
        if (!bindingRef.current) {
          bindingRef.current = bindQuill(quill, session.ytext)
          quill.history.clear()
        }
        setConn("online")
        setCollabReady(true)
        if (stashRef.current) {
          const stashed = stashRef.current
          stashRef.current = null
          offerRecovery(stashed, "stale", "restored", quill.getContents())
        } else if (!recoveryRef.current) {
          quill.enable(editableRef.current)
        }
      },
      onStale: (restoreCount) => handleEpochChange(restoreCount),
      onRevoked: () => goHome("You no longer have access to this document."),
      onForbidden: () => {
        editableRef.current = false
        quill.disable()
      },
      onJoinError: (message) => {
        setConn("offline")
        toast.error(message || "Couldn’t join the live session")
      },
    })
    collabRef.current = session

    // socket.io retries transport failures by itself, but NOT when the server refused the
    // connection (middleware error, rate limit) or closed it on purpose: retry those with backoff.
    let retryTimer = null
    let attempt = 0
    const retryLater = () => {
      clearTimeout(retryTimer)
      attempt += 1
      retryTimer = setTimeout(() => {
        if (!socket.connected) socket.connect()
      }, Math.min(5000, 1000 * attempt))
    }

    socket.on("connect", () => {
      attempt = 0
      setConn("connecting")
      session.start()
    })
    socket.on("disconnect", (reason) => {
      if (reason === "io server disconnect") retryLater()
      joinedRef.current = false
      session.disconnected()
      setConn("offline")
      setPresent([])
      // Editing stays enabled: edits accumulate locally (and in a local draft) and merge on reconnect.
    })
    socket.on("connect_error", (err) => {
      setConn("offline")
      if (err && err.message === "unauthorized") return logout()
      if (!socket.active) retryLater()
    })
    socket.io.on("reconnect_attempt", () => setConn("connecting"))

    socket.on("document-restored", (evt) => {
      if (!evt || typeof evt.restoreCount !== "number" || evt.restoreCount === session.epoch) return // already applied
      handleEpochChange(evt.restoreCount)
      toast.push(`This document was restored to version ${evt.restoredFrom}.`)
    })
    socket.on("role-changed", ({ role: next } = {}) => {
      if (!next) return
      session.role = next
      editableRef.current = next === "owner" || next === "editor"
      setRole(next)
      if (!editableRef.current) quill.disable()
      else if (!recoveryRef.current) quill.enable()
      toast.push(editableRef.current ? "You can now edit this document." : "Your access was changed: you can no longer edit this document.")
    })
    socket.on("access-revoked", () => goHome("You no longer have access to this document."))
    socket.on("document-deleted", () => goHome("This document was deleted."))
    // another collaborator (or another tab of ours) added, replied to, resolved or deleted a comment
    socket.on("comments-changed", () => loadCommentsRef.current && loadCommentsRef.current())

    socket.on("users-present", setPresent)
    socket.on("user-typing", (u) => {
      if (u && u.id) setTyping((t) => ({ ...t, [u.id]: { ...u, last: Date.now() } }))
    })
    socket.on("cursor-update", ({ cursorId, range, user }) => {
      if (!range || !cursorId) return
      cursors.createCursor(cursorId, user.name, user.color)
      cursors.moveCursor(cursorId, range)
    })
    socket.on("cursor-remove", (cursorId) => cursors.removeCursor(cursorId))

    const sweep = setInterval(() => {
      const now = Date.now()
      setTyping((t) => {
        const keep = Object.fromEntries(Object.entries(t).filter(([, v]) => now - v.last < 2500))
        return Object.keys(keep).length === Object.keys(t).length ? t : keep
      })
    }, 1000)

    const onText = (_delta, _old, source) => {
      if (source !== "user") return
      if (socket.connected && joinedRef.current) socket.emit("user-typing", { documentId: id })
    }
    const onSelection = (range, _old, source) => {
      setSelection(range)
      if (range) lastRangeRef.current = range
      if (source === "user" && range && socket.connected && joinedRef.current) {
        socket.emit("cursor-move", { documentId: id, range })
      }
    }
    quill.on("text-change", onText)
    quill.on("selection-change", onSelection)

    // Last-chance save when leaving the page or the editor: keep a local copy
    // until the server confirms, and push whatever is still queued.
    finalFlushRef.current = (q) => {
      if (unsavedRef.current && editableRef.current && !recoveryRef.current) {
        saveDraft(id, { content: q.getContents(), baseHash: ackedHashRef.current, baseContent: ackedContentRef.current, epoch: epochRef.current })
        session.sendNow()
      }
    }
    const onBeforeUnload = (e) => {
      if (unsavedRef.current && editableRef.current) {
        finalFlushRef.current(quill)
        e.preventDefault()
        e.returnValue = ""
      }
    }
    window.addEventListener("beforeunload", onBeforeUnload)

    return () => {
      window.removeEventListener("beforeunload", onBeforeUnload)
      quill.off("text-change", onText)
      quill.off("selection-change", onSelection)
      clearInterval(sweep)
      clearTimeout(retryTimer)
      clearTimeout(draftTimerRef.current)
      draftTimerRef.current = null
      session.sendNow()
      if (bindingRef.current) bindingRef.current.destroy()
      bindingRef.current = null
      session.destroy()
      collabRef.current = null
      finalFlushRef.current = null
      joinedRef.current = false
      socket.off()
      socket.io.off("reconnect_attempt")
      // Give an in-flight final update a moment to leave the socket.
      setTimeout(() => socket.disconnect(), 600)
      if (socketRef.current === socket) socketRef.current = null
      setConn("connecting")
      setCollabReady(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, quill, socketUrl, token, id])

  /* =====================================================================
     Title (owner only), comments, word count, page layout
     ===================================================================== */

  useEffect(() => {
    if (!titleDirtyRef.current || role !== "owner") return
    const timer = setTimeout(async () => {
      try {
        await api(apiBaseUrl, token, `/documents/${id}`, { method: "PATCH", body: { title } })
        titleDirtyRef.current = false
        rename(id, title)
      } catch (e) {
        toast.error(`Couldn’t save the title: ${e.message}`)
      }
    }, 600)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [title])

  const loadComments = useCallback(async () => {
    try {
      setCommentsError("")
      setComments(await api(apiBaseUrl, token, `/comments/${id}`))
    } catch (e) {
      setCommentsError(`Couldn’t load comments: ${e.message}`)
    }
  }, [apiBaseUrl, token, id])

  useEffect(() => {
    if (phase === "ready") loadComments()
  }, [phase, loadComments])
  loadCommentsRef.current = loadComments

  // Comment anchors are relative positions: re-resolve them whenever the shared text changes (local or remote).
  const commentsLive = useMemo(
    () => withLivePositions(comments, collabRef.current),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [comments, anchorTick, collabReady]
  )
  useEffect(() => {
    const c = collabRef.current
    if (!c || !collabReady || comments.length === 0) return undefined
    let timer = null
    const onUpdate = () => {
      if (timer) return
      timer = setTimeout(() => {
        timer = null
        setAnchorTick((t) => t + 1)
      }, 250)
    }
    c.ydoc.on("update", onUpdate)
    return () => {
      clearTimeout(timer)
      c.ydoc.off("update", onUpdate)
    }
  }, [collabReady, comments.length])

  useEffect(() => {
    if (!quill) return
    let timer
    const compute = () => {
      const text = quill.getText()
      const sel = quill.getSelection()
      setCounts({
        words: countWords(text),
        chars: Math.max(0, text.length - 1),
        selWords: sel && sel.length ? countWords(quill.getText(sel.index, sel.length)) : 0,
      })
    }
    const schedule = () => {
      clearTimeout(timer)
      timer = setTimeout(compute, 200)
    }
    compute()
    quill.on("text-change", schedule)
    quill.on("selection-change", schedule)
    return () => {
      clearTimeout(timer)
      quill.off("text-change", schedule)
      quill.off("selection-change", schedule)
    }
  }, [quill, phase])

  // A4-style page rhythm: keep the editor a whole number of pages tall.
  useEffect(() => {
    if (!quill) return
    const editorEl = quill.root
    if (effectiveLayout !== "pages") {
      editorEl.style.height = ""
      editorEl.style.minHeight = ""
      return
    }
    const PAGE_HEIGHT = 1056
    const GAP = 32
    const UNIT = PAGE_HEIGHT + GAP
    const update = () => {
      const last = editorEl.lastElementChild
      const natural = (last ? last.offsetTop + last.offsetHeight : 0) + 96
      const pages = Math.max(1, Math.ceil((natural + GAP) / UNIT))
      const h = `${pages * UNIT - GAP}px`
      editorEl.style.minHeight = h
      editorEl.style.height = h
    }
    quill.on("text-change", update)
    const t = setTimeout(update, 50)
    window.addEventListener("resize", update)
    return () => {
      clearTimeout(t)
      quill.off("text-change", update)
      window.removeEventListener("resize", update)
    }
  }, [quill, effectiveLayout, phase])

  /* =====================================================================
     Commands
     ===================================================================== */

  const exportAs = async (format, label) => {
    const q = quillRef.current
    if (canEdit && q) await saveNow()
    const t = toast.push(`Preparing ${label}…`, { duration: 0 })
    try {
      await downloadFile(apiBaseUrl, token, `/export/${id}/${format}`, `${title || "document"}.${format === "markdown" ? "md" : format}`)
      toast.success(`${label} downloaded`)
    } catch (e) {
      toast.error(`Export failed: ${e.message}`)
    } finally {
      toast.dismiss && toast.dismiss(t)
    }
  }

  const openHistory = () => {
    setPanelOpen(true)
    setPanelTab("history")
  }

  const recoverDraft = async () => {
    const r = recoveryRef.current
    const q = quillRef.current
    const c = collabRef.current
    if (!r || !q) return
    if (!c || !c.synced || !bindingRef.current) {
      toast.push("Waiting for the connection before recovering…")
      return
    }
    setRecoveryBusy(true)
    try {
      if (r.kind === "stale") {
        // Keep the server's current version reachable before replacing it.
        await api(apiBaseUrl, token, `/documents/${id}/versions`, { method: "POST", body: { name: "Before recovering local draft" } })
        setHistoryKey((k) => k + 1)
      }
      recoveryRef.current = null
      setRecovery(null)
      if (editableRef.current) q.enable()
      // Apply the draft as a minimal diff against what is there now, so it travels as a normal
      // collaborative edit (and keeps concurrent changes outside the differing text).
      const Delta = Quill.import("delta")
      const current = q.getContents()
      const merge = r.kind === "stale" && r.reason === "newer-server" && r.draft.baseContent
      const change = merge
        ? rebaseDraft(Delta, r.draft.baseContent.ops, r.draft.content.ops, current.ops) // keep everyone else's newer edits
        : current.diff(new Delta(r.draft.content.ops))
      q.updateContents(change, "user")
      q.history.clear()
      toast.success(merge ? "Your unsaved changes were merged into the current document" : "Your unsaved changes were recovered")
    } catch (e) {
      toast.error(`Couldn’t recover the draft: ${e.message}`)
    } finally {
      setRecoveryBusy(false)
    }
  }

  const discardDraft = () => {
    clearDraft(id)
    recoveryRef.current = null
    setRecovery(null)
    if (editableRef.current && collabRef.current && collabRef.current.synced && quillRef.current) quillRef.current.enable()
    toast.push("Draft discarded")
  }

  const submitCheckpoint = async () => {
    const name = checkpointName.trim()
    if (!name) return
    setCheckpointBusy(true)
    try {
      if (!(await saveNow())) throw new Error("Your latest edits couldn’t be saved first. Try again.")
      await api(apiBaseUrl, token, `/documents/${id}/versions`, { method: "POST", body: { name } })
      toast.success(`Checkpoint “${name}” saved`)
      setCheckpointOpen(false)
      setCheckpointName("")
      setHistoryKey((k) => k + 1)
    } catch (e) {
      toast.error(`Couldn’t save the checkpoint: ${e.message}`)
    } finally {
      setCheckpointBusy(false)
    }
  }

  const restoreVersion = async (version) => {
    if (!(await saveNow())) throw new Error("Your latest edits couldn’t be saved first, so nothing was restored.")
    const res = await api(apiBaseUrl, token, `/documents/${id}/versions/${version.versionNumber}/restore`, { method: "POST" })
    // The broadcast normally applies this first; apply here if it hasn't.
    if (collabRef.current && collabRef.current.epoch < res.restoreCount) handleEpochChange(res.restoreCount)
    setHistoryKey((k) => k + 1)
    setViewing(null)
    toast.success(`Restored version ${version.versionNumber} as new version ${res.version.versionNumber}`)
  }

  const openComments = () => {
    setPanelOpen(true)
    setPanelTab("comments")
  }

  const startComment = () => {
    const q = quillRef.current
    const range = (q && q.getSelection()) || lastRangeRef.current
    if (!range || range.length === 0) {
      toast.push("Select some text first, then add a comment.")
      return
    }
    setDraft({ range, text: "" })
    openComments()
  }

  const submitDraft = async () => {
    const q = quillRef.current
    if (!q || !draft || !draft.text.trim()) return
    setDraftBusy(true)
    try {
      await api(apiBaseUrl, token, "/comments", {
        method: "POST",
        body: {
          documentId: id,
          text: draft.text.trim(),
          position: { index: draft.range.index, length: draft.range.length },
          // durable anchor taken from OUR copy of the document, so it is exactly what the author selected
          ...(collabRef.current && collabRef.current.synced
            ? {
                anchor: makeAnchor(collabRef.current.ytext, collabRef.current.epoch, draft.range.index, draft.range.length),
                quote: q.getText(draft.range.index, draft.range.length).slice(0, 400),
              }
            : {}),
        },
      })
      if (editableRef.current) q.formatText(draft.range.index, draft.range.length, { background: COMMENT_BG }, "user")
      setDraft(null)
      loadComments()
    } catch (e) {
      toast.error(`Couldn’t add the comment: ${e.message}`)
    } finally {
      setDraftBusy(false)
    }
  }

  const replyTo = async (commentId, text) => {
    try {
      await api(apiBaseUrl, token, `/comments/${commentId}/reply`, { method: "POST", body: { text } })
      await loadComments()
    } catch (e) {
      toast.error(`Couldn’t post the reply: ${e.message}`)
      throw e
    }
  }

  const setCommentResolved = async (commentId, resolved) => {
    try {
      await api(apiBaseUrl, token, `/comments/${commentId}/resolve`, { method: "PATCH", body: { resolved } })
      await loadComments()
    } catch (e) {
      toast.error(`Couldn’t ${resolved ? "resolve" : "re-open"} the comment: ${e.message}`)
    }
  }

  const deleteComment = async (commentId) => {
    try {
      await api(apiBaseUrl, token, `/comments/${commentId}`, { method: "DELETE" })
      await loadComments()
      toast.success("Comment deleted")
    } catch (e) {
      toast.error(`Couldn’t delete the comment: ${e.message}`)
    }
  }

  const focusComment = (clicked) => {
    const q = quillRef.current
    // Resolve against the document NOW: the memoised positions refresh up to 250 ms after the last edit, so a click right
    // after a remote edit used to select slightly stale text (intermittent failure of the cluster browser smoke).
    const [comment] = withLivePositions([clicked], collabRef.current)
    if (!q || !comment.position) return
    const { index, length } = comment.position
    q.setSelection(index, length, "api")
    scrollToIndex(q, index)
    setHighlight("comment-flash", q, [{ index, length }])
    setTimeout(() => clearHighlight("comment-flash"), 1600)
  }

  const jumpTo = (index) => {
    const q = quillRef.current
    if (!q) return
    q.setSelection(index, 0, "api")
    const [line] = q.getLine(index)
    if (line && line.domNode) line.domNode.scrollIntoView({ block: "start", behavior: "smooth" })
    if (window.innerWidth <= 820) setPanelOpen(false)
  }

  // Global shortcuts
  useEffect(() => {
    const onKey = (e) => {
      const mod = e.metaKey || e.ctrlKey
      if (!mod) return
      const k = e.key.toLowerCase()
      if (k === "s") {
        e.preventDefault()
        saveNow()
      } else if (k === "f" && phase === "ready") {
        e.preventDefault()
        setShowFind(true)
      } else if (k === "/") {
        e.preventDefault()
        setShowShortcuts(true)
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [saveNow, phase])

  /* =====================================================================
     Derived UI
     ===================================================================== */

  const people = useMemo(() => {
    const seen = new Map()
    present.forEach((u) => seen.set(u.id, u))
    return [...seen.values()]
  }, [present])

  const typingNames = Object.values(typing).map((u) => u.name)
  const hasSelection = !!(selection && selection.length > 0)
  const readOnly = phase === "ready" && !canEdit
  const offline = phase === "ready" && conn !== "online"
  const keepFocus = (e) => e.preventDefault()

  /* =====================================================================
     Render
     ===================================================================== */

  return (
    <div className={`${styles.shell} ode-shell`} data-sidebar={sidebarOpen ? "open" : "closed"}>
      {/* Workspace sidebar */}
      <aside className={`${styles.sidebarSlot} ode-chrome ${sidebarOpen ? "" : styles.sidebarHidden} ${drawerOpen ? styles.drawerOpen : ""}`}>
        <AppSidebar
          variant="documents"
          documents={documents}
          loading={docsLoading}
          activeId={id}
          onNavigate={() => setDrawerOpen(false)}
          onClose={() => {
            setDrawerOpen(false)
            setSidebarOpen(false)
          }}
        />
      </aside>
      {drawerOpen && <div className={`${styles.scrim} ode-chrome`} onClick={() => setDrawerOpen(false)} aria-hidden="true" />}

      <div className={`${styles.center} ode-center`}>
        {/* Top bar */}
        <header className={`${styles.topbar} ode-chrome`}>
          <button
            type="button"
            className="icon-btn"
            aria-label={sidebarOpen || drawerOpen ? "Hide sidebar" : "Show sidebar"}
            aria-pressed={sidebarOpen}
            onClick={() => (window.innerWidth <= 820 ? setDrawerOpen((o) => !o) : setSidebarOpen((o) => !o))}
            title="Toggle sidebar"
          >
            <PanelLeft size={17} />
          </button>
          <button type="button" className={`icon-btn ${styles.backBtn}`} onClick={() => navigate("/")} aria-label="Back to all documents" title="All documents">
            <ChevronLeft size={18} />
          </button>

          <input
            className={styles.title}
            value={title}
            readOnly={role !== "owner"}
            placeholder="Untitled document"
            aria-label="Document title"
            maxLength={200}
            onChange={(e) => {
              titleDirtyRef.current = true
              setTitle(e.target.value)
            }}
            onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
          />

          {phase === "ready" && (
            <EditorStatus conn={conn} saveState={saveState} saveError={saveError} lastSaved={lastSaved} readOnly={readOnly} onRetry={() => collabRef.current && collabRef.current.sync()} />
          )}

          <div className={styles.spacer} />

          {phase === "ready" && people.length > 0 && (
            <div className={styles.presence} aria-label={`${people.length} ${people.length === 1 ? "person" : "people"} here now`}>
              {people.slice(0, 4).map((u) => (
                <span key={u.id} className={`${styles.presenceItem} ${typing[u.id] ? styles.isTyping : ""}`}>
                  <Avatar name={u.name} src={u.avatar} color={u.color} size={26} ring="var(--bg-toolbar)" />
                </span>
              ))}
              {people.length > 4 && <span className={styles.more}>+{people.length - 4}</span>}
              {typingNames.length > 0 && (
                <span className={styles.typingText} aria-live="polite">
                  {typingNames.slice(0, 2).join(", ")} typing…
                </span>
              )}
            </div>
          )}

          <button
            type="button"
            className="icon-btn"
            aria-pressed={panelOpen}
            aria-label="Toggle outline, comments and history panel"
            title="Outline, comments & history"
            onClick={() => setPanelOpen((o) => !o)}
          >
            <PanelRight size={17} />
          </button>

          {role === "owner" && (
            <button type="button" className="btn btn-primary btn-sm" onClick={() => setShowShare(true)}>
              <Share2 size={13} /> <span className={styles.shareLabel}>Share</span>
            </button>
          )}

          <Menu label="More actions" trigger={<MoreHorizontal size={17} />}>
            <MenuHeading>Download as</MenuHeading>
            <MenuItem icon={<FileDown size={14} />} disabled={phase !== "ready"} onSelect={() => exportAs("pdf", "PDF")}>
              PDF document
            </MenuItem>
            <MenuItem icon={<FileDown size={14} />} disabled={phase !== "ready"} onSelect={() => exportAs("docx", "Word document")}>
              Word (.docx)
            </MenuItem>
            <MenuItem icon={<FileDown size={14} />} disabled={phase !== "ready"} onSelect={() => exportAs("markdown", "Markdown")}>
              Markdown (.md)
            </MenuItem>
            <MenuItem icon={<Printer size={14} />} disabled={phase !== "ready"} onSelect={() => window.print()} shortcut={`${MOD}P`}>
              Print…
            </MenuItem>
            <MenuSeparator />
            <MenuItem icon={<HistoryIcon size={14} />} disabled={phase !== "ready"} onSelect={openHistory}>
              Version history
            </MenuItem>
            <MenuSeparator />
            <MenuHeading>View</MenuHeading>
            <MenuItem icon={<LayoutTemplate size={14} />} checked={layoutPref === "pages"} onSelect={() => setLayoutPref("pages")}>
              Page layout
            </MenuItem>
            <MenuItem icon={<LayoutTemplate size={14} />} checked={layoutPref === "flow"} onSelect={() => setLayoutPref("flow")}>
              Continuous
            </MenuItem>
            <MenuItem icon={<Moon size={14} />} checked={pageTheme === "dark"} onSelect={() => setPageTheme("dark")}>
              Dark page
            </MenuItem>
            <MenuItem icon={<Sun size={14} />} checked={pageTheme === "paper"} onSelect={() => setPageTheme("paper")}>
              Paper (white) page
            </MenuItem>
            <MenuSeparator />
            <MenuItem icon={<Keyboard size={14} />} onSelect={() => setShowShortcuts(true)} shortcut={`${MOD}/`}>
              Keyboard shortcuts
            </MenuItem>
          </Menu>
        </header>

        {/* Formatting row */}
        <div className={`${styles.formatRow} ode-chrome ${showFormat ? "" : styles.formatCollapsed}`}>
          <div className={styles.actionsLeft} role="group" aria-label="History and tools">
            <button type="button" className="icon-btn" onMouseDown={keepFocus} onClick={() => quill && quill.history.undo()} disabled={!canEdit} aria-label="Undo" title={`Undo (${MOD}Z)`}>
              <Undo2 size={16} />
            </button>
            <button type="button" className="icon-btn" onMouseDown={keepFocus} onClick={() => quill && quill.history.redo()} disabled={!canEdit} aria-label="Redo" title={`Redo (${isMac ? "⇧⌘Z" : "Ctrl+Y"})`}>
              <Redo2 size={16} />
            </button>
            <button type="button" className="icon-btn" onClick={() => setShowFind(true)} disabled={phase !== "ready"} aria-label="Find and replace" aria-pressed={showFind} title={`Find and replace (${MOD}F)`}>
              <Search size={16} />
            </button>
            <button type="button" className="icon-btn" onMouseDown={keepFocus} onClick={startComment} disabled={!canComment || offline || !hasSelection} aria-label="Add comment on selected text" title="Comment on selected text">
              <MessageSquarePlus size={16} />
            </button>
          </div>
          <EditorToolbar toolbarRef={toolbarRef} className={styles.quillToolbar} />
        </div>

        {showFind && quill && <FindReplaceBar quill={quill} canEdit={canEdit} onClose={() => setShowFind(false)} />}

        {readOnly && (
          <div className={`${styles.banner} ode-chrome`} role="note">
            You have view-only access. Ask the owner for edit access to make changes.
          </div>
        )}
        {offline && (
          <div className={`${styles.banner} ${styles.bannerWarn} ode-chrome`} role="alert">
            <WifiOff size={14} /> {conn === "connecting" ? "Reconnecting…" : "You’re offline."}{" "}
            {canEdit ? "You can keep typing: your edits are kept here and merge with everyone else’s when you reconnect." : "Live updates will resume when you reconnect."}
          </div>
        )}

        <div className={styles.body}>
          {/* Canvas */}
          <div ref={canvasRef} className={`${styles.canvas} ode-canvas`} data-layout={effectiveLayout} data-phase={phase}>
            <div className={styles.pageWrap}>
              <div ref={mountRef} className={styles.mount} />
            </div>

            {phase === "loading" && (
              <div className={styles.skeletonPage} aria-busy="true" aria-label="Loading document">
                <div className={`skeleton ${styles.skelTitle}`} />
                {[92, 100, 86, 97, 60].map((w, i) => (
                  <div key={i} className={`skeleton ${styles.skelLine}`} style={{ width: `${w}%` }} />
                ))}
              </div>
            )}

            {phase === "error" && (
              <div className={styles.errorState} role="alert">
                <TriangleAlert size={30} />
                <h2>{loadError?.status === 404 ? "Document not found" : "Couldn’t open this document"}</h2>
                <p>
                  {loadError?.status === 404
                    ? "It may have been deleted, or you may not have access to it."
                    : loadError?.message}
                </p>
                <div className={styles.errorActions}>
                  <button type="button" className="btn" onClick={() => navigate("/")}>
                    All documents
                  </button>
                  {loadError?.status !== 404 && (
                    <button type="button" className="btn btn-primary" onClick={() => setReloadKey((k) => k + 1)}>
                      <RotateCw size={14} /> Try again
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* Right panel */}
          {panelOpen && (
            <div className={`${styles.panelSlot} ode-chrome`}>
              <SidePanel
                quill={quill}
                tab={panelTab}
                onTab={setPanelTab}
                onClose={() => setPanelOpen(false)}
                comments={commentsLive}
                commentsError={commentsError}
                canComment={canComment && !offline}
                draft={draft}
                onDraftText={(text) => setDraft((d) => ({ ...d, text }))}
                onDraftSubmit={submitDraft}
                onDraftCancel={() => setDraft(null)}
                draftBusy={draftBusy}
                onCommentClick={focusComment}
                onReply={replyTo}
                onResolve={setCommentResolved}
                onDeleteComment={deleteComment}
                currentUserId={userIdOf(user)}
                isOwner={role === "owner"}
                onJump={jumpTo}
                historyProps={{
                  apiBaseUrl,
                  token,
                  documentId: id,
                  refreshKey: historyKey,
                  canEdit: canEdit && !recovery,
                  offline,
                  onOpen: setViewing,
                  onCreateCheckpoint: () => setCheckpointOpen(true),
                  onLoaded: setHistoryList,
                  selected: viewing?.versionNumber,
                }}
              />
            </div>
          )}
          {panelOpen && <div className={`${styles.scrim} ${styles.panelScrim} ode-chrome`} onClick={() => setPanelOpen(false)} aria-hidden="true" />}
        </div>

        {/* Status bar */}
        <footer className={`${styles.statusbar} ode-chrome`}>
          <button type="button" className={`${styles.formatToggle} icon-btn`} aria-pressed={showFormat} onClick={() => setShowFormat((s) => !s)} aria-label="Show formatting toolbar" title="Formatting toolbar">
            <Type size={15} />
          </button>
          <span>
            {counts.selWords > 0 ? `${counts.selWords.toLocaleString()} of ${counts.words.toLocaleString()} words selected` : `${counts.words.toLocaleString()} ${counts.words === 1 ? "word" : "words"}`}
          </span>
          <span className={styles.dot} aria-hidden="true">
            ·
          </span>
          <span>{counts.chars.toLocaleString()} characters</span>
          <div className={styles.spacer} />
          {comments.some((c) => !c.resolved) && (
            <button type="button" className={styles.linkBtn} onClick={openComments}>
              {comments.filter((c) => !c.resolved).length} {comments.filter((c) => !c.resolved).length === 1 ? "comment" : "comments"}
            </button>
          )}
        </footer>
      </div>

      {recovery && (
        <RecoveryDialog
          draft={recovery.draft}
          kind={recovery.kind}
          reason={recovery.reason}
          serverContent={recovery.serverContent}
          busy={recoveryBusy}
          waiting={!collabReady}
          onRecover={recoverDraft}
          onDiscard={discardDraft}
        />
      )}

      {viewing && (
        <VersionViewer
          apiBaseUrl={apiBaseUrl}
          token={token}
          documentId={id}
          version={viewing}
          previousNumber={(() => {
            const i = historyList.findIndex((v) => v.versionNumber === viewing.versionNumber)
            return i >= 0 && historyList[i + 1] ? historyList[i + 1].versionNumber : null
          })()}
          canRestore={canEdit && !offline && !recovery}
          onClose={() => setViewing(null)}
          onRestore={restoreVersion}
        />
      )}

      {checkpointOpen && (
        <Dialog
          title="Save a checkpoint"
          onClose={() => !checkpointBusy && setCheckpointOpen(false)}
          width={420}
          footer={
            <>
              <button type="button" className="btn" onClick={() => setCheckpointOpen(false)} disabled={checkpointBusy}>
                Cancel
              </button>
              <button type="button" className="btn btn-primary" onClick={submitCheckpoint} disabled={checkpointBusy || !checkpointName.trim()}>
                {checkpointBusy ? "Saving…" : "Save checkpoint"}
              </button>
            </>
          }
        >
          <label htmlFor="cp-name" style={{ display: "block", marginBottom: 6, fontSize: 13, color: "var(--text-secondary)" }}>
            Name this moment so you can find it later
          </label>
          <input
            id="cp-name"
            className="input"
            style={{ width: "100%" }}
            value={checkpointName}
            maxLength={80}
            placeholder="e.g. Draft for review"
            data-autofocus
            onChange={(e) => setCheckpointName(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && submitCheckpoint()}
          />
        </Dialog>
      )}

      {showShare && <ShareModal documentId={id} token={token} apiBaseUrl={apiBaseUrl} onClose={() => setShowShare(false)} />}

      {showShortcuts && (
        <Dialog title="Keyboard shortcuts" onClose={() => setShowShortcuts(false)} width={400}>
          <table className={styles.shortcuts}>
            <tbody>
              {SHORTCUTS.map(([name, keys]) => (
                <tr key={name}>
                  <th scope="row">{name}</th>
                  <td>
                    <kbd>{keys}</kbd>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Dialog>
      )}
    </div>
  )
}
