#!/usr/bin/env node
// Automated hardening inspection of the RUNNING Compose stack (project `ode`). Prints PASS/FAIL lines and "# pass N / # fail N".
// Env: COMPOSE_FILE (the file set that is running), VERIFY_OUT (optional; images.json is compared when present), REQUIRE_SHIPPED=1 (default: fail if an ode image lacks the shipped-dockerfile label).
const { execSync } = require("child_process"), fs = require("fs")
const sh = (c) => execSync(c, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()
let pass = 0, fail = 0; const chk = (n, ok, x = "") => { ok ? pass++ : fail++; console.log(`${ok ? "PASS" : "FAIL"}  ${n}${x ? "  " + x : ""}`) }
const tryOut = (c) => { try { return sh(c) } catch (e) { return "ERR: " + String(e.message).split("\n")[0] } } // a command that cannot run yields a FAILing check, not a crash
const manual = []; const note = (m) => manual.push(m)
const cid = (svc) => sh(`docker compose ps -q ${svc}`).split("\n")[0]
const insp = (id) => JSON.parse(sh(`docker inspect ${id}`))[0]
const exec = (svc, cmd) => { try { return sh(`docker compose exec -T ${svc} sh -c ${JSON.stringify(cmd)}`) } catch (e) { return "" } } // a failing exec makes the dependent check FAIL, it never crashes the run
const nodeProbe = (svc, host, port) => { try { return sh(`docker compose exec -T ${svc} node -e "const s=require('net').connect({host:'${host}',port:${port},timeout:3000});s.on('connect',()=>{console.log('OPEN');process.exit(0)});s.on('error',e=>{console.log('CLOSED '+e.code);process.exit(0)});s.on('timeout',()=>{console.log('CLOSED TIMEOUT');process.exit(0)})"`).split("\n").pop() } catch (e) { return "CLOSED exec-error" } }
const smoke = (process.env.COMPOSE_FILE || "").includes("docker-compose.smoke.yml")
let images = null; try { images = JSON.parse(fs.readFileSync((process.env.VERIFY_OUT || ".") + "/images.json", "utf8")) } catch (_) {}
const SVCS = ["backend1", "backend2", "renderer", "frontend", "lb", "render-proxy", "mongo", "redis"].filter((s) => cid(s))
if (!SVCS.length) { console.log("FAIL  no running services found (is COMPOSE_FILE set and the stack up?)\n\n# pass 0\n# fail 1"); process.exit(1) }
const I = {}; for (const s of SVCS) I[s] = insp(cid(s))
chk("all expected services exist", ["backend1", "backend2", "renderer", "frontend", "lb", "render-proxy", "mongo", "redis"].every((s) => I[s]), SVCS.join(","))
// --- images: built ones must come from the shipped Dockerfiles
for (const s of ["backend1", "backend2", "renderer", "frontend"].filter((x) => I[x])) { const lab = I[s].Config.Labels["ode.verification.build"]; const want = images && images.images.find((i) => i.tag.startsWith("ode-shipped-" + (s.startsWith("backend") ? "backend" : s) + ":")); chk(`${s}: image is the shipped-Dockerfile build (label + id)`, lab === "shipped-dockerfile" && (!want || want.id === I[s].Image), `image=${I[s].Image.slice(0, 19)} label=${lab}`) }
// --- published ports
for (const s of SVCS) { const pb = I[s].HostConfig.PortBindings || {}; const keys = Object.keys(pb)
  if (s === "lb") chk("lb publishes only 8080 and 8081", keys.sort().join() === "8080/tcp,8081/tcp", keys.join())
  else if (s === "mongo" && smoke) chk("mongo: only the TEST-ONLY loopback publication from deploy/docker-compose.smoke.yml", keys.length === 1 && pb[keys[0]].every((b) => b.HostIp === "127.0.0.1"), JSON.stringify(pb))
  else chk(`${s}: publishes no host port`, keys.length === 0, keys.join()) }
// --- hardening of the services we build
for (const s of ["backend1", "backend2", "renderer"].filter((x) => I[x])) { const h = I[s].HostConfig, st = exec(s, "grep -E '^(Uid|CapEff|NoNewPrivs):' /proc/1/status | tr '\\n\\t' '  '")
  const uid = +(st.match(/Uid:\s+(\d+)/) || [])[1], cap = (st.match(/CapEff:\s+(\w+)/) || [])[1], nnp = (st.match(/NoNewPrivs:\s+(\d)/) || [])[1]
  chk(`${s}: PID 1 runs as non-root`, uid > 0, `uid=${uid} Config.User=${I[s].Config.User}`)
  chk(`${s}: no effective capabilities`, /^0+$/.test(cap || "x"), `CapEff=${cap}`); chk(`${s}: no-new-privileges active`, nnp === "1", `NoNewPrivs=${nnp}`)
  chk(`${s}: read-only root filesystem`, h.ReadonlyRootfs === true); chk(`${s}: cap_drop ALL`, (h.CapDrop || []).includes("ALL") && !(h.CapAdd || []).length, JSON.stringify(h.CapDrop))
  chk(`${s}: memory limit set`, h.Memory > 0, `${h.Memory}`); chk(`${s}: pids limit set`, h.PidsLimit > 0, `${h.PidsLimit}`)
  chk(`${s}: tmpfs /tmp present`, !!(h.Tmpfs && h.Tmpfs["/tmp"]), JSON.stringify(h.Tmpfs)); if (s === "renderer") chk("renderer: CPU limit set", h.NanoCpus > 0, `${h.NanoCpus}`) }
if (I.renderer) chk("renderer: PID 1 uid is 10001 (shipped USER)", /uid=10001/.test(`uid=${(exec("renderer", "grep '^Uid:' /proc/1/status") || "").split(/\s+/)[1]}`))
for (const s of SVCS) { const so = I[s].HostConfig.SecurityOpt || []; chk(`${s}: no-new-privileges configured`, so.some((x) => x.startsWith("no-new-privileges")), JSON.stringify(so))
  chk(`${s}: container healthy`, !I[s].State.Health || I[s].State.Health.Status === "healthy", I[s].State.Health && I[s].State.Health.Status) }
for (const s of ["frontend", "lb", "render-proxy", "mongo", "redis"].filter((x) => I[x])) { let u = "?"; try { u = exec(s, "id -u") } catch (_) {} note(`${s}: official/stock image; PID-1 uid=${u}, Config.User='${I[s].Config.User}', ReadonlyRootfs=${I[s].HostConfig.ReadonlyRootfs}, CapDrop=${JSON.stringify(I[s].HostConfig.CapDrop)} - review whether this is acceptable (nginx/mongo/redis normally start as root and drop to a service user)`) }
// --- networks
const nets = (s) => (I[s] ? Object.keys(I[s].NetworkSettings.Networks) : [])
chk("renderer is attached to exactly one network: ode_render", nets("renderer").join() === "ode_render", nets("renderer").join())
chk("backends are NOT on the render network", !nets("backend1").includes("ode_render") && !nets("backend2").includes("ode_render"))
chk("render-proxy is on both default and render networks", nets("render-proxy").includes("ode_render") && nets("render-proxy").includes("ode_default"), nets("render-proxy").join())
let rn; try { rn = JSON.parse(sh("docker network inspect ode_render"))[0] } catch (e) { rn = { Internal: false, Options: {}, IPAM: { Config: [] } }; chk("render network ode_render exists", false) }
chk("render network is internal", rn.Internal === true); chk("render network has gateway_mode_ipv4=isolated applied", (rn.Options || {})["com.docker.network.bridge.gateway_mode_ipv4"] === "isolated", JSON.stringify(rn.Options))
// --- reachability (real TCP probes executed inside the containers)
for (const [h, p] of [["backend1", 3000], ["backend2", 3000], ["mongo", 27017], ["redis", 6379], ["lb", 8081], ["frontend", 80], ["1.1.1.1", 443], [(rn.IPAM.Config[0] || {}).Gateway || "172.99.0.1", 3000]]) { const r = nodeProbe("renderer", h, p); chk(`renderer cannot reach ${h}:${p}`, r.startsWith("CLOSED"), r) }
const direct = nodeProbe("backend1", "renderer", 3100); chk("backend1 cannot reach the renderer directly (renderer:3100)", direct.startsWith("CLOSED"), direct)
const viaProxy = nodeProbe("backend1", "render-proxy", 3100); chk("backend1 reaches the renderer only through render-proxy:3100", viaProxy === "OPEN", viaProxy)
// --- browser engine only in the renderer
const imgOf = (s) => (I[s] ? I[s].Config.Image : "missing")
for (const s of ["backend1", "frontend"]) { const o = tryOut(`docker run --rm --entrypoint sh ${imgOf(s)} -c "ls /app/node_modules 2>/dev/null | grep -i puppeteer; command -v chromium chromium-browser google-chrome google-chrome-stable; true"`); chk(`${s} image contains no puppeteer/chromium`, o === "", o) }
{ const o = tryOut(`docker run --rm --entrypoint sh ${imgOf("renderer")} -c "ls /app/node_modules | grep -i puppeteer; command -v chromium chromium-browser"`); chk("renderer image contains puppeteer-core and chromium", /puppeteer-core/.test(o) && /chromium/.test(o), o.replace(/\n/g, " ")) }
// --- readiness through the load balancer
try { const r = sh("curl -s -o /dev/null -w '%{http_code}' http://localhost:8081/ready"); chk("lb /ready answers 200", r === "200", r) } catch (e) { chk("lb /ready answers 200", false, String(e)) }
console.log("\nMANUAL REVIEW (not asserted automatically):"); manual.forEach((m) => console.log(" - " + m))
console.log(" - review each shipped Dockerfile (USER, pinned bases, no secrets in layers: `docker history --no-trunc <image>`), image sizes and the .dockerignore\n - confirm host kernel/Docker version supports gateway_mode_ipv4=isolated (the check above proves it is applied)")
console.log(`\n# pass ${pass}\n# fail ${fail}`); process.exit(fail ? 1 : 0)
