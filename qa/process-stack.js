#!/usr/bin/env node
// PROCESS-LEVEL equivalent of docker-compose.yml, used where Docker images cannot be pulled/run.
// Real processes, same topology and configuration surface as the compose stack:
//   mongod --auth (root + least-privilege app user)  |  redis-server --requirepass  |  2 x node src/server.js (production env)
//   nginx LB from deploy/nginx-lb.conf (only the two upstream hostnames are substituted)  |  nginx serving the production SPA build
// It then runs qa/stack-smoke.js against the LB, gracefully removes backend 1 and checks its exit code and logs.
// NOT a container test: images, Dockerfiles, compose health checks and container signals are NOT exercised here.
// Env: MONGOD_BIN, NGINX_BIN, REDIS_BIN (optional), FRONTEND_BUILD (dir with a build made for API http://127.0.0.1:18081)
const { spawn, spawnSync } = require("node:child_process")
const fs = require("node:fs"), os = require("node:os"), path = require("node:path"), net = require("node:net")
const root = path.join(__dirname, ".."), backendDir = path.join(root, "backend")
const req = (m) => require(require.resolve(m, { paths: [backendDir] }))
const mongoose = req("mongoose")
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const free = () => new Promise((res) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)) }) })
const hex = (n) => require("node:crypto").randomBytes(n).toString("hex")
const WEB_PORT = 18080, API_PORT = 18081

const MONGOD = process.env.MONGOD_BIN, NGINX = process.env.NGINX_BIN
const REDIS = process.env.REDIS_BIN || spawnSync("which", ["redis-server"]).stdout.toString().trim()
const BUILD = process.env.FRONTEND_BUILD
if (!MONGOD || !NGINX || !REDIS || !BUILD) { console.error("need MONGOD_BIN NGINX_BIN redis-server FRONTEND_BUILD"); process.exit(2) }

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ode-stack-"))
const procs = [], logs = {}, exits = {}
const secrets = { root: hex(12), app: hex(12), redis: hex(12), jwt: hex(24) }
function start(name, cmd, args, env = {}) {
  const p = spawn(cmd, args, { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] })
  logs[name] = []; p.stdout.on("data", (d) => logs[name].push(String(d))); p.stderr.on("data", (d) => logs[name].push(String(d)))
  p.on("exit", (code, sig) => { exits[name] = { code, sig } })
  procs.push(p); p.pname = name; return p
}
async function waitHttp(url, ms = 30000) { const end = Date.now() + ms; while (Date.now() < end) { try { if ((await fetch(url)).status < 500) return } catch {} await sleep(200) } throw new Error("timeout " + url) }

async function main() {
  const mport = await free(), rport = await free(), b1 = await free(), b2 = await free(), fport = await free()
  fs.mkdirSync(path.join(tmp, "mongo")); fs.mkdirSync(path.join(tmp, "redis"))
  // MongoDB with auth: create root through the localhost exception, then the app user (what deploy/mongo-init.js does).
  const m = start("mongod", MONGOD, ["--dbpath", path.join(tmp, "mongo"), "--port", String(mport), "--bind_ip", "127.0.0.1", "--auth"])
  const admin = await (async () => { for (let i = 0; i < 60; i++) { try { const c = await mongoose.createConnection(`mongodb://127.0.0.1:${mport}/admin`, { serverSelectionTimeoutMS: 1000 }).asPromise(); return c } catch { await sleep(300) } } throw new Error("mongod did not start") })()
  await admin.db.command({ createUser: "root", pwd: secrets.root, roles: [{ role: "root", db: "admin" }] })
  await admin.close()
  const rootConn = await mongoose.createConnection(`mongodb://root:${secrets.root}@127.0.0.1:${mport}/admin?authSource=admin`).asPromise()
  await rootConn.useDb("online-document-editor").db.command({ createUser: "ode_app", pwd: secrets.app, roles: [{ role: "readWrite", db: "online-document-editor" }] })
  await rootConn.close()
  const appUri = `mongodb://ode_app:${secrets.app}@127.0.0.1:${mport}/online-document-editor?authSource=online-document-editor`
  const rootUri = `mongodb://root:${secrets.root}@127.0.0.1:${mport}/online-document-editor?authSource=admin`
  start("redis", REDIS, ["--port", String(rport), "--bind", "127.0.0.1", "--requirepass", secrets.redis, "--appendonly", "yes", "--dir", path.join(tmp, "redis")])
  await sleep(500)
  // backends with the same environment surface as docker-compose.yml
  const benv = (port) => ({ PORT: String(port), NODE_ENV: "production", MONGO_URI: appUri, REDIS_URL: `redis://:${secrets.redis}@127.0.0.1:${rport}`, JWT_SECRET: secrets.jwt,
    GOOGLE_CLIENT_ID: "", CLIENT_ORIGIN: `http://127.0.0.1:${WEB_PORT}`, TRUST_PROXY: "1", LOG_LEVEL: "info", SHUTDOWN_TIMEOUT_MS: "15000" })
  const p1 = start("backend1", "node", [path.join(backendDir, "src/server.js")], benv(b1))
  const p2 = start("backend2", "node", [path.join(backendDir, "src/server.js")], benv(b2))
  await Promise.all([waitHttp(`http://127.0.0.1:${b1}/ready`), waitHttp(`http://127.0.0.1:${b2}/ready`)])
  // frontend static server + load balancer, using the repository's nginx configuration files
  const mime = [path.join(path.dirname(path.dirname(NGINX)), "conf", "mime.types"), path.join(path.dirname(path.dirname(NGINX)), "etc/nginx/mime.types")].find((f) => fs.existsSync(f))
  const wrap = (confs) => `user root; daemon off; pid ${tmp}/nginx-${confs}.pid; error_log ${tmp}/nginx-${confs}.err warn;
events { worker_connections 512; }
http { include ${mime}; access_log off; client_body_temp_path ${tmp}/t-${confs}-b; proxy_temp_path ${tmp}/t-${confs}-p; fastcgi_temp_path ${tmp}/t-${confs}-f; uwsgi_temp_path ${tmp}/t-${confs}-u; scgi_temp_path ${tmp}/t-${confs}-s;
  include ${tmp}/${confs}.site; }\n`
  fs.writeFileSync(path.join(tmp, "fe.site"), fs.readFileSync(path.join(root, "frontend/nginx.conf"), "utf8").replace("listen 80;", `listen 127.0.0.1:${fport};`).replace("/usr/share/nginx/html", BUILD))
  fs.writeFileSync(path.join(tmp, "fe.conf"), wrap("fe"))
  fs.writeFileSync(path.join(tmp, "lb.site"), fs.readFileSync(path.join(root, "deploy/nginx-lb.conf"), "utf8")
    .replace("frontend:80", `127.0.0.1:${fport}`).replace("backend1:3000", `127.0.0.1:${b1}`).replace("backend2:3000", `127.0.0.1:${b2}`)
    .replace("listen 8080;", `listen 127.0.0.1:${WEB_PORT};`).replace("listen 8081;", `listen 127.0.0.1:${API_PORT};`))
  fs.writeFileSync(path.join(tmp, "lb.conf"), wrap("lb"))
  for (const n of ["fe", "lb"]) { const t = spawnSync(NGINX, ["-t", "-c", path.join(tmp, n + ".conf")], { encoding: "utf8" }); if (t.status !== 0) throw new Error("nginx -t failed: " + t.stderr); console.log(`nginx -t (${n}): ok`) }
  start("nginx-fe", NGINX, ["-c", path.join(tmp, "fe.conf")]); start("nginx-lb", NGINX, ["-c", path.join(tmp, "lb.conf")])
  await waitHttp(`http://127.0.0.1:${API_PORT}/lb-health`); await waitHttp(`http://127.0.0.1:${WEB_PORT}/lb-health`)
  console.log("processes running:", procs.map((p) => `${p.pname}(${p.pid})`).join(" "))

  const redisKeys = async () => { const { createClient } = req("redis"); const c = createClient({ url: `redis://:${secrets.redis}@127.0.0.1:${rport}` }); await c.connect(); const ks = await c.keys("ode:lock:*"); const out = []; for (const k of ks) out.push(`${k} ttl=${await c.pTTL(k)}`); await c.quit(); return out }
  const smoke = spawn("node", [path.join(root, "qa/stack-smoke.js")], { stdio: "inherit", env: { ...process.env, STACK_API: `http://127.0.0.1:${API_PORT}`, STACK_WEB: `http://127.0.0.1:${WEB_PORT}`,
    MONGO_URI: rootUri, JWT_SECRET: secrets.jwt, BACKEND_METRICS_URLS: `http://127.0.0.1:${b1},http://127.0.0.1:${b2}`, STOP_BACKEND1_CMD: `kill -TERM ${p1.pid}` } })
  const code = await new Promise((r) => smoke.on("exit", r))
  let extra = 0
  const chk = (name, ok, d = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${name}${d ? "  " + d : ""}`); if (!ok) extra++ }
  await sleep(500)
  chk("backend1 exited 0 on SIGTERM (graceful shutdown)", exits.backend1 && exits.backend1.code === 0, JSON.stringify(exits.backend1))
  chk("backend2 still running", !exits.backend2)
  const keys = await redisKeys()
  chk("no document lease left in Redis after the graceful stop", keys.length === 0, keys.join(", "))
  const allLogs = Object.values(logs).flat().join("")
  chk("no password/JWT secret appears in any process output", ![secrets.root, secrets.app, secrets.redis, secrets.jwt].some((s) => allLogs.includes(s)))
  chk("backend1 logged its shutdown", /shutdown/i.test(logs.backend1.join("")))
  console.log(`PROCESS-STACK SUMMARY smoke-exit=${code} extra-failures=${extra}`)
  return code || extra ? 1 : 0
}
const cleanup = async () => { for (const p of procs) { try { p.kill(p.pname.startsWith("nginx") ? "SIGQUIT" : "SIGKILL") } catch {} } await sleep(500); for (const p of procs) { try { p.kill("SIGKILL") } catch {} } await sleep(300); fs.rmSync(tmp, { recursive: true, force: true }) }
main().then(async (c) => { await cleanup(); process.exit(c) }).catch(async (e) => { console.error("HARNESS ERROR", e); for (const [n, l] of Object.entries(logs)) console.error(`--- ${n} ---\n` + l.join("").slice(-1500)); await cleanup(); process.exit(1) })
