"""Optional disposable integration smoke. Run with a matching Parallax source venv.

PARALLAX_SOURCE=/absolute/parallax /absolute/parallax/.venv/bin/python \
    apps/parallax-control/test/real-parallax-smoke.py

Only temporary repositories/stores are used. This verifies real HTTP integration
and restart identity, not actual desktop/model execution.
"""

import http.client
import json
import os
import pathlib
import subprocess
import tempfile
import threading
import uuid

from parallax.capture import identity
from parallax.control.server import DESTINATION, ControlAPI, ControlServer
from parallax.handoff.delivery import Field
from parallax.store.sqlite import SqliteLedgerStore
from parallax.understanding.service import grant_approval

ROOT = pathlib.Path(__file__).resolve().parents[3]
SOURCE = pathlib.Path(os.environ["PARALLAX_SOURCE"]).resolve()


def request(port, route, body, token):
    c = http.client.HTTPConnection("127.0.0.1", port, timeout=15)
    c.request(
        "POST",
        route,
        json.dumps(body),
        {"Content-Type": "application/json", "Authorization": "Bearer " + token},
    )
    r = c.getresponse()
    out = (r.status, json.loads(r.read()))
    c.close()
    return out


with tempfile.TemporaryDirectory(prefix="tandem-real-wire-") as name:
    root = pathlib.Path(name)
    repo = root / "repo"
    repo.mkdir()
    for args in [
        ("init", "-q"),
        (
            "-c",
            "user.name=Smoke",
            "-c",
            "user.email=smoke@example.invalid",
            "commit",
            "--allow-empty",
            "-qm",
            "fixture",
        ),
    ]:
        subprocess.run(["git", *args], cwd=repo, check=True, capture_output=True)
    store = root / "store"
    with SqliteLedgerStore(store) as ledger:
        identity.register(repo, ledger)
    grant_approval(store, DESTINATION, frozenset({Field.UNDERSTANDING}))
    upstream = ControlServer(0, ControlAPI(repo, store), "p" * 48)
    thread = threading.Thread(target=upstream.serve_forever, daemon=True)
    thread.start()
    author = str(uuid.uuid4())
    status, started = request(
        upstream.server_port,
        "/v1/tasks/start",
        {"session_id": author, "goal": "Test disposable continuation"},
        "p" * 48,
    )
    assert status == 200, started
    fixture = json.loads(
        (SOURCE / "tests/parallax/fixtures/understanding/discovery_r1.json").read_text()
    )
    status, saved = request(
        upstream.server_port,
        "/v1/understanding/save",
        {
            "session_id": author,
            "understanding": fixture,
            "expected_parent_id": None,
            "expected_generation": 0,
            "request_seq": started["selected_task"]["request_seq"],
        },
        "p" * 48,
    )
    assert status == 200, saved
    js = "import {Queue} from './apps/parallax-control/src/queue.mjs'; import {makeServer} from './apps/parallax-control/src/server.mjs'; const q=new Queue(process.env.SMOKE_DB,{}); const s=makeServer({token:'t'.repeat(48),backends:{probe:{url:process.env.SMOKE_BACKEND,tokenEnv:'PARALLAX_TEST_TOKEN'}}},q); s.listen(0,'127.0.0.1',()=>console.log(s.address().port)); process.on('SIGTERM',()=>{s.close();q.close().then(()=>process.exit(0))});"
    env = {
        **os.environ,
        "SMOKE_DB": str(root / "jobs.sqlite"),
        "SMOKE_BACKEND": f"http://127.0.0.1:{upstream.server_port}",
        "PARALLAX_TEST_TOKEN": "p" * 48,
    }

    def launch():
        p = subprocess.Popen(
            ["node", "--input-type=module", "-e", js],
            cwd=ROOT,
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        return p, int(p.stdout.readline())

    p, port = launch()

    def call(operation, args):
        return request(
            port,
            "/api/parallax",
            {"backend": "probe", "operation": operation, "arguments": args},
            "t" * 48,
        )

    try:
        status, selected = call("select", {"task_id": started["task_id"]})
        assert status == 200, selected
        status, preview = call("preview", {})
        assert status == 200, preview
        assert preview["understanding"]["understanding_id"] == saved["understanding_id"]
        status, accepted = call(
            "accept", {"selection_token": preview["selection_token"]}
        )
        assert status == 200 and accepted["took_over"], accepted
        before = (
            accepted["binding"]["session_id"]
            if "session_id" in accepted["binding"]
            else accepted["binding"]
        )
        p.terminate()
        p.wait(timeout=10)
        p, port = launch()
        status, current = call("status", {})
        assert status == 200, current
        assert current["selected_task"]["you_are_holder"] is True, current
        assert current["selected_task"]["holder_generation"] == 1, current
        status, read = call("read", {})
        assert status == 200, read
        assert read["understanding"]["understanding_id"] == saved["understanding_id"]
        print(
            json.dumps(
                {
                    "result": "PASS",
                    "real_parallax_http": True,
                    "create_save_select_preview_accept_read": True,
                    "restart_holder_identity_preserved": True,
                    "generation_after_restart": 1,
                    "actual_model_execution": False,
                }
            )
        )
    finally:
        p.terminate()
        p.wait(timeout=10)
        upstream.shutdown()
        upstream.server_close()
        thread.join(5)
