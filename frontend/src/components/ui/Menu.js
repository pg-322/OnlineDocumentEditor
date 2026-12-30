import { createContext, useCallback, useContext, useEffect, useId, useRef, useState } from "react"
import styles from "./ui.module.css"

const MenuCtx = createContext(null)

/**
 * Dropdown menu. Trigger gets aria-haspopup/expanded; items support arrow-key
 * navigation, Esc to close and return focus to the trigger.
 *
 * <Menu label="Export" trigger={<Icon/>}> <MenuItem onSelect/> ... </Menu>
 */
export default function Menu({ label, trigger, children, align = "right", triggerClassName = "icon-btn", triggerContent }) {
  const [open, setOpen] = useState(false)
  const btnRef = useRef(null)
  const listRef = useRef(null)
  const id = useId()

  const close = useCallback((refocus = true) => {
    setOpen(false)
    if (refocus && btnRef.current) btnRef.current.focus()
  }, [])

  useEffect(() => {
    if (!open) return
    const items = () => Array.from(listRef.current?.querySelectorAll('[role^="menuitem"]:not(:disabled)') || [])
    items()[0]?.focus()

    const onDown = (e) => {
      if (!listRef.current?.contains(e.target) && !btnRef.current?.contains(e.target)) close(false)
    }
    const onKey = (e) => {
      if (e.key === "Escape") {
        e.stopPropagation()
        close()
      } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault()
        const list = items()
        const i = list.indexOf(document.activeElement)
        const next = e.key === "ArrowDown" ? (i + 1) % list.length : (i - 1 + list.length) % list.length
        list[next]?.focus()
      } else if (e.key === "Tab") {
        close(false)
      }
    }
    document.addEventListener("mousedown", onDown)
    document.addEventListener("keydown", onKey, true)
    return () => {
      document.removeEventListener("mousedown", onDown)
      document.removeEventListener("keydown", onKey, true)
    }
  }, [open, close])

  return (
    <div className={styles.menuWrap}>
      <button
        ref={btnRef}
        type="button"
        className={triggerClassName}
        aria-label={label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen((o) => !o)}
      >
        {trigger}
        {triggerContent}
      </button>
      {open && (
        <MenuCtx.Provider value={close}>
          <div
            ref={listRef}
            id={id}
            role="menu"
            aria-label={label}
            className={`${styles.menu} ${align === "left" ? styles.menuLeft : styles.menuRight}`}
          >
            {children}
          </div>
        </MenuCtx.Provider>
      )}
    </div>
  )
}

export function MenuItem({ icon, children, onSelect, checked, disabled, danger, shortcut, role = "menuitem" }) {
  const close = useContext(MenuCtx)
  return (
    <button
      type="button"
      role={checked === undefined ? role : "menuitemradio"}
      aria-checked={checked === undefined ? undefined : checked}
      disabled={disabled}
      className={`${styles.menuItem} ${danger ? styles.menuDanger : ""}`}
      onClick={() => {
        close && close()
        onSelect && onSelect()
      }}
    >
      <span className={styles.menuIcon}>{icon}</span>
      <span className={styles.menuLabel}>{children}</span>
      {checked ? <span className={styles.menuCheck}>✓</span> : null}
      {shortcut && <kbd className={styles.kbd}>{shortcut}</kbd>}
    </button>
  )
}

export function MenuSeparator() {
  return <div role="separator" className={styles.menuSep} />
}

export function MenuHeading({ children }) {
  return <div className={styles.menuHeading}>{children}</div>
}
