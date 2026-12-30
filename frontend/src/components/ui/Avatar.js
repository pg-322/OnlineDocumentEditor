import styles from "./ui.module.css"

const PALETTE = ["#0a84ff", "#30d158", "#ff9f0a", "#ff375f", "#64d2ff", "#bf5af2"]

export function initialsOf(name = "") {
  const parts = String(name).trim().split(/\s+/).filter(Boolean)
  if (!parts.length) return "?"
  return ((parts[0][0] || "") + (parts.length > 1 ? parts[parts.length - 1][0] : "")).toUpperCase()
}

export function colorForId(id = "") {
  const sum = String(id)
    .split("")
    .reduce((a, c) => a + c.charCodeAt(0), 0)
  return PALETTE[sum % PALETTE.length]
}

export default function Avatar({ name, src, color, size = 24, ring }) {
  const style = {
    width: size,
    height: size,
    fontSize: Math.max(10, Math.round(size * 0.4)),
    background: color || colorForId(name),
    boxShadow: ring ? `0 0 0 2px ${ring}` : undefined,
  }
  return (
    <span className={styles.avatar} style={style} title={name} aria-label={name}>
      {src ? <img src={src} alt="" referrerPolicy="no-referrer" /> : initialsOf(name)}
    </span>
  )
}
