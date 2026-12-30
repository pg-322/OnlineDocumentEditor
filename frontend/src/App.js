import { useEffect, useRef, useState } from "react"
import {
  BrowserRouter as Router,
  Routes,
  Route,
  Navigate,
  useNavigate,
  useParams,
} from "react-router-dom"
import { TriangleAlert } from "lucide-react"
import TextEditor from "./TextEditor"
import LoginPage from "./LoginPage"
import DocumentsDashboard from "./DocumentsDashboard"
import { AuthProvider, useAuth } from "./AuthContext"
import { ToastProvider } from "./components/ui/Toast"
import { api } from "./lib/api"

function PrivateRoute({ children }) {
  const { user, loading } = useAuth()

  if (loading) {
    return (
      <div className="full-page-center">
        <div className="spinner" aria-label="Loading" />
      </div>
    )
  }

  if (!user) {
    return <Navigate to="/login" replace />
  }

  return children
}

/** /documents/new: create a document, then redirect to it (once). */
function NewDocument() {
  const { token, apiBaseUrl } = useAuth()
  const navigate = useNavigate()
  const started = useRef(false)
  const [error, setError] = useState("")

  useEffect(() => {
    if (started.current || !token) return
    started.current = true
    api(apiBaseUrl, token, "/documents", { method: "POST", body: { title: "" } })
      .then((doc) => navigate(`/documents/${doc._id}`, { replace: true }))
      .catch((e) => setError(e.message))
  }, [token, apiBaseUrl, navigate])

  if (error) {
    return (
      <div className="full-page-center" role="alert" style={{ flexDirection: "column", gap: 12, color: "var(--text-secondary)" }}>
        <TriangleAlert size={28} />
        <div>Couldn’t create the document: {error}</div>
        <button type="button" className="btn" onClick={() => navigate("/", { replace: true })}>
          Back to documents
        </button>
      </div>
    )
  }

  return (
    <div className="full-page-center">
      <div className="spinner" aria-label="Creating document" />
    </div>
  )
}

/** Remount the editor per document so sockets/editor state never leak between documents. */
function EditorRoute() {
  const { id } = useParams()
  return <TextEditor key={id} />
}

function App() {
  return (
    <AuthProvider>
      <ToastProvider>
        <Router>
          <Routes>
            <Route path="/login" element={<LoginPage />} />
            <Route
              path="/"
              element={
                <PrivateRoute>
                  <DocumentsDashboard />
                </PrivateRoute>
              }
            />
            <Route
              path="/documents/new"
              element={
                <PrivateRoute>
                  <NewDocument />
                </PrivateRoute>
              }
            />
            <Route
              path="/documents/:id"
              element={
                <PrivateRoute>
                  <EditorRoute />
                </PrivateRoute>
              }
            />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </Router>
      </ToastProvider>
    </AuthProvider>
  )
}

export default App
