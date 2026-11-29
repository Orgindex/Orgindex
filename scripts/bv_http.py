"""Protected, bounded bulk import invocation; called by Vercel Cron."""
import hmac
import json
import os
import threading
import time
from http.server import BaseHTTPRequestHandler
from urllib.parse import parse_qs, urlsplit

from scripts.bv_memory import Database, ImportFailure, MAX_CONCURRENT_IMPORTS, import_one
from scripts.bv_review import review_one
from scripts.bv_member_worker import run_one as run_member_one


# Fluid Compute can dispatch several cron requests into the same Python process.
# Keep at most one memory-heavy archive per process; the existing database
# claim lock still permits up to three concurrent archives across processes.
_PROCESS_IMPORT_LOCK = threading.Lock()
_MAX_REVIEWS_PER_INVOCATION = 3
_REVIEW_BATCH_START_WINDOW_SECONDS = 35


class ImportHandler(BaseHTTPRequestHandler):
    def respond(self, status, payload):
        body = json.dumps(payload, default=str, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        secret = os.environ.get("CRON_SECRET")
        given = self.headers.get("Authorization", "")
        if not secret or not hmac.compare_digest(given.encode(), ("Bearer " + secret).encode()):
            return self.respond(401, {"error": "unauthorized"})
        try:
            db = Database()
            if parse_qs(urlsplit(self.path).query).get("status") == ["1"]:
                rows = db.sql("""SELECT substring(source_url from '/arsredovisningar/([0-9]{4})/') AS year,
                    status,count(*)::int AS files FROM public.orgindex_bolagsverket_file_queue
                    WHERE source_url LIKE 'https://vardefulla-datamangder.bolagsverket.se/arsredovisningar-bulkfiler/arsredovisningar/%'
                    GROUP BY 1,2 ORDER BY 1 DESC,2""")
                return self.respond(200, {"queue": rows, "zip_storage": False,
                                          "max_concurrent_imports": MAX_CONCURRENT_IMPORTS})
            # Opt-in pilot only: ordinary scheduled imports never run member jobs.
            # Requires both a server-side feature flag and an explicit protected request.
            query = parse_qs(urlsplit(self.path).query)
            if query.get("member_review") == ["1"]:
                if os.environ.get("BV_MEMBER_REVIEW_ENABLED") != "1":
                    return self.respond(409, {"state": "member_review_disabled"})
                if not _PROCESS_IMPORT_LOCK.acquire(blocking=False):
                    return self.respond(200, {"state": "busy_memory_guard"})
                try:
                    result = run_member_one(db)
                finally:
                    _PROCESS_IMPORT_LOCK.release()
                print(json.dumps(result), flush=True)
                return self.respond(200, result)
            if not _PROCESS_IMPORT_LOCK.acquire(blocking=False):
                return self.respond(200, {"state": "busy_memory_guard"})
            try:
                result = import_one(db)
                if result.get("state") == "idle":
                    deadline = time.monotonic() + _REVIEW_BATCH_START_WINDOW_SECONDS
                    result = review_one(db)
                    for _ in range(_MAX_REVIEWS_PER_INVOCATION - 1):
                        if result.get("state") != "review_completed" or time.monotonic() >= deadline:
                            break
                        print(json.dumps(result), flush=True)
                        result = review_one(db)
                    # Only when the ordinary archive import and quality review queues
                    # are idle, allow one explicitly scoped member pilot per cron run.
                    if (result.get("state") == "review_idle"
                            and os.environ.get("BV_MEMBER_REVIEW_ENABLED") == "1"):
                        result = run_member_one(db)
            finally:
                _PROCESS_IMPORT_LOCK.release()
            print(json.dumps(result), flush=True)
            return self.respond(200, result)
        except Exception as exc:
            code = str(exc) if isinstance(exc, ImportFailure) else type(exc).__name__
            print(json.dumps({"bulk_import_error": code}), flush=True)
            return self.respond(503, {"error": code})

    do_POST = do_GET

    def log_message(self, format, *args):
        # Do not log auth headers or request query strings.
        pass
