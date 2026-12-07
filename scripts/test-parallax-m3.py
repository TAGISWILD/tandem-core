#!/usr/bin/env python3
"""Run Parallax M3 against a disposable native PostgreSQL cluster and Tandem.

Requires a built Tandem web app/orchestrator and a Parallax source virtualenv.
No existing database URL or deployment credentials are used. Use PostgreSQL 16
for release evidence; other versions are supplemental compatibility checks.
"""

import argparse
import os
import socket
import subprocess
import tempfile
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--parallax-source", required=True, type=Path)
    parser.add_argument("--pg-bin", required=True, type=Path)
    args = parser.parse_args()
    source = args.parallax_source.resolve()
    python = source / ".venv/bin/python"
    pg_bin = args.pg_bin.resolve()
    for file in [
        python,
        ROOT / "target/debug/orchestrator",
        ROOT / "apps/web/.next/BUILD_ID",
        *(pg_bin / name for name in ("initdb", "pg_ctl", "psql")),
    ]:
        if not file.is_file():
            parser.error(f"Missing prerequisite: {file}")
    subprocess.run([str(pg_bin / "psql"), "--version"], check=True)
    processes, logs = [], []
    # Do not inherit live database URLs, bootstrap credentials or Redis endpoints.
    env = {
        key: value
        for key, value in os.environ.items()
        if not key.startswith(("TANDEM_", "PARALLAX_", "PG"))
        and key
        not in ("DATABASE_URL", "REDIS_URL", "PORT", "NODE_OPTIONS", "PYTHONPATH")
    }
    env["PYTHONPATH"] = str(source)
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    with tempfile.TemporaryDirectory(prefix="tandem-m3-") as tmp:
        scratch = Path(tmp)
        data = scratch / "pg"
        port = free_port()
        started = False

        def sql(statement, database="postgres"):
            result = subprocess.run(
                [
                    str(pg_bin / "psql"),
                    "-h",
                    "127.0.0.1",
                    "-p",
                    str(port),
                    "-U",
                    "owner",
                    "-d",
                    database,
                    "-Xq",
                    "-v",
                    "ON_ERROR_STOP=1",
                ],
                input=statement,
                text=True,
                capture_output=True,
                env=env,
                timeout=60,
                check=False,
            )
            if result.returncode:
                raise RuntimeError(result.stderr)

        def url(database, role="owner"):
            return f"postgres://{role}@127.0.0.1:{port}/{database}?sslmode=disable"

        def launch(command, database, role, extra=None, cwd=ROOT, orchestrator=False):
            service_port = free_port()
            log = (scratch / f"service-{service_port}.log").open("w+")
            logs.append(log)
            settings = {
                **env,
                "DATABASE_URL": url(database, role),
                "PORT": str(service_port),
                "TANDEM_PARALLAX_CURSOR_KEY": "12" * 32,
                "TANDEM_BOOTSTRAP_TOKEN": "disposable-fixture-" + "x" * 40,
                **(extra or {}),
            }
            if orchestrator:
                settings.update(
                    TANDEM_ORCH_ADDR=f"127.0.0.1:{service_port}",
                    TANDEM_MERGE_QUEUE="off",
                )
            command = [part.replace("{port}", str(service_port)) for part in command]
            proc = subprocess.Popen(
                command, cwd=cwd, env=settings, stdout=log, stderr=subprocess.STDOUT
            )
            processes.append(proc)
            origin = f"http://127.0.0.1:{service_port}"
            for _ in range(100):
                try:
                    with urllib.request.urlopen(origin + "/healthz", timeout=1):
                        return origin
                except (OSError, TimeoutError):
                    if proc.poll() is not None:
                        break
                    time.sleep(0.1)
            raise RuntimeError(f"Service startup failed: {command[0]}")

        def web(database):
            return launch(
                [
                    "node",
                    "node_modules/next/dist/bin/next",
                    "start",
                    "-H",
                    "127.0.0.1",
                    "-p",
                    "{port}",
                ],
                database,
                "tandem_web",
                cwd=ROOT / "apps/web",
            )

        try:
            subprocess.run(
                [
                    str(pg_bin / "initdb"),
                    "-D",
                    str(data),
                    "-U",
                    "owner",
                    "-A",
                    "trust",
                    "--no-locale",
                ],
                check=True,
                stdout=subprocess.DEVNULL,
                env=env,
            )
            subprocess.run(
                [
                    str(pg_bin / "pg_ctl"),
                    "-D",
                    str(data),
                    "-l",
                    str(scratch / "postgres.log"),
                    "-o",
                    f"-h 127.0.0.1 -p {port} -k {scratch}",
                    "-w",
                    "start",
                ],
                check=True,
                env=env,
            )
            started = True
            sql(
                "CREATE ROLE tandem_app NOLOGIN; CREATE ROLE tandem_worker NOLOGIN; "
                "CREATE ROLE tandem_relay NOLOGIN; CREATE ROLE tandem_web LOGIN IN ROLE tandem_app; "
                "CREATE ROLE tandem_mcp LOGIN IN ROLE tandem_app; CREATE ROLE tandem_git LOGIN IN ROLE tandem_app; "
                "CREATE ROLE tandem_orch LOGIN IN ROLE tandem_worker; CREATE ROLE tandem_events LOGIN IN ROLE tandem_relay;"
            )
            for migration in sorted((ROOT / "db/migrations").glob("*.sql")):
                up = (
                    migration.read_text()
                    .split("-- migrate:down")[0]
                    .split("-- migrate:up")[1]
                )
                sql("BEGIN;\n" + up + "\nCOMMIT;")
            names = (
                "m3_ops",
                "m3_projections",
                "m3_claims",
                "m3_purge",
                "m3_rebuild",
                "m3_roles",
                "s08_target",
            )
            for name in names:
                sql(f"CREATE DATABASE {name} TEMPLATE postgres;", "template1")
            sql("CREATE ROLE s08_operator LOGIN IN ROLE parallax_maintenance;")
            origins = {name: web(name) for name in names}
            mcp = {
                name: launch(
                    ["node", "apps/mcp/src/server.ts"],
                    name,
                    "tandem_mcp",
                    {"TANDEM_PARALLAX_WEB_ORIGIN": origins[name]},
                )
                for name in ("m3_projections", "m3_roles")
            }
            wakes = {
                name: [
                    launch(
                        ["node", "services/events-gw/src/server.ts"],
                        name,
                        "tandem_events",
                    ).replace("http:", "ws:")
                    + "/api/parallax/v1/wake"
                    for _ in range(count)
                ]
                for name, count in [("m3_claims", 2), ("m3_roles", 1)]
            }
            launch(
                [str(ROOT / "target/debug/orchestrator")],
                "m3_purge",
                "tandem_orch",
                orchestrator=True,
            )
            settings = {
                "TANDEM_M3_SOURCE": str(ROOT),
                "TANDEM_M3_PSQL": str(pg_bin / "psql"),
                "TANDEM_M3_OPS_OWNER_DATABASE_URL": url("m3_ops"),
                "TANDEM_M3_OPS_WEB_DATABASE_URL": url("m3_ops", "tandem_web"),
                "TANDEM_M3_OPS_WEB_ORIGIN": origins["m3_ops"],
                "TANDEM_M3_PROJECTIONS_OWNER_DATABASE_URL": url("m3_projections"),
                "TANDEM_M3_PROJECTIONS_WEB_ORIGIN": origins["m3_projections"],
                "TANDEM_M3_PROJECTIONS_MCP_URL": mcp["m3_projections"] + "/mcp/",
                "TANDEM_M3_RECOVERY_OWNER_DATABASE_URL": url("postgres"),
                "TANDEM_M3_CLAIMS_OWNER_DATABASE_URL": url("m3_claims"),
                "TANDEM_M3_CLAIMS_WEB_ORIGIN": origins["m3_claims"],
                "TANDEM_M3_CLAIMS_WAKE_URLS": ",".join(wakes["m3_claims"]),
                "TANDEM_M3_PURGE_OWNER_DATABASE_URL": url("m3_purge"),
                "TANDEM_M3_PURGE_WEB_ORIGIN": origins["m3_purge"],
                "TANDEM_S05_TEST_PSQL": str(pg_bin / "psql"),
                "TANDEM_S05_TEST_DATABASE_URL": url("m3_rebuild"),
                "TANDEM_S05_TEST_WEB_ORIGIN": origins["m3_rebuild"],
                "TANDEM_S05_TEST_TANDEM_SOURCE": str(ROOT),
                "TANDEM_S08_WEB_ORIGIN": origins["s08_target"],
                "TANDEM_S08_SOURCE": str(ROOT),
                "TANDEM_S08_PSQL": str(pg_bin / "psql"),
                "TANDEM_S08_TARGET_OWNER": url("s08_target"),
                "TANDEM_S08_AUTHORITY_OWNER": url("s08_authority"),
                "TANDEM_PARALLAX_AUTHORITY_DATABASE_URL": url(
                    "s08_authority", "s08_operator"
                ),
                "TANDEM_PARALLAX_RESTORE_DATABASE_URL": url(
                    "s08_target", "s08_operator"
                ),
                "TANDEM_SOURCE": str(ROOT),
                "TANDEM_S09_WEB_ORIGIN": origins["m3_roles"],
                "TANDEM_S09_MCP_URL": mcp["m3_roles"] + "/mcp/",
                "TANDEM_S09_WAKE_URL": wakes["m3_roles"][0],
                "TANDEM_S09_PSQL": str(pg_bin / "psql"),
                "TANDEM_S09_OWNER_DATABASE_URL": url("m3_roles"),
            }
            subprocess.run(
                [str(python), "tests/benchmarks/parallax/gate.py", "M3"],
                cwd=source,
                env={**env, **settings},
                check=True,
                timeout=600,
            )
        except Exception:
            for log in logs:
                log.flush()
                log.seek(0)
                print(f"--- {Path(log.name).name} ---\n{log.read()[-3000:]}")
            raise
        finally:
            for proc in processes:
                if proc.poll() is None:
                    proc.terminate()
            for proc in processes:
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()
            for log in logs:
                log.close()
            if started:
                subprocess.run(
                    [
                        str(pg_bin / "pg_ctl"),
                        "-D",
                        str(data),
                        "-m",
                        "immediate",
                        "-w",
                        "stop",
                    ],
                    check=True,
                    env=env,
                )


if __name__ == "__main__":
    main()
