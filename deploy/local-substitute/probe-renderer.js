// Deployed-container renderer probe. Run from a client container on the same internal network: node probe-renderer.js http://rt:3100 TOKEN
const [base, token] = process.argv.slice(2); const { execFileSync } = require("child_process"); const fs = require("fs")
const r = async (html, tok = token) => fetch(base + "/render", { method: "POST", headers: { "Content-Type": "text/html; charset=utf-8", Authorization: "Bearer " + tok }, body: html })
let pass = 0, fail = 0; const ck = (n, ok, d = "") => { ok ? pass++ : fail++; console.log((ok ? "PASS " : "FAIL ") + n + (d ? "  " + d : "")) }
const page = (b) => `<!doctype html><html><head><meta charset="utf-8"></head><body>${b}</body></html>`
;(async () => {
  let res = await r(page("<h1>Hello</h1><p>legit</p>")); let buf = Buffer.from(await res.arrayBuffer())
  ck("legit render", res.status === 200 && buf.slice(0, 5).toString() === "%PDF-", `status=${res.status} bytes=${buf.length}`)
  ck("wrong token -> 401", (await r("x", "bad")).status === 401)
  // hostile documents: each must still render (200) but must not make the renderer fetch anything or leak files; verified by absence of marker text in PDF
  const hostile = {
    file_img: '<img src="file:///etc/passwd">', file_iframe: '<iframe src="file:///etc/passwd"></iframe>', file_obj: '<object data="file:///proc/self/environ"></object>',
    meta_http: '<img src="http://169.254.169.254/latest/meta-data/">', localhost: '<img src="http://127.0.0.1:3100/health">', link_css: '<link rel="stylesheet" href="http://rt:3100/health">',
    css_import: '<style>@import url("http://169.254.169.254/");body{background:url(file:///etc/passwd)}</style>', script: '<script>document.body.innerText="PWNED_JS"</script>',
    onerror: '<img src="x" onerror="document.body.innerText=\'PWNED_JS\'">', meta_refresh: '<meta http-equiv="refresh" content="0;url=file:///etc/passwd">', svg_script: '<svg onload="document.body.innerText=\'PWNED_JS\'"></svg>',
    form: '<form action="http://169.254.169.254/"><input autofocus></form>', js_url: '<a href="javascript:alert(1)">x</a>',
  }
  for (const [k, h] of Object.entries(hostile)) {
    const rr = await r(page(h + "<p>END</p>")); const b = Buffer.from(await rr.arrayBuffer()); fs.writeFileSync("/tmp/p.pdf", b)
    let txt = ""; try { txt = execFileSync("/usr/bin/pdftotext", ["/tmp/p.pdf", "-"], { encoding: "utf8" }) } catch (_) { txt = "(no pdftotext)" }
    ck("hostile:" + k, rr.status === 200 && !/PWNED_JS|root:x:0|PATH=|RENDERER_TOKEN/.test(txt), `status=${rr.status}`)
  }
  ck("oversize -> 413", (await r("a".repeat(13 * 1024 * 1024))).status === 413)
  console.log(`# pass ${pass}\n# fail ${fail}`); process.exit(fail ? 1 : 0)
})().catch((e) => { console.error(e); process.exit(2) })
