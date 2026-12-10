#!/usr/bin/env python3
"""Offline installed-OpenCode baseline. Requires Linux bubblewrap, never real credentials."""
import argparse
import http.server
import json
import os
from pathlib import Path
import signal
import shutil
import subprocess
import sys
import tempfile
import threading


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", help="Installed or built binary; defaults to installed OpenCode")
    parser.add_argument("--checkout", help="Fork checkout: mount source/dependencies read-only and use fork config")
    parser.add_argument("--vertical", action="store_true", help="Fork: edit fixture, restart, resume persisted session")
    parser.add_argument("--inside", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--workspace", help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.vertical and not args.checkout:
        parser.error("--vertical requires --checkout")
    if not args.inside:
        # A separate network namespace has only loopback; production home is hidden.
        with tempfile.TemporaryDirectory(prefix="opencode-offline-") as temp:
            binary_target = str(Path(temp) / "offline-opencode")
            script_target = str(Path(temp) / "offline-harness.py")
            Path(binary_target).touch()
            Path(script_target).touch()
            command = ["bwrap", "--unshare-net", "--die-with-parent", "--ro-bind", "/", "/",
                       "--tmpfs", "/home", "--tmpfs", "/etc", "--proc", "/proc", "--dev", "/dev",
                       "--bind", temp, temp]
            inside_args = []
            if args.vertical:
                inside_args.append("--vertical")
            if args.checkout:
                checkout_target = str(Path(temp) / "checkout")
                Path(checkout_target).mkdir()
                bun_target = str(Path(temp) / "bun")
                Path(bun_target).touch()
                bun = shutil.which("bun")
                if not bun:
                    parser.error("--checkout requires bun on PATH")
                command += ["--ro-bind", str(Path(args.checkout).resolve()), checkout_target,
                            "--ro-bind", str(Path(bun).resolve()), bun_target]
                inside_args += ["--checkout", checkout_target]
            if args.binary or not args.checkout:
                binary = args.binary or str(Path.home() / ".opencode" / "bin" / "opencode")
                command += ["--ro-bind", str(Path(binary).resolve()), binary_target]
            else:
                binary_target = checkout_target + "/script/fork/server"
            command += ["--ro-bind", str(Path(__file__).resolve()), script_target,
                        "--chdir", temp, "/usr/bin/python3", script_target, "--inside",
                        "--workspace", temp, "--binary", binary_target, *inside_args]
            return subprocess.call(command)

    root = Path(args.workspace)
    project = root / "project"
    project.mkdir()
    fixture = project / "fixture.txt"
    fixture.write_text("OFFLINE_FIXTURE_CONTENT\n")
    captures = []
    resumed = False

    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_GET(self):
            self.send_response(404)
            self.end_headers()

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))))
            captures.append({"path": self.path, "headers": dict(self.headers), "body": body})
            number = len(captures)
            events = [{"type": "response.created", "response": {"id": f"resp_{number}"}}]
            text = "OFFLINE_RESUMED" if resumed else ("Reading fixture." if number == 1 else "OFFLINE_COMPLETE")
            item = {"type": "message", "id": f"msg_{number}", "role": "assistant",
                    "content": [{"type": "output_text", "text": text}]}
            events += [{"type": "response.output_item.added", "output_index": 0,
                        "item": {**item, "content": []}},
                       {"type": "response.output_text.delta", "item_id": item["id"],
                        "content_index": 0, "delta": text},
                       {"type": "response.output_item.done", "output_index": 0, "item": item}]
            output = [item]
            if number == 1:
                available = {t.get("name"): t for t in body.get("tools", [])}
                name = "read" if "read" in available and not args.vertical else "execute"
                code = "return await tools.read(" + json.dumps({"path": str(fixture)}) + ")"
                if args.vertical:
                    patch = ("*** Begin Patch\n*** Update File: " + str(fixture)
                             + "\n@@\n-OFFLINE_FIXTURE_CONTENT\n+OFFLINE_EDITED_CONTENT\n*** End Patch")
                    code = ("const before = await tools.read(" + json.dumps({"path": str(fixture)}) + "); "
                            "const editResult = await tools.patch(" + json.dumps({"patchText": patch})
                            + "); return {before, editResult};")
                custom = available.get(name, {}).get("type") == "custom"
                argument = code if custom else json.dumps({"path": str(fixture)} if name == "read" else {"code": code})
                argument_key = "input" if custom else "arguments"
                tool = {"type": "function_call", "id": "fc_fixture", "call_id": "call_fixture",
                        "name": name, argument_key: argument}
                if custom:
                    tool["type"] = "custom_tool_call"
                events += [{"type": "response.output_item.added", "output_index": 1,
                            "item": {**tool, argument_key: ""}},
                           {"type": "response.custom_tool_call_input.delta" if custom else "response.function_call_arguments.delta",
                            "item_id": tool["id"], "output_index": 1, "delta": argument},
                           {"type": "response.output_item.done", "output_index": 1, "item": tool}]
                output.append(tool)
            events.append({"type": "response.completed", "response": {"id": f"resp_{number}",
                           "status": "completed", "output": output,
                           "usage": {"input_tokens": 12, "output_tokens": 6, "total_tokens": 18}}})
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            for event in events:
                payload = ("event: " + event["type"] + "\ndata: " + json.dumps(event) + "\n\n").encode()
                # Deliberately split SSE frames across writes.
                self.wfile.write(payload[:17])
                self.wfile.flush()
                self.wfile.write(payload[17:])
                self.wfile.flush()

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    address = f"http://127.0.0.1:{server.server_port}/v1"
    config_dir = root / "config" / "opencode"
    config_dir.mkdir(parents=True)
    config = {"model": "xingchi/gpt-6.1-sol", "small_model": "xingchi/gpt-6.1-sol",
              "provider": {"xingchi": {"npm": "@ai-sdk/openai", "name": "Offline Xingchi fixture",
              "options": {"baseURL": address, "apiKey": "offline-fake-key",
                          "headers": {"x-openai-actor-authorization": "offline-fake-actor"}},
              "models": {"gpt-6.1-sol": {"name": "Offline fixture"}}}}}
    config_path = config_dir / ("opencode-fork.json" if args.checkout else "opencode.json")
    config_path.write_text(json.dumps(config))
    env = {"PATH": str(root) + ":/usr/bin:/bin", "HOME": str(root / "home"), "TMPDIR": str(root),
           "XDG_CONFIG_HOME": str(root / "config"), "XDG_DATA_HOME": str(root / "data"),
           "XDG_STATE_HOME": str(root / "state"), "XDG_CACHE_HOME": str(root / "cache"),
           "OPENCODE_TEST_HOME": str(root / "home"), "OPENCODE_CONFIG_DIR": str(config_dir),
           "OPENCODE_CONFIG": str(config_dir / "opencode.json"),
           "OPENCODE_DISABLE_AUTOUPDATE": "1", "OPENCODE_DISABLE_MODELS_FETCH": "1",
           "OPENCODE_CONFIG_PROJECT_DISABLE": "1", "NO_COLOR": "1", "TERM": "dumb"}
    env["OPENCODE_PRINT_LOGS"] = "1"
    if args.checkout:
        env.update({"OPENCODE_FORK_CONFIG_DIR": str(config_dir),
                    "OPENCODE_FORK_CONFIG": str(config_path),
                    "OPENCODE_FORK_TS_BIN": args.checkout + "/script/fork/server"})
    Path(env["HOME"]).mkdir()
    version = subprocess.run([args.binary, "--version"], env=env, cwd=project,
                             capture_output=True, text=True, timeout=15).stdout.strip()
    command = [args.binary, "run", "--standalone", "--auto", "--format", "json",
               "--model", "xingchi/gpt-6.1-sol", "Read fixture.txt using read, then finish."]
    def invoke(arguments):
        process = subprocess.Popen(arguments, env=env, cwd=project, stdout=subprocess.PIPE,
                                   stderr=subprocess.PIPE, text=True, start_new_session=True)
        timed_out = False
        try:
            stdout, stderr = process.communicate(timeout=45)
        except subprocess.TimeoutExpired:
            timed_out = True
            os.killpg(process.pid, signal.SIGTERM)
            try:
                stdout, stderr = process.communicate(timeout=5)
            except subprocess.TimeoutExpired:
                os.killpg(process.pid, signal.SIGKILL)
                stdout, stderr = process.communicate()
        return process.returncode, stdout, stderr, timed_out

    exit_code, stdout, stderr, timed_out = invoke(command)
    vertical = None
    if args.vertical:
        session_ids = [json.loads(line).get("sessionID") for line in stdout.splitlines()
                       if line.startswith("{") and json.loads(line).get("sessionID")]
        session_id = session_ids[0] if session_ids else None
        fixture_modified = fixture.read_text() == "OFFLINE_EDITED_CONTENT\n"
        database_saved = bool(list((root / "data").rglob("*.db")))
        if session_id and fixture_modified and not timed_out and exit_code == 0:
            resumed = True
            previous_requests = len(captures)
            resume_command = command[:-1] + ["--session", session_id, "Continue the saved session."]
            code, resume_stdout, resume_stderr, timeout = invoke(resume_command)
            vertical = {"fixture_modified": fixture_modified, "database_saved": database_saved,
                        "resumed_exit_code": code, "resumed_timed_out": timeout,
                        "resumed_text": "OFFLINE_RESUMED" in resume_stdout,
                        "same_session": any(json.loads(line).get("sessionID") == session_id
                                            for line in resume_stdout.splitlines() if line.startswith("{")),
                        "history_restored": any("OFFLINE_COMPLETE" in json.dumps(x["body"].get("input"))
                                                for x in captures[previous_requests:])}
            stdout += resume_stdout
            stderr += resume_stderr
            timed_out = timed_out or timeout
            exit_code = exit_code or code
        else:
            vertical = {"fixture_modified": fixture_modified, "database_saved": database_saved,
                        "resume_skipped": True}
    server.shutdown()
    result = {"version": version, "network": "isolated namespace: loopback only",
              "production_home": "hidden by bubblewrap", "timed_out": timed_out,
              "exit_code": exit_code, "request_count": len(captures),
              "requests": [{"path": x["path"], "body_keys": sorted(x["body"]),
                            "model": x["body"].get("model"), "stream": x["body"].get("stream"),
                            "store": x["body"].get("store"),
                            "tool_count": len(x["body"].get("tools", [])),
                            "tool_names": [t.get("name", t.get("type")) for t in x["body"].get("tools", [])],
                            "input_types": [i.get("type", "message") for i in x["body"].get("input", [])
                                            if isinstance(i, dict)],
                            "authorization": x["headers"].get("Authorization"),
                            "actor_header": x["headers"].get("x-openai-actor-authorization"),
                            "input": x["body"].get("input")} for x in captures],
              "text_seen": "OFFLINE_COMPLETE" in stdout,
              "tool_output_returned": any("OFFLINE_FIXTURE_CONTENT" in json.dumps(x["body"]) for x in captures[1:]),
              "tool_events": [json.loads(line).get("part", {}).get("state", {}).get("status")
                              for line in stdout.splitlines()
                              if line.startswith('{"type":"tool_use"')],
              "stderr_errors": [line for line in stderr.splitlines()
                                if "level=ERROR" in line or line.startswith("error:")][-5:]}
    if vertical is not None:
        result["vertical"] = vertical
    if exit_code or timed_out:
        result["stderr_tail"] = stderr[-2500:]
    if not result["tool_output_returned"] or (args.vertical and not vertical.get("fixture_modified")):
        result["stdout_tail"] = stdout[-3000:]
    # Fixtures contain no production data, but system prompts are unnecessary output.
    for request in result["requests"]:
        request.pop("input", None)
    print(json.dumps(result, indent=2))
    requests_valid = all(x["path"] == "/v1/responses"
                         and x["authorization"] == "Bearer offline-fake-key"
                         and x["actor_header"] == "offline-fake-actor"
                         and x["model"] == "gpt-6.1-sol" and x["stream"] is True
                         for x in result["requests"])
    vertical_valid = not args.vertical
    # Exit-code and timeout are expected falsy; check successful vertical flags explicitly.
    if args.vertical:
        vertical_valid = (vertical.get("resumed_exit_code") == 0 and not vertical.get("resumed_timed_out")
                          and all(vertical.get(k) is True for k in ["fixture_modified", "database_saved",
                                  "resumed_text", "same_session", "history_restored"]))
    return 0 if (not timed_out and exit_code == 0 and result["text_seen"]
                 and result["tool_output_returned"] and len(captures) >= 2
                 and requests_valid and "completed" in result["tool_events"] and vertical_valid) else 1


if __name__ == "__main__":
    sys.exit(main())
