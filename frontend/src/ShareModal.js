import { useCallback, useEffect, useState } from "react"
import { Trash2 } from "lucide-react"
import Dialog from "./components/ui/Dialog"
import Avatar from "./components/ui/Avatar"
import { api } from "./lib/api"
import styles from "./styles/ShareModal.module.css"

const ROLE_LABEL = { editor: "Edit", commenter: "Comment", viewer: "View" }

export default function ShareModal({ documentId, token, apiBaseUrl, onClose }) {
  const [email, setEmail] = useState("")
  const [role, setRole] = useState("editor")
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState("")
  const [success, setSuccess] = useState("")
  const [people, setPeople] = useState(null)
  const [loadError, setLoadError] = useState("")
  const [removing, setRemoving] = useState(null)
  const [saving, setSaving] = useState(null) // userId whose role is being changed
  const [confirmOwner, setConfirmOwner] = useState(null) // collaborator the owner is about to hand ownership to
  const [transferred, setTransferred] = useState("")

  const load = useCallback(async () => {
    try {
      setLoadError("")
      setPeople(await api(apiBaseUrl, token, `/documents/${documentId}/share`))
    } catch (e) {
      setLoadError(e.message)
    }
  }, [apiBaseUrl, token, documentId])

  useEffect(() => {
    load()
  }, [load])

  const invite = async (e) => {
    e.preventDefault()
    setSubmitting(true)
    setError("")
    setSuccess("")
    try {
      await api(apiBaseUrl, token, `/documents/${documentId}/share`, { method: "POST", body: { email: email.trim(), role } })
      setSuccess(`Invited ${email.trim()}`)
      setEmail("")
      load()
    } catch (err) {
      setError(err.message)
    } finally {
      setSubmitting(false)
    }
  }

  const changeRole = async (member, newRole) => {
    if (newRole === member.role) return
    if (newRole === "owner") {
      setConfirmOwner(member.user)
      return
    }
    setSaving(member.user._id)
    setError("")
    setSuccess("")
    try {
      await api(apiBaseUrl, token, `/documents/${documentId}/share/${member.user._id}`, { method: "PATCH", body: { role: newRole } })
      // reflect it at once; the server has already updated any open editor sessions
      setPeople((p) => ({ ...p, collaborators: p.collaborators.map((c) => (c.user._id === member.user._id ? { ...c, role: newRole } : c)) }))
      setSuccess(`${member.user.name || member.user.email} can now ${ROLE_LABEL[newRole].toLowerCase()}`)
    } catch (err) {
      setError(err.message || "Couldn’t change the permission")
      load() // show what the server really has
    } finally {
      setSaving(null)
    }
  }

  const transferOwnership = async () => {
    const target = confirmOwner
    setSaving(target._id)
    setError("")
    try {
      await api(apiBaseUrl, token, `/documents/${documentId}/share/${target._id}`, { method: "PATCH", body: { role: "owner" } })
      setConfirmOwner(null)
      setTransferred(target.name || target.email)
    } catch (err) {
      setError(err.message || "Couldn’t transfer ownership")
      setConfirmOwner(null)
    } finally {
      setSaving(null)
    }
  }

  const remove = async (userId) => {
    setRemoving(userId)
    setError("")
    try {
      await api(apiBaseUrl, token, `/documents/${documentId}/share/${userId}`, { method: "DELETE" })
      load()
    } catch (err) {
      setError(err.message)
    } finally {
      setRemoving(null)
    }
  }

  if (transferred) {
    return (
      <Dialog title="Ownership transferred" onClose={onClose} width={480}>
        <div className={styles.success} role="status">
          {transferred} is now the owner. You can still edit this document, but only the owner manages sharing.
        </div>
        <button type="button" className="btn btn-primary" onClick={onClose} data-autofocus>
          Done
        </button>
      </Dialog>
    )
  }

  return (
    <Dialog title="Share document" onClose={onClose} width={480}>
      <form onSubmit={invite} className={styles.form}>
        <label className={styles.label} htmlFor="share-email">
          Invite by email
        </label>
        <div className={styles.inviteRow}>
          <input
            id="share-email"
            className="input"
            type="email"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="name@company.com"
            autoComplete="off"
            data-autofocus
          />
          <select className={`input ${styles.select}`} value={role} onChange={(e) => setRole(e.target.value)} aria-label="Permission">
            <option value="editor">Can edit</option>
            <option value="commenter">Can comment</option>
            <option value="viewer">Can view</option>
          </select>
          <button type="submit" className="btn btn-primary" disabled={submitting || !email.trim()}>
            {submitting ? "Inviting…" : "Invite"}
          </button>
        </div>
        <p className={styles.hint}>People need to have signed in to Docs at least once.</p>
        {error && (
          <div className={styles.error} role="alert">
            {error}
          </div>
        )}
        {success && (
          <div className={styles.success} role="status">
            {success}
          </div>
        )}
      </form>

      <div className={styles.label}>People with access</div>
      {loadError && (
        <div className={styles.error} role="alert">
          {loadError}{" "}
          <button type="button" className={styles.retry} onClick={load}>
            Retry
          </button>
        </div>
      )}
      {!people && !loadError && <div className={`skeleton ${styles.skel}`} />}
      {people && (
        <ul className={styles.people}>
          <li className={styles.person}>
            <Avatar name={people.owner.name || people.owner.email} src={people.owner.avatar} size={28} />
            <span className={styles.who}>
              <span className={styles.name}>{people.owner.name}</span>
              <span className={styles.email}>{people.owner.email}</span>
            </span>
            <span className={styles.role}>Owner</span>
          </li>
          {people.collaborators.map(({ user, role: r }) => (
            <li key={user._id} className={styles.person}>
              <Avatar name={user.name || user.email} src={user.avatar} size={28} />
              <span className={styles.who}>
                <span className={styles.name}>{user.name}</span>
                <span className={styles.email}>{user.email}</span>
              </span>
              <select
                className={`input ${styles.roleSelect}`}
                value={r}
                disabled={saving === user._id || removing === user._id}
                onChange={(e) => changeRole({ user, role: r }, e.target.value)}
                aria-label={`Permission for ${user.name || user.email}`}
                aria-busy={saving === user._id}
              >
                <option value="editor">Can edit</option>
                <option value="commenter">Can comment</option>
                <option value="viewer">Can view</option>
                <option value="owner">Make owner…</option>
              </select>
              <button
                type="button"
                className="icon-btn"
                onClick={() => remove(user._id)}
                disabled={removing === user._id}
                aria-label={`Remove ${user.name || user.email}`}
                title="Remove access"
              >
                <Trash2 size={14} />
              </button>
            </li>
          ))}
          {confirmOwner && (
            <li className={styles.confirm} role="alertdialog" aria-label="Confirm ownership transfer">
              <span>
                Make <strong>{confirmOwner.name || confirmOwner.email}</strong> the owner? You will become an editor and lose the ability to manage sharing.
              </span>
              <span className={styles.confirmActions}>
                <button type="button" className="btn" onClick={() => setConfirmOwner(null)} disabled={saving === confirmOwner._id}>
                  Cancel
                </button>
                <button type="button" className="btn btn-primary" onClick={transferOwnership} disabled={saving === confirmOwner._id}>
                  {saving === confirmOwner._id ? "Transferring…" : "Transfer ownership"}
                </button>
              </span>
            </li>
          )}
          {people.collaborators.length === 0 && <li className={styles.none}>Only you can access this document.</li>}
        </ul>
      )}
    </Dialog>
  )
}
