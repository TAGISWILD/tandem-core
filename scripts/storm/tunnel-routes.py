#!/usr/bin/env python3
"""Add hostnames to storm's Cloudflare Tunnel without risking the live ones.

    sudo scripts/storm/tunnel-routes.py --route tandem-staging=8787 --route tandem-git-staging=8787 \
        --overwrite-dns tandem-staging
    scripts/storm/tunnel-routes.py --dry-run --route ...        # no root needed

Order of operations (each step aborts before touching what's running):
  1. build the new config in a temp file and `cloudflared ingress validate` it
  2. record the HTTP status of every hostname the tunnel already serves
  3. back up the live config, install the new one
  4. create the DNS routes (if one fails, restore the config: nothing restarted yet)
  5. restart cloudflared, then re-check every existing hostname
  6. any hostname that answered before and doesn't now -> restore backup, restart

Hardened replacement for ~/setupCF.py (see docs/handoff/2026-11-03-storm-staging.md).
"""
import argparse, os, re, shutil, subprocess, sys, time, urllib.request, ssl

import yaml

CONFIG = "/etc/cloudflared/config.yml"
ZONE = "ethiccode.in"
LABEL = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")


def status(host: str) -> int:
    """HTTP status of https://host/ (0 = unreachable). Redirects aren't followed."""
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *a, **k):
            return None
    opener = urllib.request.build_opener(NoRedirect, urllib.request.HTTPSHandler(context=ssl.create_default_context()))
    try:
        # Cloudflare's bot protection answers Python's default user agent with
        # 403 before the tunnel is even consulted, which would hide a broken
        # tunnel. Identify as an ordinary client.
        req = urllib.request.Request(f"https://{host}/", method="HEAD",
                                     headers={"User-Agent": "Mozilla/5.0 (tandem tunnel healthcheck)"})
        return opener.open(req, timeout=10).status
    except urllib.error.HTTPError as e:
        return e.code
    except Exception:
        return 0


def healthy(code: int) -> bool:
    # 502-504/530 and 0 mean the tunnel or origin is gone; anything else is the app answering.
    return code != 0 and code not in (502, 503, 504, 530)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--route", action="append", required=True, metavar="SUB=PORT")
    ap.add_argument("--overwrite-dns", action="append", default=[], metavar="SUB",
                    help="replace an existing DNS record for SUB (e.g. one pointing at Fly)")
    ap.add_argument("--dry-run", action="store_true")
    a = ap.parse_args()

    routes = []
    for r in a.route:
        sub, _, port = r.partition("=")
        if not LABEL.fullmatch(sub):
            sys.exit(f"{sub!r}: one lowercase DNS label only (Universal SSL covers one level)")
        if not port.isdigit() or not 1 <= int(port) <= 65535:
            sys.exit(f"{r!r}: bad port")
        routes.append((f"{sub}.{ZONE}", int(port), sub in a.overwrite_dns))

    with open(CONFIG) as f:
        data = yaml.safe_load(f)
    ingress = data.get("ingress", [])
    existing = [i["hostname"] for i in ingress if "hostname" in i]
    new = [r for r in routes if r[0] not in existing]
    if not new:
        print("all routes already present; nothing to do")
        return
    fallback = ingress.pop() if ingress and "hostname" not in ingress[-1] else {"service": "http_status:404"}
    ingress += [{"hostname": h, "service": f"http://localhost:{p}"} for h, p, _ in new] + [fallback]
    data["ingress"] = ingress

    tmp = f"/tmp/cloudflared-config-{os.getpid()}.yml"
    with open(tmp, "w") as f:
        yaml.safe_dump(data, f, sort_keys=False)
    if subprocess.run(["cloudflared", "tunnel", "--config", tmp, "ingress", "validate"]).returncode != 0:
        os.remove(tmp)
        sys.exit("new config failed validation; nothing changed")
    print("new config validates:", ", ".join(f"{h} -> :{p}" for h, p, _ in new))

    live = sorted(set(existing))
    before = {h: status(h) for h in live}
    print("existing hostnames before:", " ".join(f"{h}={c}" for h, c in before.items()))

    if a.dry_run:
        os.remove(tmp)
        print("dry run: stopping before any change")
        return
    if os.geteuid() != 0:
        os.remove(tmp)
        sys.exit("run with sudo (or --dry-run)")

    backup = f"{CONFIG}.bak-tandem-{time.strftime('%Y%m%d-%H%M%S')}"
    shutil.copy2(CONFIG, backup)
    shutil.copymode(CONFIG, tmp)
    os.replace(tmp, CONFIG)
    print(f"installed new config (backup {backup})")

    for host, _, overwrite in new:
        cmd = ["cloudflared", "tunnel", "route", "dns"] + (["--overwrite-dns"] if overwrite else []) + [data["tunnel"], host]
        if subprocess.run(cmd).returncode != 0:
            shutil.copy2(backup, CONFIG)
            sys.exit(f"DNS route for {host} failed; config restored from {backup}, cloudflared not restarted")

    def restart() -> bool:
        return subprocess.run(["systemctl", "restart", "cloudflared"]).returncode == 0

    ok = restart()
    time.sleep(8)
    after = {h: status(h) for h in live}
    broken = [h for h in live if healthy(before[h]) and not healthy(after[h])]
    if not ok or broken:
        shutil.copy2(backup, CONFIG)
        restart()
        sys.exit(f"cloudflared restart={'ok' if ok else 'FAILED'}, broken after restart: {broken or 'none'}. "
                 f"Restored {backup} and restarted. DNS records created above were left in place.")
    print("existing hostnames after: ", " ".join(f"{h}={c}" for h, c in after.items()))
    for host, port, _ in new:
        print(f"OK https://{host} -> localhost:{port}  (now {status(host)})")


if __name__ == "__main__":
    main()
