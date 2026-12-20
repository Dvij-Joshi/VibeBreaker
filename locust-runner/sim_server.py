import csv
import json
import os
import re
import shutil
import signal
import subprocess
import tempfile
import threading
import time
import urllib.parse
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = int(os.environ.get("PORT", "4181"))
JOBS = {}
JOBS_LOCK = threading.Lock()


def translate_docker_loopback(raw_url: str) -> str:
    parsed = urllib.parse.urlparse(raw_url)
    host = (parsed.hostname or "").lower()
    if host in ("localhost", "127.0.0.1", "::1", "[::1]"):
        netloc = "host.docker.internal"
        if parsed.port:
            netloc = f"{netloc}:{parsed.port}"
        return urllib.parse.urlunparse(parsed._replace(netloc=netloc))
    return raw_url


def safe_float(val, default=0.0):
    try:
        if val is None or val == "" or str(val).lower() == "n/a":
            return default
        return float(val)
    except Exception:
        return default


def safe_int(val, default=0):
    try:
        if val is None or val == "" or str(val).lower() == "n/a":
            return default
        return int(float(val))
    except Exception:
        return default


def build_locustfile_source(payload: dict) -> str:
    raw_target = str(payload.get("targetUrl") or "").strip()
    parsed_target = urllib.parse.urlparse(raw_target)
    direct_host = translate_docker_loopback(raw_target).rstrip("/")
    orig_host_header = parsed_target.netloc
    use_proxy = parsed_target.scheme.lower() == "http" and isinstance(payload.get("proxyHosts"), dict)
    proxy_hosts = payload.get("proxyHosts") or {}
    personas = payload.get("personas") or []
    raw_auth = payload.get("authHeaders") or {}
    auth_headers = (
        {str(k): str(v) for k, v in raw_auth.items() if str(k).strip() and str(v).strip()}
        if isinstance(raw_auth, dict)
        else {}
    )

    lines = [
        "import json",
        "from locust import HttpUser, task, between",
        "",
    ]

    for idx, p in enumerate(personas):
        pid = re.sub(r"[^a-zA-Z0-9_]", "_", str(p.get("id") or f"p_{idx}"))
        pname = str(p.get("name") or f"Persona {idx + 1}").replace("]", ")")
        weight = max(1, int(p.get("weightPct") or 25))
        net_profile = str(p.get("networkProfile") or "fiber_wifi")
        min_sec = max(0.05, float(p.get("thinkTimeMinMs") or 200) / 1000.0)
        max_sec = max(min_sec, float(p.get("thinkTimeMaxMs") or 800) / 1000.0)

        proxy_url = str(proxy_hosts.get(net_profile) or "").rstrip("/") if use_proxy else ""
        persona_host = proxy_url or direct_host
        pass_host_header = bool(proxy_url and orig_host_header)

        steps = p.get("steps") or [{"method": "GET", "path": "/"}]
        safe_steps = []
        for s in steps[:8]:
            method = str(s.get("method") or "GET").upper()
            if method not in ("GET", "POST"):
                method = "GET"
            path = str(s.get("path") or "/")
            if not path.startswith("/"):
                path = "/" + path
            body = s.get("body")
            safe_steps.append({"method": method, "path": path, "body": body if isinstance(body, dict) else None})

        lines.append(f"class SimPersona_{idx}_{pid}(HttpUser):")
        lines.append(f"    weight = {weight}")
        lines.append(f"    host = {json.dumps(persona_host)}")
        lines.append(f"    wait_time = between({min_sec:.2f}, {max_sec:.2f})")
        lines.append(f"    network_timeout = 12.0")
        lines.append(f"    connection_timeout = 8.0")
        lines.append("")
        lines.append("    @task")
        lines.append("    def run_journey(self):")
        base_hdrs = dict(auth_headers)
        if pass_host_header:
            base_hdrs["Host"] = orig_host_header
        hdr_expr = json.dumps(base_hdrs)
        for step in safe_steps:
            label = f"[{pname}] {step['method']} {step['path']}"
            path_lit = json.dumps(step["path"])
            label_lit = json.dumps(label)
            if step["method"] == "POST":
                body_lit = json.dumps(step["body"] or {})
                lines.append(
                    f"        hdrs = dict({hdr_expr}); hdrs['Content-Type'] = 'application/json'"
                )
                lines.append(
                    f"        with self.client.post({path_lit}, data=json.dumps({body_lit}), headers=hdrs, name={label_lit}, catch_response=True) as resp:"
                )
                lines.append(
                    "            if resp.status_code >= 500 or resp.status_code in (401, 403, 404, 405):"
                )
                lines.append(
                    "                resp.failure(f'HTTP {resp.status_code}')"
                )
                lines.append(
                    "            elif resp.status_code in (400, 409, 422, 429):"
                )
                lines.append(
                    "                resp.success()"
                )
            else:
                lines.append(
                    f"        with self.client.get({path_lit}, headers={hdr_expr}, name={label_lit}, catch_response=True) as resp:"
                )
                lines.append(
                    "            if resp.status_code == 429:"
                )
                lines.append(
                    "                resp.success()"
                )
                lines.append(
                    "            elif resp.status_code >= 400:"
                )
                lines.append(
                    "                resp.failure(f'HTTP {resp.status_code}')"
                )
        lines.append("")

    return "\n".join(lines)


def parse_history_csv(history_path: str, start_ts: float):
    if not os.path.exists(history_path):
        return []
    timeline = []
    first_row_ts = None
    try:
        with open(history_path, "r", encoding="utf-8", errors="replace") as f:
            reader = csv.DictReader(f)
            for row in reader:
                name = (row.get("Name") or "").strip()
                if name not in ("Aggregated", "Total"):
                    continue
                ts = safe_float(row.get("Timestamp"), start_ts)
                if first_row_ts is None:
                    first_row_ts = ts
                elapsed = max(0, round(ts - first_row_ts))
                users = safe_int(row.get("User Count"))
                rps = round(safe_float(row.get("Requests/s")), 1)
                fail_ps = safe_float(row.get("Failures/s"))
                fail_pct = round(min(100.0, (fail_ps / rps * 100.0) if rps > 0 else 0.0), 1)
                p50 = round(safe_float(row.get("50%")), 1)
                p95 = round(safe_float(row.get("95%")), 1)
                timeline.append({
                    "elapsedSec": elapsed,
                    "users": users,
                    "rps": rps,
                    "failRatioPct": fail_pct,
                    "p50Ms": p50,
                    "p95Ms": p95,
                })
    except Exception:
        pass
    return timeline[-120:]


def parse_summary_csv(stats_path: str, personas: list):
    if not os.path.exists(stats_path):
        return None
    agg = None
    by_persona = {}
    for p in personas:
        pname = str(p.get("name") or "").replace("]", ")")
        by_persona[pname] = {
            "personaId": str(p.get("id") or pname),
            "personaName": str(p.get("name") or pname),
            "networkProfile": str(p.get("networkProfile") or "fiber_wifi"),
            "requests": 0,
            "failures": 0,
            "failRatePct": 0.0,
            "p50Ms": 0.0,
            "p95Ms": 0.0,
            "avgMs": 0.0,
            "_weighted_p50": 0.0,
            "_weighted_p95": 0.0,
            "_weighted_avg": 0.0,
        }

    try:
        with open(stats_path, "r", encoding="utf-8", errors="replace") as f:
            reader = csv.DictReader(f)
            for row in reader:
                name = (row.get("Name") or "").strip()
                reqs = safe_int(row.get("Request Count"))
                fails = safe_int(row.get("Failure Count"))
                avg = safe_float(row.get("Average Response Time"))
                p50 = safe_float(row.get("Median Response Time") or row.get("50%"))
                p95 = safe_float(row.get("95%"))
                p99 = safe_float(row.get("99%"))
                rps = safe_float(row.get("Requests/s"))

                if name in ("Aggregated", "Total"):
                    agg = {
                        "totalRequests": reqs,
                        "totalFailures": fails,
                        "avgRps": round(rps, 1),
                        "p50Ms": round(p50, 1),
                        "p95Ms": round(p95, 1),
                        "p99Ms": round(p99, 1),
                    }
                    continue

                m = re.match(r"^\[([^\]]+)\]\s+", name)
                if m:
                    pname = m.group(1)
                    if pname in by_persona:
                        entry = by_persona[pname]
                        entry["requests"] += reqs
                        entry["failures"] += fails
                        entry["_weighted_p50"] += p50 * reqs
                        entry["_weighted_p95"] += p95 * reqs
                        entry["_weighted_avg"] += avg * reqs
    except Exception:
        return None

    persona_rows = []
    for entry in by_persona.values():
        total_r = max(1, entry["requests"])
        persona_rows.append({
            "personaId": entry["personaId"],
            "personaName": entry["personaName"],
            "networkProfile": entry["networkProfile"],
            "requests": entry["requests"],
            "failures": entry["failures"],
            "failRatePct": round((entry["failures"] / entry["requests"] * 100.0) if entry["requests"] > 0 else 0.0, 1),
            "p50Ms": round(entry["_weighted_p50"] / total_r, 1) if entry["requests"] > 0 else 0.0,
            "p95Ms": round(entry["_weighted_p95"] / total_r, 1) if entry["requests"] > 0 else 0.0,
            "avgMs": round(entry["_weighted_avg"] / total_r, 1) if entry["requests"] > 0 else 0.0,
        })

    return {"agg": agg, "personas": persona_rows}


def run_job(job_id: str, payload: dict):
    with JOBS_LOCK:
        job = JOBS.get(job_id)
    if not job:
        return

    work_dir = tempfile.mkdtemp(prefix=f"vb-sim-{job_id[:8]}-")
    start_ts = time.time()
    proc = None
    try:
        users = max(1, min(1000, int(payload.get("users") or 50)))
        spawn_rate = max(1, min(200, int(payload.get("spawnRate") or 10)))
        duration_sec = max(3, min(120, int(payload.get("durationSec") or 15)))
        personas = payload.get("personas") or []
        locustfile_src = build_locustfile_source(payload)
        locustfile_path = os.path.join(work_dir, "locustfile.py")
        with open(locustfile_path, "w", encoding="utf-8") as f:
            f.write(locustfile_src)

        csv_prefix = os.path.join(work_dir, "stats")
        stats_csv = f"{csv_prefix}_stats.csv"
        history_csv = f"{csv_prefix}_stats_history.csv"

        with JOBS_LOCK:
            job["locustScript"] = locustfile_src
            job["step"] = f"Spawning {users} virtual users ({spawn_rate}/s) across {len(personas)} personas"

        cmd = [
            "locust",
            "-f",
            locustfile_path,
            "--headless",
            "--only-summary",
            f"--csv={csv_prefix}",
            "--csv-full-history",
            "--users",
            str(users),
            "--spawn-rate",
            str(spawn_rate),
            "--run-time",
            f"{duration_sec}s",
            "--stop-timeout",
            "5",
            "--exit-code-on-error",
            "0",
        ]

        proc = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            cwd=work_dir,
        )
        with JOBS_LOCK:
            job["proc"] = proc

        while proc.poll() is None:
            with JOBS_LOCK:
                if job.get("aborted"):
                    break
            tl = parse_history_csv(history_csv, start_ts)
            if tl:
                latest = tl[-1]
                with JOBS_LOCK:
                    job["timeline"] = tl
                    job["step"] = (
                        f"Simulating {latest['users']}/{users} VUs · "
                        f"{latest['rps']} req/s · fail {latest['failRatioPct']}% · p95 {latest['p95Ms']}ms"
                    )
            time.sleep(0.9)

        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                proc.kill()

        stdout, stderr = proc.communicate(timeout=2)
        with JOBS_LOCK:
            aborted = bool(job.get("aborted"))
        if aborted:
            return

        timeline = parse_history_csv(history_csv, start_ts)
        summary = parse_summary_csv(stats_csv, personas)

        if proc.returncode not in (0, 1) and not summary:
            err_msg = (stderr or stdout or f"Locust exited with status {proc.returncode}")[-600:]
            with JOBS_LOCK:
                job["phase"] = "failed"
                job["error"] = err_msg
                job["step"] = "Locust simulation failed"
            return

        agg = (summary or {}).get("agg") or {
            "totalRequests": 0,
            "totalFailures": 0,
            "avgRps": 0.0,
            "p50Ms": 0.0,
            "p95Ms": 0.0,
            "p99Ms": 0.0,
        }
        raw_stats = ""
        if os.path.exists(stats_csv):
            with open(stats_csv, "r", encoding="utf-8", errors="replace") as sf:
                raw_stats = sf.read()

        with JOBS_LOCK:
            job["timeline"] = timeline
            job["summary"] = agg
            job["personas"] = (summary or {}).get("personas") or []
            job["rawStatsCsv"] = raw_stats
            job["phase"] = "passed"
            job["step"] = (
                f"Simulation complete: {agg['totalRequests']} reqs, "
                f"{agg['totalFailures']} failures, p95 {agg['p95Ms']}ms"
            )
    except Exception as exc:
        with JOBS_LOCK:
            if not job.get("aborted"):
                job["phase"] = "failed"
                job["error"] = str(exc)
                job["step"] = f"Simulation error: {str(exc)[:140]}"
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)


def prune_jobs(max_keep=16):
    with JOBS_LOCK:
        if len(JOBS) <= max_keep:
            return
        for k in list(JOBS.keys()):
            if len(JOBS) <= max_keep:
                break
            if JOBS[k]["phase"] != "running":
                del JOBS[k]


class SimHandler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        return

    def send_json(self, code: int, payload: dict):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path == "/health":
            self.send_json(200, {"ok": True, "locust": True})
            return

        m = re.match(r"^/simulate/([^/]+)$", parsed.path)
        if m:
            job_id = m.group(1)
            with JOBS_LOCK:
                job = JOBS.get(job_id)
                if not job:
                    self.send_json(404, {"error": "Job not found"})
                    return
                res = {
                    "jobId": job["jobId"],
                    "phase": job["phase"],
                    "step": job["step"],
                    "error": job.get("error"),
                    "timeline": job.get("timeline") or [],
                }
                if job["phase"] == "passed":
                    res["summary"] = job.get("summary")
                    res["personas"] = job.get("personas")
                    res["locustScript"] = job.get("locustScript")
                    res["rawStatsCsv"] = job.get("rawStatsCsv")
            self.send_json(200, res)
            return

        self.send_json(404, {"error": "Not found"})

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path == "/simulate":
            if self.headers.get("x-aether-check") != "simulation":
                self.send_json(403, {"error": "Forbidden"})
                return
            length = int(self.headers.get("Content-Length") or "0")
            raw = self.rfile.read(min(length, 2_000_000))
            try:
                payload = json.loads(raw.decode("utf-8") or "{}")
            except Exception as exc:
                self.send_json(400, {"error": f"Invalid JSON: {exc}"})
                return
            if not payload.get("targetUrl"):
                self.send_json(400, {"error": "targetUrl is required"})
                return
            prune_jobs()
            job_id = str(uuid.uuid4())
            with JOBS_LOCK:
                JOBS[job_id] = {
                    "jobId": job_id,
                    "phase": "running",
                    "step": "Initializing Locust swarm...",
                    "error": None,
                    "timeline": [],
                    "summary": None,
                    "personas": [],
                    "locustScript": "",
                    "rawStatsCsv": "",
                    "aborted": False,
                    "proc": None,
                }
            threading.Thread(target=run_job, args=(job_id, payload), daemon=True).start()
            self.send_json(202, {"jobId": job_id})
            return

        m = re.match(r"^/simulate/([^/]+)/abort$", parsed.path)
        if m:
            job_id = m.group(1)
            with JOBS_LOCK:
                job = JOBS.get(job_id)
                if job:
                    job["aborted"] = True
                    job["phase"] = "failed"
                    job["step"] = "Simulation aborted"
                    job["error"] = "Aborted"
                    proc = job.get("proc")
                    if proc and proc.poll() is None:
                        try:
                            os.kill(proc.pid, signal.SIGTERM)
                        except Exception:
                            pass
            self.send_json(200, {"ok": bool(job)})
            return

        self.send_json(404, {"error": "Not found"})


if __name__ == "__main__":
    server = ThreadingHTTPServer(("0.0.0.0", PORT), SimHandler)
    print(f"VibeBreaker Locust sim_server listening on 0.0.0.0:{PORT}", flush=True)
    server.serve_forever()

