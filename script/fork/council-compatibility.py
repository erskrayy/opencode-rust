#!/usr/bin/env python3
"""Exercise native /council with mixed Responses and Chat streaming fixtures, entirely offline."""
import argparse
import base64
import concurrent.futures
import http.server
import json
import os
from pathlib import Path
import shutil
import signal
import socket
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--checkout", default=str(Path(__file__).resolve().parents[2]))
    parser.add_argument("--inside", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--workspace", help=argparse.SUPPRESS)
    args = parser.parse_args()
    if not args.inside:
        bun = shutil.which("bun")
        if not bun:
            parser.error("Bun must be on PATH")
        with tempfile.TemporaryDirectory(prefix="opencode-council-offline-") as temp:
            root = Path(temp)
            checkout = root / "checkout"
            checkout.mkdir()
            (root / "bun").touch()
            (root / "harness.py").touch()
            return subprocess.call([
                "bwrap", "--unshare-net", "--die-with-parent", "--clearenv",
                "--setenv", "PATH", "/usr/bin:/bin", "--ro-bind", "/", "/",
                "--tmpfs", "/home", "--tmpfs", "/etc", "--proc", "/proc", "--dev", "/dev",
                "--bind", temp, temp, "--ro-bind", str(Path(args.checkout).resolve()), str(checkout),
                "--ro-bind", str(Path(bun).resolve()), str(root / "bun"),
                "--ro-bind", str(Path(__file__).resolve()), str(root / "harness.py"),
                "--chdir", temp, "/usr/bin/python3", str(root / "harness.py"),
                "--inside", "--workspace", temp, "--checkout", str(checkout),
            ])

    root = Path(args.workspace)
    project = root / "project"
    project.mkdir()
    fixture = project / "fixture.txt"
    fixture.write_text("COUNCIL_FIXTURE_UNCHANGED\n")
    captures = []
    live_events = []
    gates = {1: threading.Event()}
    capture_lock = threading.Lock()
    restoration_mismatches = []
    paused_requests = set()

    class ModelHandler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_GET(self):
            self.send_response(404)
            self.end_headers()

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))))
            with capture_lock:
                captures.append({"path": self.path, "body": body})
                number = len(captures)
            text = f"COUNCIL_RESPONSE_{number}: model {body.get('model')}. "
            text += "Plan: inspect fixture, propose one reviewed change, execute only after explicit approval."
            item = {"type": "message", "id": f"message_{number}", "role": "assistant",
                    "content": [{"type": "output_text", "text": text}]}
            events = [
                {"type": "response.created", "response": {"id": f"response_{number}"}},
                {"type": "response.output_item.added", "output_index": 0, "item": {**item, "content": []}},
            ]
            # Multiple text deltas, with frame boundaries deliberately split across writes.
            for delta in [text[:19], text[19:]]:
                events.append({"type": "response.output_text.delta", "item_id": item["id"],
                               "content_index": 0, "delta": delta})
            events += [
                {"type": "response.output_item.done", "output_index": 0, "item": item},
                {"type": "response.completed", "response": {"id": f"response_{number}",
                 "status": "completed", "output": [item],
                 "usage": {"input_tokens": 30, "output_tokens": 15, "total_tokens": 45}}},
            ]
            if self.path.endswith("/chat/completions"):
                chunks = [{"id": f"chat_{number}", "object": "chat.completion.chunk", "model": body.get("model"),
                           "choices": [{"index": 0, "delta": delta, "finish_reason": finish}]}
                          for delta, finish in [({"role": "assistant", "content": text[:19]}, None),
                                                ({"content": text[19:]}, None), ({}, "stop")]]
                chunks.append({"id": f"chat_{number}", "object": "chat.completion.chunk", "choices": [],
                               "usage": {"prompt_tokens": 30, "completion_tokens": 15, "total_tokens": 45}})
                frames = [("data: " + json.dumps(chunk) + "\n\n", index < 2)
                          for index, chunk in enumerate(chunks)] + [("data: [DONE]\n\n", False)]
            else:
                frames = [("event: " + event["type"] + "\ndata: " + json.dumps(event) + "\n\n",
                           event["type"] == "response.output_text.delta") for event in events]
            try:
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                for payload, is_delta in frames:
                    frame = payload.encode()
                    for part in [frame[:13], frame[13:]]:
                        self.wfile.write(part)
                        self.wfile.flush()
                    if is_delta and number in gates and number not in paused_requests:
                        paused_requests.add(number)
                        gates[number].wait(30)
            except (BrokenPipeError, ConnectionResetError):
                # The native cancellation scenario intentionally closes an in-flight model request.
                pass

    model_server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), ModelHandler)
    threading.Thread(target=model_server.serve_forever, daemon=True).start()
    config_directory = root / "config" / "opencode-rust-fork"
    config_directory.mkdir(parents=True)
    providers = {}
    for member in ["a", "b"]:
        providers[f"fixture-{member}"] = {
            "package": ("@opencode/ai/providers/openai-compatible/responses" if member == "a"
                        else "@opencode/ai/providers/openai-compatible"),
            "settings": {"provider": f"fixture-{member}", "apiKey": False,
                         "baseURL": f"http://127.0.0.1:{model_server.server_port}/{member}/v1"},
            "models": {f"model-{member.upper()}": {"capabilities": {
                "tools": True, "input": ["text"], "output": ["text"]},
                "limit": {"context": 32000, "output": 2000}}},
        }
    config = {"model": "fixture-a/model-A", "providers": providers}
    config_path = config_directory / "opencode-fork.json"
    config_path.write_text(json.dumps(config))
    (config_directory / "council.json").write_text(json.dumps({
        "version": 1,
        "participants": [{"name": "Architect", "providerID": "fixture-a", "modelID": "model-A"},
                         {"name": "Reviewer", "providerID": "fixture-b", "modelID": "model-B"}],
        "synthesizer": 0, "rounds": 1, "maxTurns": 5,
    }))
    environment = {
        "PATH": f"{root}:/usr/bin:/bin", "HOME": str(root / "home"), "TMPDIR": str(root),
        "XDG_CONFIG_HOME": str(root / "config"), "XDG_DATA_HOME": str(root / "data"),
        "XDG_STATE_HOME": str(root / "state"), "XDG_CACHE_HOME": str(root / "cache"),
        "OPENCODE_TEST_HOME": str(root / "home"), "OPENCODE_FORK_CONFIG_DIR": str(config_directory),
        "OPENCODE_FORK_CONFIG": str(config_path), "OPENCODE_FORK_BUN": str(root / "bun"),
        "OPENCODE_DISABLE_AUTOUPDATE": "1", "OPENCODE_DISABLE_MODELS_FETCH": "1",
        "OPENCODE_CONFIG_PROJECT_DISABLE": "1", "OPENCODE_PASSWORD": "offline-council-password",
        "NO_COLOR": "1", "TERM": "dumb",
    }
    Path(environment["HOME"]).mkdir()
    with socket.socket() as reservation:
        reservation.bind(("127.0.0.1", 0))
        port = reservation.getsockname()[1]
    address = f"http://127.0.0.1:{port}"
    authorization = "Basic " + base64.b64encode(b"opencode:offline-council-password").decode()

    def request(method, route, payload=None, timeout=30):
        data = None if payload is None else json.dumps(payload).encode()
        req = urllib.request.Request(address + route, data=data, method=method,
                                     headers={"Authorization": authorization, "Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=timeout) as response:
                body = response.read()
                return json.loads(body) if body else None
        except urllib.error.HTTPError as error:
            raise RuntimeError(f"{method} {route}: HTTP {error.code}; {error.read(350).decode(errors='replace')}") from None

    log_path = root / "server.log"
    log = log_path.open("w+")
    def start_backend():
        return subprocess.Popen([str(Path(args.checkout) / "script/fork/server"), "--print-logs", "serve",
                                 "--hostname", "127.0.0.1", "--port", str(port)],
                                env=environment, cwd=project, stdout=log, stderr=log, start_new_session=True)

    def stop_backend(process):
        if process.poll() is None:
            os.killpg(process.pid, signal.SIGTERM)
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait()

    def wait_ready(process):
        deadline = time.monotonic() + 40
        while True:
            try:
                request("GET", "/api/info", timeout=1)
                return
            except (urllib.error.URLError, TimeoutError, RuntimeError) as error:
                if isinstance(error, RuntimeError) and "HTTP 503;" not in str(error):
                    raise
                if process.poll() is not None or time.monotonic() > deadline:
                    raise RuntimeError("Offline server failed to become ready")
                time.sleep(0.1)

    def saved_plan(session_id):
        def find(value):
            if isinstance(value, dict):
                return ("COUNCIL_RESPONSE_5" in str(value.get("plan", ""))
                        or any(find(child) for child in value.values()))
            if isinstance(value, list):
                return any(find(child) for child in value)
            return False
        for database in (root / "data").rglob("*.db"):
            try:
                with sqlite3.connect(database.as_uri() + "?mode=ro", uri=True) as connection:
                    values = connection.execute("SELECT value FROM kv WHERE key LIKE ?",
                                                ("%session:" + session_id,)).fetchall()
                    if any(find(json.loads(row[0])) for row in values):
                        return True
            except (sqlite3.Error, ValueError):
                continue
        return False

    def saved_envelope(session_id):
        for database in (root / "data").rglob("*.db"):
            try:
                with sqlite3.connect(database.as_uri() + "?mode=ro", uri=True) as connection:
                    values = connection.execute("SELECT value FROM kv WHERE key LIKE ?",
                                                ("%session:" + session_id,)).fetchall()
                    for row in values:
                        value = json.loads(row[0])
                        if isinstance(value, dict) and isinstance(value.get("state"), dict):
                            return value
            except (sqlite3.Error, ValueError):
                continue
        return {}

    def wait_captures(count, timeout=20):
        deadline = time.monotonic() + timeout
        while len(captures) < count and time.monotonic() < deadline:
            time.sleep(0.05)
        if len(captures) < count:
            raise RuntimeError(f"Expected {count} local fixture requests; got {len(captures)}")

    def wait_paused(number):
        deadline = time.monotonic() + 10
        while number not in paused_requests and time.monotonic() < deadline:
            time.sleep(0.02)
        if number not in paused_requests:
            raise RuntimeError("Local fixture did not reach its delayed SSE delta")

    def settings_restored(info):
        restored = (info.get("agent") == "build" and info.get("model") == {"providerID": "fixture-a", "id": "model-A", "variant": "default"}
                    and info.get("permissions") == [{"action": "*", "resource": "*", "effect": "allow"}])
        if not restored:
            restoration_mismatches.append({key: info.get(key) for key in ["agent", "model", "permissions"]})
        return restored

    def create_session(title):
        return request("POST", "/api/session", {"title": title, "agent": "build",
            "model": {"providerID": "fixture-a", "id": "model-A", "variant": "default"},
            "location": {"directory": str(project)},
            "permissions": [{"action": "*", "resource": "*", "effect": "allow"}]})["data"]

    process = start_backend()
    result = {"network": "isolated namespace: loopback only", "production_home": "hidden by bubblewrap"}
    try:
        wait_ready(process)
        # Existing allow rules must not weaken the council's temporary read-only policy.
        session = create_session("Offline council integration")
        session_id = session["id"]
        event_ready = threading.Event()

        def consume_events():
            try:
                req = urllib.request.Request(address + "/api/event", headers={"Authorization": authorization})
                with urllib.request.urlopen(req, timeout=60) as response:
                    event_ready.set()
                    for line in response:
                        if line.startswith(b"data: "):
                            event = json.loads(line[6:])
                            if event.get("data", {}).get("sessionID") == session_id:
                                live_events.append(event)
            except (OSError, ValueError):
                pass

        threading.Thread(target=consume_events, daemon=True).start()
        if not event_ready.wait(10):
            raise RuntimeError("Event feed did not open")
        route = f"/api/session/{session_id}"
        request("POST", route + "/command", {"name": "council", "text": "help"})
        request("POST", route + "/command", {"name": "council", "text": "status"})
        result["prestart_notices_no_model_calls"] = not captures
        request("POST", route + "/command", {"name": "council", "text": "run " + json.dumps({
            "config": json.loads((config_directory / "council.json").read_text()),
            "task": "Discuss a safe change to fixture.txt. Do not execute it.",
        })})
        wait_captures(1)
        wait_paused(1)
        request("POST", route + "/command", {"name": "council", "text": "status"})
        request("POST", route + "/command", {"name": "council", "text": "help"})
        result["active_notices_no_immediate_model_calls"] = len(captures) == 1
        gates[1].set()
        deadline = time.monotonic() + 60
        transcript = {}
        while time.monotonic() < deadline:
            transcript = request("GET", route + "/message?limit=100")
            if len(captures) >= 5 and "COUNCIL_RESPONSE_5" in json.dumps(transcript):
                request("POST", f"/api/experimental/session/{session_id}/wait", timeout=10)
                break
            time.sleep(0.1)
        else:
            raise RuntimeError("Council did not produce five persisted native replies")
        # A completed discussion must stay idle until an explicit execute command.
        time.sleep(0.4)
        discussion = list(captures)
        result.update({
            "discussion_request_count": len(discussion),
            "model_sequence": [item["body"].get("model") for item in discussion],
            "endpoint_sequence": [item["path"] for item in discussion],
            "history_shared": all(f"COUNCIL_RESPONSE_{number}" in json.dumps(discussion[number]["body"])
                                  for number in range(1, 5)),
            "discussion_has_no_tools": all(not item["body"].get("tools") for item in discussion),
            "fixture_unchanged_before_execute": fixture.read_text() == "COUNCIL_FIXTURE_UNCHANGED\n",
            "native_assistant_replies": sum(item.get("type", item.get("role")) == "assistant"
                                            for item in transcript.get("data", [])),
            "streamed_text_seen": any(event.get("type") == "session.text.delta" for event in live_events),
            "session_saved": bool(list((root / "data").rglob("*.db"))),
        })
        result["plan_saved"] = saved_plan(session_id)
        result["settings_restored_after_discussion"] = settings_restored(request("GET", route)["data"])
        stop_backend(process)
        process = start_backend()
        wait_ready(process)
        restored = request("GET", route)["data"]
        result["same_session_after_restart"] = restored["id"] == session_id
        result["plan_saved_after_restart"] = saved_plan(session_id)
        result["settings_restored_after_restart"] = settings_restored(restored)
        request("POST", route + "/command", {"name": "council", "text": "status"})
        before_execute = len(captures)
        def execute_once():
            try:
                request("POST", route + "/command", {"name": "council", "text": "execute"})
                return "accepted"
            except RuntimeError:
                return "rejected"

        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as executor:
            execute_results = list(executor.map(lambda _: execute_once(), range(2)))
        deadline = time.monotonic() + 30
        while len(captures) == before_execute and time.monotonic() < deadline:
            time.sleep(0.1)
        request("POST", f"/api/experimental/session/{session_id}/wait", timeout=15)
        result["explicit_execute_started"] = len(captures) > before_execute
        result["execute_tools_available"] = any(item["body"].get("tools") for item in captures[before_execute:])
        time.sleep(0.3)
        result["concurrent_execute_exactly_once"] = (execute_results.count("accepted") == 1
            and execute_results.count("rejected") == 1 and len(captures) == before_execute + 1)

        stopped_session = create_session("Offline council stop and resume")
        stopped_id = stopped_session["id"]
        stopped_route = f"/api/session/{stopped_id}"
        before_stop_scenario = len(captures)
        delayed = before_stop_scenario + 2
        gates[delayed] = threading.Event()
        def start_once():
            try:
                request("POST", stopped_route + "/command", {"name": "council", "text": "Discuss a second safe fixture change."})
                return "accepted"
            except RuntimeError:
                return "rejected"

        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as executor:
            start_results = list(executor.map(lambda _: start_once(), range(2)))
        result["concurrent_start_exactly_once"] = (start_results.count("accepted") == 1
                                                   and start_results.count("rejected") == 1)
        wait_captures(delayed)
        wait_paused(delayed)
        request("POST", stopped_route + "/command", {"name": "council", "text": "stop"}, timeout=15)
        gates[delayed].set()
        time.sleep(0.4)
        stopped = saved_envelope(stopped_id)
        result["stop_prevents_later_participants"] = len(captures) == delayed
        result["partial_turn_saved"] = (stopped.get("state", {}).get("status") == "stopped"
            and len(stopped.get("state", {}).get("turns", [])) == 1)
        result["settings_restored_after_stop"] = settings_restored(request("GET", stopped_route)["data"])
        stop_backend(process)
        process = start_backend()
        wait_ready(process)
        result["settings_restored_after_stopped_restart"] = settings_restored(request("GET", stopped_route)["data"])
        request("POST", stopped_route + "/command", {"name": "council", "text": "status"})
        request("POST", stopped_route + "/command", {"name": "council", "text": "help"})
        result["preresume_notices_no_model_calls"] = len(captures) == delayed
        request("POST", stopped_route + "/command", {"name": "council", "text": "resume"})
        deadline = time.monotonic() + 40
        resumed = {}
        while time.monotonic() < deadline:
            resumed = saved_envelope(stopped_id)
            if resumed.get("state", {}).get("status") in ["complete", "failed"] and not resumed.get("locked"):
                break
            time.sleep(0.1)
        result["resumed_partial_without_repeating_first_turn"] = (resumed.get("state", {}).get("status") == "complete"
            and [item["body"].get("model") for item in captures[delayed:]] == ["model-B", "model-A", "model-B", "model-A"]
            and len(resumed.get("state", {}).get("turns", [])) == 5)
        result["settings_restored_after_resume"] = settings_restored(request("GET", stopped_route)["data"])
        result["pass"] = (result["discussion_request_count"] == 5
            and result["model_sequence"] == ["model-A", "model-B", "model-A", "model-B", "model-A"]
            and result["endpoint_sequence"] == ["/a/v1/responses", "/b/v1/chat/completions",
                "/a/v1/responses", "/b/v1/chat/completions", "/a/v1/responses"]
            and all(result[key] for key in ["history_shared", "discussion_has_no_tools",
                "fixture_unchanged_before_execute", "streamed_text_seen", "session_saved",
                "plan_saved", "same_session_after_restart", "plan_saved_after_restart",
                "explicit_execute_started", "execute_tools_available", "prestart_notices_no_model_calls",
                "active_notices_no_immediate_model_calls", "settings_restored_after_discussion",
                "settings_restored_after_restart", "concurrent_execute_exactly_once",
                "concurrent_start_exactly_once",
                "stop_prevents_later_participants", "partial_turn_saved", "settings_restored_after_stop",
                "settings_restored_after_stopped_restart", "preresume_notices_no_model_calls",
                "resumed_partial_without_repeating_first_turn", "settings_restored_after_resume"])
            and result["native_assistant_replies"] >= 5)
    except Exception as error:
        result.update({"pass": False, "error": str(error)[:250]})
    finally:
        for gate in gates.values():
            gate.set()
        stop_backend(process)
        model_server.shutdown()
        log.close()
    if not result.get("pass"):
        result["restoration_mismatches"] = restoration_mismatches
        result["captured_models"] = [item["body"].get("model") for item in captures]
        result["server_error_tail"] = [line for line in log_path.read_text().splitlines()
                                       if "ERROR" in line or "error:" in line][-8:]
        if not result["server_error_tail"]:
            result["server_tail"] = log_path.read_text()[-2500:]
    print(json.dumps(result, indent=2))
    return 0 if result.get("pass") else 1


if __name__ == "__main__":
    sys.exit(main())
