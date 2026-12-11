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
    gates = {1: threading.Event(), 2: threading.Event()}
    finished_requests = set()
    model_gates = {}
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
                    gate = gates.get(number) or model_gates.get(body.get("model"))
                    if is_delta and gate is not None and number not in paused_requests:
                        paused_requests.add(number)
                        gate.wait(30)
                finished_requests.add(number)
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
        # Neither response may finish before both models have started.
        wait_captures(2)
        wait_paused(1)
        wait_paused(2)
        result["proposals_started_concurrently"] = len(captures) == 2 and not finished_requests
        deadline = time.monotonic() + 10
        open_replies = []
        while time.monotonic() < deadline:
            open_replies = [item for item in request("GET", route + "/message?limit=100").get("data", [])
                            if item.get("type", item.get("role")) == "assistant"]
            if len(open_replies) == 2:
                break
            time.sleep(0.02)
        result["parallel_native_replies_remain_open"] = len(open_replies) == 2 and all(
            item.get("time", {}).get("completed") is None for item in open_replies)
        request("POST", route + "/command", {"name": "council", "text": "status"})
        request("POST", route + "/command", {"name": "council", "text": "help"})
        result["active_notices_no_immediate_model_calls"] = len(captures) == 2
        # Complete the second arriving member first: checkpointing must not require a prefix.
        gates[2].set()
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            partial = saved_envelope(session_id).get("state", {}).get("turns", [])
            if len(partial) == 1:
                break
            time.sleep(0.02)
        else:
            raise RuntimeError("The completed parallel member was not checkpointed")
        request("POST", route + "/command", {"name": "council", "text": "status"})
        result["critique_waits_for_entire_proposal_round"] = len(captures) == 2 and 1 not in finished_requests
        gates[1].set()
        deadline = time.monotonic() + 60
        transcript = {}
        while time.monotonic() < deadline:
            transcript = request("GET", route + "/message?limit=100")
            checkpoint = saved_envelope(session_id)
            if (len(captures) >= 5 and "COUNCIL_RESPONSE_5" in json.dumps(transcript)
                and checkpoint.get("state", {}).get("status") == "complete" and not checkpoint.get("locked")):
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
            "proposal_inputs_independent": all(
                all(f"COUNCIL_RESPONSE_{number}" not in json.dumps(item["body"]) for number in [1, 2])
                for item in discussion[:2]),
            "critique_inputs_share_prior_round_only": all(
                all(f"COUNCIL_RESPONSE_{number}" in json.dumps(item["body"]) for number in [1, 2])
                and all(f"COUNCIL_RESPONSE_{number}" not in json.dumps(item["body"]) for number in [3, 4])
                for item in discussion[2:4]),
            "synthesis_sees_completed_rounds": all(
                f"COUNCIL_RESPONSE_{number}" in json.dumps(discussion[4]["body"]) for number in [1, 2, 3, 4]),
            "no_maximum_steps_injection": all("MAXIMUM STEPS REACHED" not in json.dumps(item["body"])
                                               for item in discussion),
            "one_native_usage_record_per_request": sum(
                event.get("type") == "session.step.ended" for event in live_events) == len(discussion)
                and not any(event.get("type") == "session.usage.recorded" for event in live_events),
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
        expected_stop_requests = before_stop_scenario + 2
        stop_gate = threading.Event()
        model_gates["model-A"] = stop_gate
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
        wait_captures(expected_stop_requests)
        delayed = next(index + 1 for index, item in enumerate(captures)
                       if index >= before_stop_scenario and item["body"].get("model") == "model-A")
        wait_paused(delayed)
        completed_member = "model-B"
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            if len(saved_envelope(stopped_id).get("state", {}).get("turns", [])) == 1:
                break
            time.sleep(0.02)
        else:
            raise RuntimeError("A parallel proposal did not complete before cancellation")
        request("POST", stopped_route + "/command", {"name": "council", "text": "stop"}, timeout=15)
        stop_gate.set()
        model_gates.pop("model-A", None)
        time.sleep(0.4)
        stopped = saved_envelope(stopped_id)
        result["stop_prevents_later_participants"] = len(captures) == expected_stop_requests
        result["partial_turn_saved"] = (stopped.get("state", {}).get("status") == "stopped"
            and len(stopped.get("state", {}).get("turns", [])) == 1
            and stopped["state"]["turns"][0]["participant"]["modelID"] == completed_member)
        result["settings_restored_after_stop"] = settings_restored(request("GET", stopped_route)["data"])
        stop_backend(process)
        process = start_backend()
        wait_ready(process)
        result["settings_restored_after_stopped_restart"] = settings_restored(request("GET", stopped_route)["data"])
        request("POST", stopped_route + "/command", {"name": "council", "text": "status"})
        request("POST", stopped_route + "/command", {"name": "council", "text": "help"})
        result["preresume_notices_no_model_calls"] = len(captures) == expected_stop_requests
        request("POST", stopped_route + "/command", {"name": "council", "text": "resume"})
        deadline = time.monotonic() + 40
        resumed = {}
        while time.monotonic() < deadline:
            resumed = saved_envelope(stopped_id)
            if resumed.get("state", {}).get("status") in ["complete", "failed"] and not resumed.get("locked"):
                break
            time.sleep(0.1)
        continuation = [item["body"].get("model") for item in captures[expected_stop_requests:]]
        missing_member = "model-B" if completed_member == "model-A" else "model-A"
        result["resumed_partial_without_repeating_first_turn"] = (resumed.get("state", {}).get("status") == "complete"
            and len(continuation) == 4 and continuation[0] == missing_member
            and sorted(continuation[1:3]) == ["model-A", "model-B"] and continuation[3] == "model-A"
            and len(resumed.get("state", {}).get("turns", [])) == 5)
        result["settings_restored_after_resume"] = settings_restored(request("GET", stopped_route)["data"])

        # Esc uses the native interrupt endpoint, not the Council command handler.
        interrupted_session = create_session("Offline council native interrupt")
        interrupted_id = interrupted_session["id"]
        interrupted_route = f"/api/session/{interrupted_id}"
        before_interrupt = len(captures)
        interrupt_numbers = [before_interrupt + 1, before_interrupt + 2]
        for number in interrupt_numbers:
            gates[number] = threading.Event()
        request("POST", interrupted_route + "/command", {
            "name": "council", "text": "Discuss safely; native interruption must stop both streams."})
        wait_captures(before_interrupt + 2)
        for number in interrupt_numbers:
            wait_paused(number)
        interrupted_response = request("POST", interrupted_route + "/interrupt?resume=false", timeout=15)
        result["native_interrupt_accepted"] = interrupted_response.get("interrupted") is True
        # Native interrupt acknowledges acceptance; its contract lets finalizers finish asynchronously.
        deadline = time.monotonic() + 10
        interrupted_saved = {}
        interrupted_replies = []
        while time.monotonic() < deadline:
            interrupted_saved = saved_envelope(interrupted_id)
            interrupted_replies = [item for item in request("GET", interrupted_route + "/message?limit=100").get("data", [])
                                   if item.get("type", item.get("role")) == "assistant"]
            if (interrupted_saved.get("state", {}).get("status") == "stopped" and not interrupted_saved.get("locked")
                and len(interrupted_replies) == 2
                and all(item.get("time", {}).get("completed") is not None for item in interrupted_replies)):
                break
            time.sleep(0.02)
        interrupted_info = request("GET", interrupted_route)["data"]
        result["native_interrupt_restores_after_cancellation"] = (
            interrupted_saved.get("state", {}).get("status") == "stopped"
            and not interrupted_saved.get("locked") and settings_restored(interrupted_info))
        result["native_interrupt_finishes_all_streams"] = len(interrupted_replies) == 2 and all(
            item.get("time", {}).get("completed") is not None for item in interrupted_replies)
        result["native_interrupt_no_queued_work"] = not request("GET", interrupted_route + "/inbox").get("data")
        for number in interrupt_numbers:
            gates[number].set()
        # Drain fixture disconnects and confirm cancelled completions cannot launch critique.
        time.sleep(0.2)
        result["native_interrupt_prevents_later_rounds"] = len(captures) == before_interrupt + 2

        # A fresh discussion in the same chat inherits completed earlier councils,
        # while simultaneous proposals still cannot observe their current siblings.
        followup_session = create_session("Offline council completed-history follow-up")
        followup_id = followup_session["id"]
        followup_route = f"/api/session/{followup_id}"
        before_followup = len(captures)
        for discussion_index in range(2):
            request("POST", followup_route + "/command", {
                "name": "council", "text": f"Discuss safe fixture options, discussion {discussion_index + 1}."})
            expected_calls = before_followup + (discussion_index + 1) * 5
            deadline = time.monotonic() + 30
            while time.monotonic() < deadline:
                followup_saved = saved_envelope(followup_id)
                if (len(captures) >= expected_calls
                    and followup_saved.get("state", {}).get("status") == "complete"
                    and not followup_saved.get("locked")):
                    break
                time.sleep(0.02)
            else:
                raise RuntimeError("The same-chat council follow-up did not finish")
        prior_plan_token = f"COUNCIL_RESPONSE_{before_followup + 5}"
        followup_proposals = captures[before_followup + 5:before_followup + 7]
        current_proposal_tokens = [f"COUNCIL_RESPONSE_{number}" for number in [before_followup + 6, before_followup + 7]]
        result["same_chat_followup_inherits_completed_plan"] = len(followup_proposals) == 2 and all(
            prior_plan_token in json.dumps(item["body"]) for item in followup_proposals)
        result["same_chat_followup_proposals_still_independent"] = all(
            all(token not in json.dumps(item["body"]) for token in current_proposal_tokens)
            for item in followup_proposals)
        result["same_chat_two_councils_exactly_ten_calls"] = len(captures) == before_followup + 10
        result["pass"] = (result["discussion_request_count"] == 5
            and sorted(result["model_sequence"][:2]) == ["model-A", "model-B"]
            and sorted(result["model_sequence"][2:4]) == ["model-A", "model-B"]
            and result["model_sequence"][4] == "model-A"
            and sorted(result["endpoint_sequence"][:2]) == ["/a/v1/responses", "/b/v1/chat/completions"]
            and sorted(result["endpoint_sequence"][2:4]) == ["/a/v1/responses", "/b/v1/chat/completions"]
            and result["endpoint_sequence"][4] == "/a/v1/responses"
            and all(result[key] for key in ["proposals_started_concurrently", "parallel_native_replies_remain_open",
                "critique_waits_for_entire_proposal_round",
                "proposal_inputs_independent", "critique_inputs_share_prior_round_only", "synthesis_sees_completed_rounds",
                "no_maximum_steps_injection", "one_native_usage_record_per_request", "discussion_has_no_tools",
                "fixture_unchanged_before_execute", "streamed_text_seen", "session_saved",
                "plan_saved", "same_session_after_restart", "plan_saved_after_restart",
                "explicit_execute_started", "execute_tools_available", "prestart_notices_no_model_calls",
                "active_notices_no_immediate_model_calls", "settings_restored_after_discussion",
                "settings_restored_after_restart", "concurrent_execute_exactly_once",
                "concurrent_start_exactly_once",
                "stop_prevents_later_participants", "partial_turn_saved", "settings_restored_after_stop",
                "settings_restored_after_stopped_restart", "preresume_notices_no_model_calls",
                "resumed_partial_without_repeating_first_turn", "settings_restored_after_resume",
                "native_interrupt_accepted", "native_interrupt_restores_after_cancellation", "native_interrupt_finishes_all_streams",
                "native_interrupt_no_queued_work", "native_interrupt_prevents_later_rounds",
                "same_chat_followup_inherits_completed_plan", "same_chat_followup_proposals_still_independent",
                "same_chat_two_councils_exactly_ten_calls"])
            and result["native_assistant_replies"] >= 5)
    except Exception as error:
        result.update({"pass": False, "error": str(error)[:250]})
    finally:
        for gate in [*gates.values(), *model_gates.values()]:
            gate.set()
        stop_backend(process)
        model_server.shutdown()
        log.close()
    if not result.get("pass"):
        result["restoration_mismatches"] = restoration_mismatches
        result["captured_models"] = [item["body"].get("model") for item in captures]
        result["server_error_tail"] = [line for line in log_path.read_text().splitlines()
                                       if "ERROR" in line or "WARN" in line or "error:" in line or "Error" in line][-12:]
        if not result["server_error_tail"]:
            result["server_tail"] = log_path.read_text()[-2500:]
    print(json.dumps(result, indent=2))
    return 0 if result.get("pass") else 1


if __name__ == "__main__":
    sys.exit(main())
