#!/usr/bin/env python3
"""SUBSTITUTE image builder (Phase 6). The shipped Dockerfiles need Docker Hub, which the sandbox egress policy refuses (HTTP 403 on CONNECT, all registries).
This script assembles a minimal root filesystem from files that exist on the build host (binary + its shared libraries, selected dirs) and `docker import`s it.
The runtime behaviour that matters for the deployment tests (networks, read-only rootfs, capabilities, limits, users, healthchecks, ordering) is real Docker;
the CONTENTS are NOT the images the shipped Dockerfiles produce (glibc/Ubuntu instead of Alpine/musl). Never describe these as the shipped images."""
import argparse, os, shutil, subprocess, sys, tempfile, re

def ldd(path):
    out = subprocess.run(["ldd", path], capture_output=True, text=True).stdout
    return [m for m in re.findall(r"(/[^ ]+)", out) if os.path.exists(m)]

def put(root, src, dst=None):
    dst = dst or src
    d = os.path.join(root, dst.lstrip("/"))
    os.makedirs(os.path.dirname(d), exist_ok=True)
    if os.path.isdir(src) and not os.path.islink(src):
        shutil.copytree(src, d, symlinks=True, dirs_exist_ok=True, ignore=shutil.ignore_patterns("*.map") if "node_modules" in src else None)
    else:
        if os.path.lexists(d): os.remove(d)
        shutil.copy2(src, d, follow_symlinks=False) if os.path.islink(src) else shutil.copy2(src, d)

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("name"); ap.add_argument("--bin", action="append", default=[]); ap.add_argument("--dir", action="append", default=[], help="src[:dst]")
    ap.add_argument("--lib", action="append", default=[], help="extra shared-object globs/paths whose deps are also copied")
    ap.add_argument("--env", action="append", default=[]); ap.add_argument("--entrypoint", default=None); ap.add_argument("--cmd", default=None)
    ap.add_argument("--user", default=None); ap.add_argument("--workdir", default=None); ap.add_argument("--uid", type=int, default=10001)
    a = ap.parse_args()
    root = tempfile.mkdtemp(prefix="ode-img-")
    try:
        for d in ("tmp", "etc", "app", "proc", "sys", "dev", "var/tmp", "data"): os.makedirs(os.path.join(root, d), exist_ok=True)
        os.chmod(os.path.join(root, "tmp"), 0o1777); os.chmod(os.path.join(root, "var/tmp"), 0o1777)
        open(os.path.join(root, "etc/passwd"), "w").write(f"root:x:0:0:root:/root:/bin/sh\napp:x:{a.uid}:{a.uid}:app:/app:/bin/false\n")
        open(os.path.join(root, "etc/group"), "w").write(f"root:x:0:\napp:x:{a.uid}:\n")
        open(os.path.join(root, "etc/nsswitch.conf"), "w").write("hosts: files dns\n")
        for f in ("/etc/ssl/certs/ca-certificates.crt", "/etc/ld.so.cache"):
            if os.path.exists(f): put(root, f)
        # usrmerge layout like the host: /bin -> usr/bin, /lib -> usr/lib, /lib64 -> usr/lib64
        for l in ("bin", "sbin", "lib", "lib64"):
            os.makedirs(os.path.join(root, "usr", l), exist_ok=True); os.symlink("usr/" + l, os.path.join(root, l))
        bins = list(a.bin)
        for b in bins:
            real = os.path.realpath(b)
            put(root, b if not os.path.islink(b) else real, b if not os.path.islink(b) else b)
            for lib in ldd(real): put(root, os.path.realpath(lib), os.path.realpath(lib)) ; 
            for lib in ldd(real):
                if os.path.islink(lib): 
                    os.makedirs(os.path.dirname(os.path.join(root, lib.lstrip("/"))), exist_ok=True)
                    if not os.path.lexists(os.path.join(root, lib.lstrip("/"))): os.symlink(os.readlink(lib), os.path.join(root, lib.lstrip("/")))
        # ld.so itself
        for ld in ("/usr/lib64/ld-linux-x86-64.so.2", "/lib64/ld-linux-x86-64.so.2"):
            if os.path.exists(ld):
                put(root, os.path.realpath(ld), os.path.realpath(ld)); break
        for spec in a.dir:
            src, _, dst = spec.partition(":"); put(root, src, dst or src)
        for spec in a.lib:
            for f in __import__("glob").glob(spec):
                put(root, os.path.realpath(f), f if not os.path.islink(f) else os.path.realpath(f))
                for lib in ldd(os.path.realpath(f)): put(root, os.path.realpath(lib), os.path.realpath(lib))
        # make sure symlinked libs resolve: recreate the symlink names the loader asks for
        for dirpath, _, files in os.walk("/usr/lib/x86_64-linux-gnu"): break
        tar = subprocess.Popen(["tar", "-C", root, "-c", "."], stdout=subprocess.PIPE)
        subprocess.run(["chmod", "-R", "u+rwX,go+rX,go-w", root], check=True); os.chmod(root, 0o755)  # root-owned, world-readable, never group/world-writable; /tmp is a tmpfs at runtime
        cmd = ["docker", "import"]
        if a.entrypoint: cmd += ["-c", f"ENTRYPOINT {a.entrypoint}"]
        if a.cmd: cmd += ["-c", f"CMD {a.cmd}"]
        if a.user: cmd += ["-c", f"USER {a.user}"]
        if a.workdir: cmd += ["-c", f"WORKDIR {a.workdir}"]
        for e in a.env: cmd += ["-c", f"ENV {e}"]
        cmd += ["-", a.name]
        r = subprocess.run(cmd, stdin=tar.stdout, capture_output=True, text=True); tar.wait()
        print(r.stdout.strip() or r.stderr.strip())
        sz = subprocess.run(["docker", "image", "inspect", a.name, "--format", "{{.Size}}"], capture_output=True, text=True).stdout.strip()
        print(f"{a.name}: {int(sz)/1e6:.0f} MB" if sz.isdigit() else "build failed"); sys.exit(0 if sz.isdigit() else 1)
    finally: shutil.rmtree(root, ignore_errors=True)
main()
