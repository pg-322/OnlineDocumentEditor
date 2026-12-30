import { useCallback, useEffect, useState } from "react"
import { useAuth } from "../AuthContext"
import { api } from "../lib/api"

/** Loads the signed-in user's documents (owned + shared). */
export default function useDocuments() {
  const { token, apiBaseUrl, logout } = useAuth()
  const [documents, setDocuments] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState("")

  const load = useCallback(async () => {
    if (!token) return
    setLoading(true)
    setError("")
    try {
      setDocuments(await api(apiBaseUrl, token, "/documents"))
    } catch (e) {
      if (e.status === 401) logout()
      setError(e.message)
    } finally {
      setLoading(false)
    }
  }, [token, apiBaseUrl, logout])

  useEffect(() => {
    load()
  }, [load])

  const remove = useCallback(
    async (id) => {
      await api(apiBaseUrl, token, `/documents/${id}`, { method: "DELETE" })
      setDocuments((docs) => docs.filter((d) => d._id !== id))
    },
    [apiBaseUrl, token]
  )

  /** Update a title in the local list (e.g. after renaming in the editor). */
  const rename = useCallback((id, title) => {
    setDocuments((docs) => docs.map((d) => (d._id === id ? { ...d, title } : d)))
  }, [])

  /** Optimistic star toggle; rolls back and rethrows if the server refuses. */
  const setStar = useCallback(
    async (id, starred) => {
      const apply = (value) => setDocuments((docs) => docs.map((d) => (d._id === id ? { ...d, starred: value } : d)))
      apply(starred)
      try {
        await api(apiBaseUrl, token, `/documents/${id}/star`, { method: "PUT", body: { starred } })
      } catch (e) {
        apply(!starred)
        throw e
      }
    },
    [apiBaseUrl, token]
  )

  /** Create a private copy; it appears at the top of the list. */
  const duplicate = useCallback(
    async (id) => {
      const copy = await api(apiBaseUrl, token, `/documents/${id}/duplicate`, { method: "POST" })
      setDocuments((docs) => [copy, ...docs])
      return copy
    },
    [apiBaseUrl, token]
  )

  return { documents, loading, error, reload: load, remove, rename, setStar, duplicate }
}
