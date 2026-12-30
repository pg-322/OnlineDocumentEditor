// Real client address for rate limiting. HTTP uses Express' "trust proxy"; socket.io's handshake.address is ALWAYS the TCP peer, which
// behind the load balancer is the balancer itself, so one connect bucket would be shared by every user (Phase 5D fix). This applies the
// same TRUST_PROXY rule (hop count, or a proxy-addr list such as "loopback, 10.0.0.0/8") and, when unset, trusts nothing (headers ignored).
const proxyaddr = require("proxy-addr")

function trustFn() {
  const t = String(process.env.TRUST_PROXY || "").trim()
  if (!t) return () => false
  if (/^\d+$/.test(t)) { const hops = Number(t); return (_addr, i) => i < hops }
  return proxyaddr.compile(t.split(",").map((s) => s.trim()).filter(Boolean))
}

function clientAddress(req) {
  try { return proxyaddr(req, trustFn()) } catch { return (req && req.socket && req.socket.remoteAddress) || "unknown" }
}

module.exports = { clientAddress }
