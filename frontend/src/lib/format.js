const rtf = typeof Intl !== "undefined" && Intl.RelativeTimeFormat ? new Intl.RelativeTimeFormat(undefined, { numeric: "auto" }) : null

/** "3 minutes ago", "yesterday", or a short date for older items. */
export function timeAgo(value, now = Date.now()) {
  if (!value) return "recently"
  const t = new Date(value).getTime()
  if (Number.isNaN(t)) return "recently"
  const s = Math.round((t - now) / 1000)
  const abs = Math.abs(s)
  if (abs < 45) return "just now"
  if (!rtf) return new Date(t).toLocaleDateString()
  if (abs < 3600) return rtf.format(Math.round(s / 60), "minute")
  if (abs < 86400) return rtf.format(Math.round(s / 3600), "hour")
  if (abs < 86400 * 7) return rtf.format(Math.round(s / 86400), "day")
  return new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric", year: abs > 86400 * 300 ? "numeric" : undefined })
}

export function countWords(text) {
  const t = (text || "").trim()
  return t ? t.split(/\s+/).length : 0
}
