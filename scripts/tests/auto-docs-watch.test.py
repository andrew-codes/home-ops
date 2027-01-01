#!/usr/bin/env python3
"""deployments/production/docs-watch, run over a stand-in Confluence and metrics store served on this computer. The
stand-in answers in the shapes of the Confluence Cloud REST API's OpenAPI description, keeps viewing settings as
Confluence applies them, and refuses the lockout Confluence refuses. Every value here is made up.

The intent is the owner's ask: catch sensitive information in any Home Ops docs edit soon after it is published, keep
outside readers from a failing page, and never repeat a found value.
"""

import base64
import contextlib
import copy
import datetime
import email.message
import hashlib
import http.server
import io
import itertools
import json
import pathlib
import random
import signal
import socket
import re
import select
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.parse
import zipfile
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "packages/test-leftovers"))
import leftovers

leftovers.begin()
sys.path.insert(0, str(ROOT / "deployments/production/docs-watch"))
import docs_watch

EMAIL, TOKEN = "docs-watch@example.com", "made-up-token"
ME, OWNER, FRIEND, GROUP = "job-account", "owner-account", "friend-account", "readers-group"
ADDRESS = "10.44.7.9"
WORD = "Quillfeather"
SECRETS = (ADDRESS, WORD, TOKEN)

# The job stops a read with SIGALRM, which native Windows lacks. It runs only on Linux.
stops_reads = unittest.skipUnless(hasattr(signal, "SIGALRM"), "needs SIGALRM")


def now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z")


def paragraph(*texts):
    return {"type": "paragraph", "attrs": {"localId": "43e6078b-52ba"},
            "content": [{"type": "text", "text": text} for text in texts]}


def doc(*nodes):
    return {"type": "doc", "version": 1, "content": list(nodes)}


def body(document):
    return {"atlas_doc_format": {"representation": "atlas_doc_format", "value": json.dumps(document)}}


def code_page(*lines):
    return doc({"type": "codeBlock", "content": [{"type": "text", "text": "\n".join(lines)}]})


class Site:
    """Spaces HA and HOPRIVATE, their content, and the metrics the job sends."""

    def __init__(self):
        self.pages, self.others, self.metrics, self.requests, self.broken = {}, {}, [], [], set()
        self.drops = {}
        # The Retry-After of each 429 still to answer a call with, None for one that names no wait.
        self.limits, self.media_limits = {}, {}
        # When each request arrived on the job's clock.
        self.clock, self.arrivals = None, []
        # The pause before each byte of an answer to a call, in real seconds.
        self.drips = {}
        # The pause before a call is answered, in real seconds.
        self.delays = {}
        # The delayed calls whose caller had closed the connection by the time they would be answered.
        self.hung_up = []
        self.words = [WORD]
        self.error = f"could not render {ADDRESS}"
        self.accepted = []
        self.unlisted, self.deleted_versions, self.after = set(), set(), {}
        self.ignores_writes = False
        # Content whose own reads fail while writes to it still work.
        self.unreadable = set()
        # Whether Confluence also refuses a write to content the caller cannot see.
        self.refuses_unseen_writes = False
        # The groups the job's account is in, which decide what it can see besides what names it.
        self.job_groups = (GROUP,)

    def add(self, content_id, document, title="Running the backups", kind="page", settings=None):
        self.pages[content_id] = {"kind": kind, "versions": [(title, document)], "comments": [], "files": [],
                                  "published": {1: now()}, "state": "OPEN", "grants": [],
                                  **copy.deepcopy(settings or {})}

    def edit(self, content_id, document, title="Running the backups"):
        page = self.pages[content_id]
        page["versions"].append((title, document))
        page["published"][len(page["versions"])] = now()

    def add_other(self, content_id, kind, title="Network", settings=None):
        self.others[content_id] = {"kind": kind, "title": title, "version": 1, "modified": "2026-12-29T10:00:00Z",
                                   "state": "OPEN", "grants": [], **copy.deepcopy(settings or {})}
        return self.others[content_id]

    def once_after(self, path, change, method="GET"):
        """Runs `change` once, after the next answer to that call: an edit that lands in the middle of a run."""
        self.after[method, path] = change

    def sees(self, content_id):
        page = self.pages.get(content_id) or self.others[content_id]
        return page.get("status", "current") == "current" and self.can_view(content_id, ME, self.job_groups)

    def can_view(self, content_id, user, groups=(GROUP,)):
        page = self.pages.get(content_id) or self.others[content_id]
        if page["state"] != "VIEW_RESTRICTED":
            return True
        return any(g["type"] == "user" and g["id"] == user or g["type"] == "group" and g["id"] in groups
                   for g in page["grants"])

    def settings(self, content_id):
        page = self.pages.get(content_id) or self.others[content_id]
        return page["state"], sorted((g["operation"], g["type"], g["id"]) for g in page["grants"])

    def series(self):
        """The last value of each series, which is what the alert rules read."""
        last = {}
        for line in self.metrics:
            name, value = line.rsplit(" ", 1)
            last[name] = int(value)
        return last

    def failing(self):
        return sorted(name for name, value in self.series().items() if value)

    def page_data(self, content_id, version=None):
        page = self.pages[content_id]
        number = version or len(page["versions"])
        title, document = page["versions"][number - 1]
        return {"id": content_id, "title": title, "status": page.get("status", "current"),
                "spaceId": page.get("space", "100"), "version": {"number": number}, "body": body(document)}

    def drop(self, method, path):
        """How this request's connection drops, if it does: before the answer ("unanswered"), half way through it, or
        after an answer that is not HTTP ("garbled")."""
        return self.following(self.drops, method, path)[0]

    def following(self, planned, method, path):
        """(what is next planned for this request, whether anything was)"""
        for (planned_method, ending), ways in planned.items():
            if method == planned_method and path.endswith(ending) and ways:
                return ways.pop(0), True
        return None, False

    def sent(self, method, ending):
        return sum(1 for command, path, *_ in self.requests if command == method and path.endswith(ending))

    def answer(self, method, path, query, data):
        """(status, answer)"""
        if path == "/wiki/api/v2/spaces":
            return 200, {"results": [{"id": {"HA": "100", "HOPRIVATE": "200"}[query["keys"]], "key": query["keys"]}],
                         "_links": {}}
        if path == "/wiki/api/v2/pages" and query.get("space-id") == "200":
            lines = {"Docs check word list": self.words, "Docs check accepted files": self.accepted}[query["title"]]
            found = [{"id": "900", "title": query["title"], "body": body(code_page(*lines))}] if lines else []
            return 200, {"results": found, "_links": {}}
        if path == "/wiki/rest/api/user/current":
            return 200, {"accountId": ME}
        if path == "/wiki/rest/api/search":
            results = [{"content": {"id": i, "type": o["kind"], "title": o["title"],
                                    "version": {"number": o["version"]}}, "lastModified": o["modified"]}
                       for i, o in self.others.items() if i not in self.unlisted and self.sees(i)]
            return 200, {"results": results, "_links": {}}
        parts = path.split("/")
        if path.startswith("/wiki/api/v2/spaces/100/"):
            kind = {"pages": "page", "blogposts": "blogpost"}[parts[-1]]
            ids = [i for i, p in self.pages.items()
                   if p["kind"] == kind and i not in self.unlisted and self.sees(i) and p.get("space", "100") == "100"]
            # One a page, so that following the next link is part of every run.
            start = int(query.get("cursor", 0))
            following = {"next": f"{path}?cursor={start + 1}"} if start + 1 < len(ids) else {}
            found = [{k: v for k, v in self.page_data(i).items() if k != "body"} for i in ids[start:start + 1]]
            return 200, {"results": found, "_links": following}
        if path.startswith("/wiki/rest/api/content/") and parts[-1] == "download":
            return 200, self.file_version(self.pages[parts[5]], parts[-2], int(query["version"]))["content"]
        if parts[4] == "attachments":
            found = next(f for p in self.pages.values() for f in p["files"] if f["id"] == parts[5])
            if parts[-1] == "versions":
                return 200, self.numbers(found)
            old = found["history"][int(query["version"])]
            return 200, {"id": parts[5], "title": old.get("title", found["title"]), "comment": old.get("comment", "")}
        collection, content_id, rest = parts[4], parts[5], "/".join(parts[6:])
        if content_id in self.broken or method == "GET" and not rest and content_id in self.unreadable:
            return 500, {"message": self.error}
        if collection in ("footer-comments", "inline-comments"):
            comments = [c for p in self.pages.values() for c in p["comments"]]
            if rest == "children":
                return 200, {"results": [self.comment(c) for c in comments if c["parent"] == content_id], "_links": {}}
            found = next(c for c in comments if c["id"] == content_id)
            if rest == "versions":
                return 200, self.numbers(found)
            return 200, self.comment({**found, "document": found["history"][int(query["version"])]})
        item = self.pages.get(content_id) or self.others.get(content_id)
        if item is None:
            return 404, {}
        if method == "GET" and not self.sees(content_id) and item.get("status", "current") == "current":
            return 404, {}
        if method != "GET" and self.refuses_unseen_writes and not self.sees(content_id):
            return 404, {}
        if collection == "embeds" and rest:
            return 404, {}
        # Confluence refuses a write that takes away the caller's own edit access unless told that it may.
        may_lock_out = query.get("allow-self-lockout") == "true"
        edits = lambda grants: any(g["operation"] == "update" and g["id"] == ME for g in grants)
        if rest == "" and content_id in self.others:
            return 200, {"id": content_id, "title": item["title"], "version": {"number": item["version"]},
                         "status": "current", "spaceId": item.get("space", "100")}
        if rest == "":
            number = int(query["version"]) if "version" in query else None
            if (content_id, number) in self.deleted_versions:
                return 404, {}
            return 200, self.page_data(content_id, number)
        if rest == "versions":
            numbers = range(len(item["versions"]), 0, -1)
            dated = item.get("published", {})
            return 200, {"results": [{"number": n, **({"createdAt": dated[n]} if n in dated else {})}
                                     for n in numbers if (content_id, n) not in self.deleted_versions],
                         "_links": {}}
        if rest in ("footer-comments", "inline-comments"):
            found = [c for c in item["comments"] if c["surface"] == rest and c["parent"] is None]
            return 200, {"results": [self.comment(c) for c in found], "_links": {}}
        if rest == "attachments":
            return 200, {"results": [{k: v for k, v in f.items() if k not in ("content", "history")} for f in item["files"]],
                         "_links": {}}
        if self.ignores_writes and method != "GET":
            return 200, {}
        if rest == "restriction-state":
            if method == "GET":
                return 200, {"state": item["state"]}
            if data["state"] != "OPEN" and not edits(item["grants"]) and not may_lock_out:
                return 400, {"errors": [{"code": "SELF_LOCKOUT"}]}
            item["state"] = data["state"]
            return 200, {"state": item["state"]}
        if rest == "permissions":
            if method == "GET":
                return 200, {"results": [{"operation": g["operation"],
                                          "principal": {"principalType": g["type"], "principalId": g["id"]}}
                                         for g in item["grants"]], "_links": {}}
            if method == "DELETE":
                assert set(query) <= {"allow-self-lockout"}, query
                grants = []
            else:
                grants = [{"operation": one["operation"], "type": p["principalType"], "id": p["principalId"]}
                          for one in data["permissions"] for p in one["principals"]]
            if item["state"] != "OPEN" and not edits(grants) and not may_lock_out:
                return 400, {"errors": [{"code": "SELF_LOCKOUT"}]}
            item["grants"] = grants
            return (204, None) if method == "DELETE" else (200, {"results": [], "_links": {}})
        return 404, {}

    def numbers(self, one):
        """The versions of a comment or attachment, newest first."""
        current = one.get("version", 1)
        current = current["number"] if isinstance(current, dict) else current
        return {"results": [{"number": n} for n in sorted({current, *one.get("history", {})}, reverse=True)],
                "_links": {}}

    def file_version(self, page, attachment, number):
        found = next(f for f in page["files"] if f["id"] == attachment)
        if found["version"]["number"] == number:
            return found
        return {**found, **found["history"][number]}

    def comment(self, one):
        return {"id": one["id"], "version": {"number": one.get("version", 1)}, "body": body(one["document"]),
                "properties": {"inlineOriginalSelection": one.get("selected")}}


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def handle_one(self):
        site = self.server.site
        url = urllib.parse.urlsplit(self.path)
        query = dict(urllib.parse.parse_qsl(url.query))
        data = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        authorization = self.headers.get("Authorization")
        site.requests.append((self.command, url.path, self.server.role, authorization))
        site.arrivals.append((url.path, site.clock and site.clock.now))
        if self.server.role == "metrics":
            site.metrics.extend(data.decode().splitlines())
            return self.reply(204, None)
        if self.server.role == "media":
            retry_after, limited = site.following(site.media_limits, self.command, url.path)
            if limited:
                return self.reply(429, {}, headers={"Retry-After": retry_after})
            return self.reply(200, self.server.files[url.path], site.drop(self.command, url.path))
        if authorization != "Basic " + base64.b64encode(f"{EMAIL}:{TOKEN}".encode()).decode():
            return self.reply(401, {})
        retry_after, limited = site.following(site.limits, self.command, url.path)
        if limited:
            return self.reply(429, {}, headers={} if retry_after is None else {"Retry-After": retry_after})
        # A download is dropped at the media host, which its redirect leads to.
        dropped = None if url.path.endswith("/download") else site.drop(self.command, url.path)
        if dropped == "garbled":
            self.wfile.write(b"gibberish\r\n\r\n")
        if dropped in ("unanswered", "garbled"):
            self.close_connection = True
            return
        delay = site.delays.get((self.command, url.path), 0)
        if delay:
            time.sleep(delay)
            # A closed connection reads as ready and empty.
            if select.select([self.connection], [], [], 0)[0] and not self.connection.recv(1, socket.MSG_PEEK):
                site.hung_up.append(url.path)
        status, answer = site.answer(self.command, url.path, query, json.loads(data) if data else None)
        if isinstance(answer, bytes):
            # A download is a redirect to a media host.
            media = self.server.media
            media.files[url.path] = answer
            self.send_response(302)
            self.send_header("Location", f"http://127.0.0.1:{media.server_port}{url.path}")
            self.end_headers()
            return
        content = json.dumps(answer).encode() if answer is not None else b""
        if (self.command, url.path) in site.after:
            site.after.pop((self.command, url.path))()
        self.reply(status, content, dropped)

    def reply(self, status, answer, dropped=None, headers={}):
        content = b"" if answer is None else answer if isinstance(answer, bytes) else json.dumps(answer).encode()
        self.send_response(status)
        self.send_header("Content-Length", str(len(content)))
        for name, value in headers.items():
            self.send_header(name, value)
        self.end_headers()
        pause = self.server.role == "api" and self.server.site.drips.get((self.command, urllib.parse.urlsplit(self.path).path))
        if pause and status == 200:
            with contextlib.suppress(ConnectionError):  # The job stops a read by closing its connection.
                for byte in content:
                    time.sleep(pause)
                    self.wfile.write(bytes([byte]))
                    self.wfile.flush()
            return
        if dropped:
            self.close_connection = True
            content = content[:len(content) // 2]
        self.wfile.write(content)

    do_GET = do_PUT = do_POST = do_DELETE = handle_one


def serve(site, role):
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.site, server.role, server.files = site, role, {}
    # The default poll makes each shutdown wait half a second, over thousands of servers.
    threading.Thread(target=server.serve_forever, args=(0.01,), daemon=True).start()
    return server


class Stopped(BaseException):
    """The pod being killed: nothing in the job may catch it."""


class Clock:
    """The job's clock, so that a wait is recorded and takes no time."""

    time = staticmethod(time.time)

    def __init__(self):
        self.now, self.waits = 1000.0, []
        # How many seconds too long each sleep takes.
        self.late = 0

    def monotonic(self):
        return self.now

    def sleep(self, seconds):
        self.waits.append(seconds)
        self.now += seconds + self.late


class Case(unittest.TestCase):
    def setUp(self):
        self.clock = Clock()
        patched = mock.patch.object(docs_watch, "time", self.clock)
        patched.start()
        self.addCleanup(patched.stop)
        self.site = Site()
        self.site.clock = self.clock
        self.servers = {role: serve(self.site, role) for role in ("api", "metrics", "media")}
        self.servers["api"].media = self.servers["media"]
        for server in self.servers.values():
            self.addCleanup(server.server_close)
            self.addCleanup(server.shutdown)
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.state = pathlib.Path(folder.name, "state.json")
        self.output = ""

    def environment(self):
        return {"API_BASE": f"http://127.0.0.1:{self.servers['api'].server_port}", "ATLASSIAN_EMAIL": EMAIL + "\n",
                "ATLASSIAN_API_TOKEN": TOKEN, "STATE_FILE": str(self.state), "SPACE_KEY": "HA",
                "WORD_LIST_SPACE": "HOPRIVATE", "OWNER_ACCOUNT_ID": OWNER,
                "METRICS_URL": f"http://127.0.0.1:{self.servers['metrics'].server_port}",
                "JOB_NAME": f"docs-watch-{int(time.time()) // 60}"}

    def run_job(self, status=0):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            result = docs_watch.main(self.environment())
        self.output = out.getvalue()
        self.assert_no_value()
        self.assertEqual(result, status, self.output)

    def assert_no_value(self):
        """Nothing the job prints, stores or sends to the metrics store holds what it found."""
        written = self.output + "\n".join(self.site.metrics)
        if self.state.exists():
            written += self.state.read_text()
        for value in SECRETS:
            self.assertNotIn(value, written)


def key(content_id, version, kinds, item="page"):
    return f'docs_check_failing{{page="{content_id}",item="{item}",version="{version}",kind="{kinds}"}}'


class Watching(Case):
    def test_a_failing_edit_is_hidden_and_reported_then_comes_back(self):
        self.site.add("1", doc(paragraph("Backups run nightly.")),
                      settings={"grants": [{"operation": "update", "type": "group", "id": GROUP}]})
        self.run_job()
        before = self.site.settings("1")
        self.assertEqual(self.site.failing(), [])

        self.site.edit("1", doc(paragraph("The NAS is at ", ADDRESS, ".")))
        self.run_job()
        self.assertFalse(self.site.can_view("1", FRIEND))
        self.assertTrue(self.site.can_view("1", OWNER, groups=()))
        self.assertEqual(self.site.failing(), [key("1", 2, "internal address in body")])

        self.site.edit("1", doc(paragraph("The NAS address is in 1Password.")))
        self.run_job()
        self.assertEqual(self.site.settings("1"), before)
        self.assertEqual(self.site.failing(), [])
        self.assertEqual(self.site.series()[key("1", 2, "internal address in body")], 0)

    def test_each_place_a_reader_sees_is_read(self):
        word = paragraph(f"Ask {WORD} first.")
        cases = [
            ("private word in title", lambda: self.site.add("1", doc(), title=f"{WORD}'s notes")),
            ("private word in body", lambda: self.site.add("1", doc({"type": "panel", "content": [word]}))),
            ("internal address in body", lambda: self.site.add("1", doc({"type": "table", "content": [
                {"type": "tableRow", "content": [{"type": "tableCell", "content": [paragraph("Address")]},
                                                 {"type": "tableCell", "content": [paragraph(ADDRESS)]}]}]}))),
            ("internal address in comment 7", lambda: self.commented({"id": "7", "parent": None, "surface": "footer-comments",
                                                                    "document": doc(paragraph(ADDRESS))})),
            ("private word in comment 8", lambda: self.commented(
                {"id": "7", "parent": None, "surface": "inline-comments", "document": doc(paragraph("Fixed?"))},
                {"id": "8", "parent": "7", "surface": "inline-comments", "document": doc(word)})),
            ("private word in comment 9", lambda: self.commented(
                {"id": "9", "parent": None, "surface": "inline-comments", "document": doc(paragraph("Old.")),
                 "selected": WORD})),
            ("embedded content is not read in body", lambda: self.site.add("1", doc(
                {"type": "extension", "attrs": {"extensionType": "com.atlassian.confluence.macro.core",
                                                "extensionKey": "include", "parameters": {}}}))),
            ("picture or embed from outside Confluence, attach a copy instead in body", lambda: self.site.add(
                "1", doc({"type": "mediaSingle", "content": [
                    {"type": "media", "attrs": {"type": "external", "url": "https://example.org/a.png"}}]}))),
            ("picture or file not accepted on this page in body", lambda: self.site.add("1", doc(
                {"type": "mediaSingle", "content": [
                    {"type": "media", "attrs": {"type": "file", "id": "11111111-2222", "collection": "c"}}]}))),
            ("internal address in body", lambda: self.site.add("1", doc(paragraph("See the router."), {
                "type": "paragraph", "content": [{"type": "text", "text": "page", "marks": [
                    {"type": "link", "attrs": {"href": f"http://{ADDRESS}/admin"}}]}]}))),
        ]
        for name, make in cases:
            with self.subTest(name):
                self.setUp()
                make()
                self.run_job()
                item = name[name.index("comment "):] if "comment " in name else "page"
                self.assertEqual(self.site.failing(), [key("1", 1, name, item)], self.output)
                self.assertFalse(self.site.can_view("1", FRIEND))
            self.doCleanups()

    def commented(self, *comments):
        self.site.add("1", doc(paragraph("Backups.")))
        self.site.pages["1"]["comments"] = list(comments)

    def test_a_new_comment_on_a_read_page_is_read(self):
        self.site.add("1", doc(paragraph("Backups.")))
        self.run_job()
        self.site.pages["1"]["comments"] = [
            {"id": "7", "parent": None, "surface": "footer-comments", "document": doc(paragraph(ADDRESS))}]
        self.run_job()
        self.assertFalse(self.site.can_view("1", FRIEND))

        # A picture is judged with the page's files, so the whole page is read for a new comment that shows one.
        self.site.add("2", doc(paragraph("Backups.")))
        self.run_job()
        picture = {"type": "mediaSingle", "content": [
            {"type": "media", "attrs": {"type": "file", "id": "11111111-2222", "collection": "c"}}]}
        self.site.pages["2"]["comments"] = [
            {"id": "8", "parent": None, "surface": "footer-comments", "document": doc(picture)}]
        self.run_job()
        self.assertFalse(self.site.can_view("2", FRIEND))

    def test_an_attachment_is_downloaded_without_the_token_and_hides_until_accepted(self):
        self.site.add("1", doc(paragraph("Backups.")))
        self.site.pages["1"]["files"] = [{"id": "att5", "title": "notes.txt", "fileId": "f-5", "version": {"number": 1},
                                          "content": b"nothing private"}]
        self.run_job()
        self.assertEqual([a for _, _, role, a in self.site.requests if role == "media"], [None])
        self.assertFalse(self.site.can_view("1", FRIEND))
        found = self.site.failing()
        self.assertEqual(len(found), 1, found)
        accepted = found[0].split("(key ")[1].split(")")[0]

        self.site.accepted = [accepted]
        self.run_job()
        self.assertTrue(self.site.can_view("1", FRIEND))
        self.assertEqual(self.site.failing(), [])

    def test_only_what_changed_is_read_again(self):
        self.site.add("1", doc(paragraph("Backups.")))
        self.site.add("2", doc(paragraph("Restores.")))
        self.run_job()
        self.site.requests.clear()
        self.site.edit("2", doc(paragraph("Restores, monthly.")))
        self.run_job()
        read = [path for method, path, role, _ in self.site.requests if path in ("/wiki/api/v2/pages/1",
                                                                               "/wiki/api/v2/pages/2")]
        self.assertEqual(read, ["/wiki/api/v2/pages/2"])

    def test_a_new_private_word_reads_every_page_again(self):
        self.site.add("1", doc(paragraph("The Marigold room.")))
        self.run_job()
        self.site.words = [WORD, "Marigold"]
        self.run_job()
        self.assertFalse(self.site.can_view("1", FRIEND))

    def test_a_version_replaced_between_runs_is_reported_and_the_page_stays_open(self):
        self.site.add("1", doc(paragraph("Backups.")))
        self.run_job()
        self.site.edit("1", doc(paragraph(ADDRESS)))
        self.site.edit("1", doc(paragraph("Backups.")))
        self.run_job()
        self.assertTrue(self.site.can_view("1", FRIEND))
        self.assertEqual(self.site.failing(), [key("1", 2, "internal address in body")])

    def test_a_page_opened_by_hand_while_it_still_fails_is_hidden_again(self):
        self.site.add("1", doc(paragraph(ADDRESS)))
        self.run_job()
        self.site.pages["1"].update(state="OPEN", grants=[])
        self.run_job()
        self.assertFalse(self.site.can_view("1", FRIEND))
        self.site.edit("1", doc(paragraph("Backups.")))
        self.run_job()
        self.assertEqual(self.site.settings("1"), ("OPEN", []))

    def review_key(self, content_id):
        found = [series for series in self.site.failing() if f'page="{content_id}"' in series]
        self.assertEqual(len(found), 1, self.site.failing())
        return found[0].split("(key ")[1].split(")")[0]

    def test_each_version_of_a_whiteboard_stays_hidden_until_that_version_is_reviewed(self):
        earlier = {"state": "VIEW_RESTRICTED", "grants": [{"operation": "update", "type": "user", "id": ME},
                                                          {"operation": "read", "type": "group", "id": GROUP}]}
        board = self.site.add_other("5", "whiteboard", settings=earlier)
        before = self.site.settings("5")
        self.run_job()
        self.assertFalse(self.site.can_view("5", FRIEND))
        first = self.review_key("5")

        board.update(state="OPEN", grants=[])
        self.run_job()
        self.assertFalse(self.site.can_view("5", FRIEND), "showing it by hand is not a review")

        self.site.accepted = [first]
        self.run_job()
        self.assertFalse(self.site.can_view("5", FRIEND), "the job cannot tell it is still what was reviewed")
        self.assertIn("WAITING whiteboard 5", self.output)
        self.assertEqual(self.site.failing(), [])
        board.update(state=earlier["state"], grants=earlier["grants"])
        self.run_job()
        self.run_job()
        self.assertEqual(self.site.settings("5"), before)
        self.assertNotIn("5", json.loads(self.state.read_text())["hidden"])

        board.update(version=2, modified="2026-12-29T11:00:00Z")
        self.run_job()
        self.assertFalse(self.site.can_view("5", FRIEND))
        self.assertNotEqual(self.review_key("5"), first)

    def test_a_folder_with_a_failing_title_is_hidden_and_an_embed_is_reported_as_still_visible(self):
        folder = self.site.add_other("5", "folder", title=f"{WORD} things")
        self.site.add_other("6", "embed", title=f"{WORD} link")
        self.run_job()
        self.assertFalse(self.site.can_view("5", FRIEND))
        self.assertTrue(self.site.can_view("6", FRIEND))
        embed = [series for series in self.site.failing() if 'page="6"' in series]
        self.assertIn("cannot be hidden, so it is still visible", embed[0])

        folder["title"] = "Things"
        self.run_job()
        self.assertEqual(self.site.settings("5"), ("OPEN", []))

    def test_a_restore_that_does_not_take_keeps_the_earlier_settings_for_the_next_run(self):
        self.site.add("1", doc(paragraph(ADDRESS)),
                      settings={"grants": [{"operation": "read", "type": "group", "id": GROUP}]})
        before = self.site.settings("1")
        self.run_job()
        self.site.edit("1", doc(paragraph("Backups.")))
        self.site.ignores_writes = True
        self.run_job(status=1)
        self.assertIn("did not come back", self.output)
        self.site.ignores_writes = False
        self.run_job()
        self.assertEqual(self.site.settings("1"), before)

    def test_hidden_content_that_leaves_the_listing_keeps_its_earlier_settings(self):
        earlier = {"grants": [{"operation": "read", "type": "group", "id": GROUP}]}
        self.site.add("1", doc(paragraph(ADDRESS)), settings=earlier)
        before = self.site.settings("1")
        self.run_job()
        self.site.unlisted = {"1"}
        self.run_job(status=1)
        self.assertIn("page 1 is hidden but no longer listed", self.output)
        self.assertEqual(len(self.site.failing()), 1)

        self.site.unlisted = set()
        self.site.edit("1", doc(paragraph("Backups.")))
        self.run_job()
        self.assertEqual(self.site.settings("1"), before)

    def lock_out_at_restore(self):
        """A fixed page whose earlier settings leave out the job, which could see it only through a group it has left."""
        self.site.add("1", doc(paragraph(ADDRESS)), settings={
            "state": "VIEW_RESTRICTED", "grants": [{"operation": "read", "type": "group", "id": GROUP},
                                                   {"operation": "update", "type": "user", "id": OWNER}]})
        before = self.site.settings("1")
        self.run_job()
        self.site.job_groups = ()
        self.site.edit("1", doc(paragraph("Backups.")))
        return before

    def test_a_restore_that_cannot_be_read_back_is_hidden_again_until_it_can(self):
        before = self.lock_out_at_restore()
        for _ in range(2):
            self.run_job(status=1)
            self.assertFalse(self.site.can_view("1", FRIEND))
        self.site.job_groups = (GROUP,)
        self.run_job()
        self.assertEqual(self.site.settings("1"), before)

    def test_a_person_cannot_drop_the_saved_copy_of_content_that_is_still_there(self):
        before = self.lock_out_at_restore()
        self.site.refuses_unseen_writes = True
        self.run_job(status=1)
        self.run_job(status=1)
        self.assertIn("could not be hidden again", self.output)
        self.assertIn("could not be confirmed", self.output)
        self.assertEqual(self.site.settings("1"), before)
        self.assertIn("1", json.loads(self.state.read_text())["hidden"])

        # Seen again but left out of the listing, so Confluence itself says it is there.
        self.site.job_groups, self.site.unlisted = (GROUP,), {"1"}
        self.site.accepted = ["gone@1"]
        self.run_job(status=1)
        self.assertIn("1", json.loads(self.state.read_text())["hidden"])

    def test_an_edit_made_while_a_page_is_widened_is_closed_though_the_page_cannot_be_read_back(self):
        self.site.add("1", doc(paragraph(ADDRESS)))
        self.run_job()
        self.site.edit("1", doc(paragraph("Backups.")))

        def change():
            self.site.edit("1", doc(paragraph(ADDRESS)))
            self.site.unreadable = {"1"}

        self.site.once_after("/wiki/api/v2/pages/1/permissions", change, "DELETE")
        self.run_job(status=1)
        self.assertFalse(self.site.can_view("1", FRIEND))

    def test_a_restore_cut_short_is_hidden_again_before_anything_is_read(self):
        self.cut_short()
        self.site.edit("1", doc(paragraph(ADDRESS)))
        # The word list cannot be read, and the page is closed all the same.
        self.site.words = []
        self.run_job(status=1)
        self.assertFalse(self.site.can_view("1", FRIEND))

    def test_a_restore_cut_short_is_not_written_to_outside_the_watched_space(self):
        for where in ({"space": "300"}, {"unreadable": True}):
            with self.subTest(where):
                self.setUp()
                self.cut_short()
                if "space" in where:
                    self.site.pages["1"]["space"] = where["space"]
                else:
                    self.site.unreadable = {"1"}
                writes = [r for r in self.site.requests if r[0] in ("PUT", "DELETE")]
                self.run_job(status=1)
                self.assertEqual([r for r in self.site.requests if r[0] in ("PUT", "DELETE")], writes)
                self.assertIn("any saved copy is kept", self.output)
                self.assertIn("1", json.loads(self.state.read_text())["hidden"])
            self.doCleanups()

    def test_an_old_removal_confirmation_does_not_drop_a_page_that_came_back(self):
        self.site.add("1", doc(paragraph(ADDRESS)))
        self.run_job()
        self.site.pages["1"]["space"] = "300"
        self.site.accepted = ["gone@1"]
        self.run_job()
        self.assertEqual(json.loads(self.state.read_text())["hidden"], {})

        # It moves back, is hidden afresh, and later cannot be seen.
        self.site.pages["1"].update(space="100", state="OPEN", grants=[])
        self.run_job()
        # A person takes the job off the restriction, so Confluence shows it the page no more.
        self.site.pages["1"]["grants"] = [g for g in self.site.pages["1"]["grants"] if g["id"] != ME]
        self.run_job(status=1)
        self.assertIn("1", json.loads(self.state.read_text())["hidden"])

    def test_a_call_that_fails_for_a_moment_is_not_a_removal(self):
        self.site.add("1", doc(paragraph(ADDRESS)))
        self.run_job()
        self.site.unlisted, self.site.broken, self.site.accepted = {"1"}, {"1"}, ["gone@1"]
        self.run_job(status=1)
        self.assertIn("1", json.loads(self.state.read_text())["hidden"])

    def test_a_page_that_always_outlasts_the_run_does_not_keep_the_later_ones_from_being_read(self):
        self.site.add("1", doc(paragraph("Backups.")))
        self.site.add("2", doc(paragraph("Backups.")))
        self.site.add("3", doc(paragraph("Backups.")))
        real = docs_watch.Confluence.call

        def call(api, what, method, path, body=None, raw=False):
            if path.startswith("/wiki/api/v2/pages/1"):
                raise Stopped()
            return real(api, what, method, path, body, raw)

        def killed():
            with mock.patch.object(docs_watch.Confluence, "call", call), self.assertRaises(Stopped):
                with contextlib.redirect_stdout(io.StringIO()):
                    docs_watch.main(self.environment())

        killed()
        late = key("1", 1, "not read before a run's deadline")
        for page in ("2", "3"):
            self.site.edit(page, doc(paragraph(ADDRESS)))
            killed()
            self.assertFalse(self.site.can_view(page, FRIEND))
        # A page made since the first run has its history read, though no run has yet got through.
        self.site.add("4", doc(paragraph(ADDRESS)))
        self.site.edit("4", doc(paragraph("Backups.")))
        killed()
        self.assertIn(key("4", 1, "internal address in body"), self.site.failing())
        self.assertIn(late, self.site.failing())
        self.run_job()
        self.assertNotIn(late, self.site.failing())

    def killed_at(self, ending):
        """One run, killed at the first call whose path and query end so. Gives the downloads and versions it read."""
        real, read = docs_watch.Confluence.call, []

        def call(api, what, method, path, body=None, raw=False):
            if path.endswith(ending):
                raise Stopped()
            read.append(path)
            return real(api, what, method, path, body, raw)

        with mock.patch.object(docs_watch.Confluence, "call", call), self.assertRaises(Stopped):
            with contextlib.redirect_stdout(io.StringIO()):
                docs_watch.main(self.environment())
        return read

    def downloads(self):
        return [path.split("/")[-2] for _, path, role, _ in self.site.requests
                if role == "api" and path.endswith("/download")]

    def test_a_page_with_more_files_than_one_run_reads_gets_further_each_run(self):
        self.site.add("1", doc(paragraph("Backups.")))
        self.site.pages["1"]["files"] = [{"id": i, "title": "notes.txt", "fileId": i, "version": {"number": 1},
                                          "content": b"ok"} for i in ("att5", "att6")]
        self.killed_at("/att6/download?version=1")
        self.run_job()
        self.assertEqual(self.downloads(), ["att5", "att6"])

    def test_history_cut_short_goes_on_where_it_stopped(self):
        self.site.add("1", doc(paragraph("Backups.")))
        self.run_job()
        for text in ("Draft.", ADDRESS, "Backups."):
            self.site.edit("1", doc(paragraph(text)))
        self.killed_at("version=3&body-format=atlas_doc_format")
        read = []
        real = docs_watch.Confluence.call

        def call(api, what, method, path, body=None, raw=False):
            read.append(what)
            return real(api, what, method, path, body, raw)

        with mock.patch.object(docs_watch.Confluence, "call", call):
            self.run_job()
        self.assertNotIn("1 version 2", read)
        self.assertEqual(self.site.failing(), [key("1", 3, "internal address in body")])

    def test_history_delays_neither_a_current_edit_nor_a_restore(self):
        self.site.add("1", doc(paragraph("Backups.")))
        self.site.add("2", doc(paragraph(ADDRESS)))
        self.run_job()
        for text in ("Draft.", "Backups."):
            self.site.edit("1", doc(paragraph(text)))
        self.site.edit("2", doc(paragraph("Backups.")))
        self.killed_at("version=2&body-format=atlas_doc_format")
        self.assertTrue(self.site.can_view("2", FRIEND))

    def test_an_edit_replaced_after_a_first_scan_was_cut_short_is_reported_and_older_history_is_not(self):
        self.site.add("1", doc(paragraph("Backups.")))
        self.site.add("2", doc(paragraph(ADDRESS)))
        self.site.edit("2", doc(paragraph("Backups.")))
        self.killed_at("/wiki/api/v2/pages/1?body-format=atlas_doc_format")
        for text in (f"Ask {WORD}.", "Backups."):
            self.site.edit("1", doc(paragraph(text)))
        self.run_job()
        self.assertEqual(self.site.failing(), [key("1", 2, "private word in body")])

    def test_an_edit_replaced_while_the_first_listing_was_cut_short_is_reported(self):
        self.site.add("1", doc(paragraph("Backups.")))
        self.killed_at("/spaces/100/pages?limit=250")
        self.site.edit("1", doc(paragraph(ADDRESS)))
        self.site.edit("1", doc(paragraph("Backups.")))
        self.run_job()
        self.assertEqual(self.site.failing(), [key("1", 2, "internal address in body")])

    def test_what_has_failed_is_closed_before_slower_reads(self):
        files = [{"id": "att5", "title": "notes.txt", "fileId": "f-5", "version": {"number": 1}, "content": b"ok"}]
        comments = [{"id": i, "parent": None, "surface": "footer-comments", "document": doc(paragraph(text))}
                    for i, text in (("7", ADDRESS), ("8", "Fine."))]
        replies = "/{}/children?limit=100&body-format=atlas_doc_format"
        scan = "/footer-comments?limit=100&body-format=atlas_doc_format"
        cases = [("body, stopped at a download", ADDRESS, [], files, "/att5/download?version=1", ("page", 2, "body")),
                 ("body, stopped at the comments", ADDRESS, [], [], scan, ("page", 2, "body")),
                 ("comment, stopped at its replies", "Backups.", comments, [], replies.format(7),
                  ("comment 7", 1, "comment 7"))]
        for name, text, found, attached, stop, (item, version, place) in cases:
            with self.subTest(name):
                self.setUp()
                self.site.add("1", doc(paragraph("Backups.")))
                self.run_job()
                self.site.edit("1", doc(paragraph(text)))
                self.site.pages["1"].update(comments=found, files=attached)
                for _ in range(2):
                    self.killed_at(stop)
                    self.assertFalse(self.site.can_view("1", FRIEND))
                    self.assertIn(key("1", version, f"internal address in {place}", item), self.site.failing())
            self.doCleanups()

    def test_more_comments_than_a_run_can_check_close_the_page(self):
        self.site.add("1", doc(paragraph("Backups.")))
        self.site.pages["1"]["comments"] = [
            {"id": i, "parent": None, "surface": "footer-comments", "document": doc(paragraph("Fine."))}
            for i in ("7", "8", "9")]
        with mock.patch.object(docs_watch, "MAX_COMMENTS", 2):
            self.run_job()
        self.assertFalse(self.site.can_view("1", FRIEND))
        self.assertEqual(self.site.failing(),
                         [key("1", 1, "more than 2 comments, more than one run can check in comments")])

    def test_history_that_always_outlasts_the_run_does_not_keep_the_other_history_from_being_read(self):
        for page in ("1", "2"):
            self.site.add(page, doc(paragraph("Backups.")))
        self.run_job()
        for page in ("1", "2"):
            self.site.edit(page, doc(paragraph(ADDRESS)))
            self.site.edit(page, doc(paragraph("Backups.")))
        for _ in range(2):
            self.killed_at("/pages/1/versions?limit=50")
        self.assertIn(key("2", 2, "internal address in body"), self.site.failing())

    # Source: HOO-1370's plan, whose timed case asks that a page not read before a run's deadline is alerted by name.
    def test_history_a_run_did_not_finish_is_reported_until_it_is_read_or_the_page_is_gone(self):
        self.site.add("1", doc(paragraph("Backups.")))
        self.run_job()
        late = key("1", "", "history not read before a run's deadline")
        versions = "/pages/1/versions?limit=50"

        def cut_short(*texts):
            for text in texts:
                self.site.edit("1", doc(paragraph(text)))
            for _ in range(2):
                self.killed_at(versions)
            self.assertEqual(self.site.failing(), [late])
            self.assertTrue(self.site.can_view("1", FRIEND))

        cut_short("Backups run nightly.", "Backups.")
        for _ in range(2):
            self.site.drops = {("GET", "/pages/1/versions"): ["unanswered"] * 3}
            self.run_job(status=1)
            self.assertEqual(self.site.failing(), [late])
        self.site.drops = {}
        # Left out of the listing and not known to be gone.
        self.site.unlisted = {"1"}
        self.run_job(status=1)
        self.assertEqual(self.site.failing(), [late])
        self.site.unlisted = set()
        self.run_job()
        self.assertEqual(self.site.failing(), [])

        cut_short("Backups run nightly.", "Backups.")
        self.site.pages["1"]["status"] = "trashed"
        self.site.unlisted = {"1"}
        self.run_job()
        self.assertEqual(self.site.failing(), [])

    # Source: the same plan and case, for the page's current edit.
    def test_a_page_a_run_did_not_finish_stays_reported_through_failed_reads(self):
        self.site.add("1", doc(paragraph("Backups.")))
        self.run_job()
        self.site.edit("1", doc(paragraph("Backups run nightly.")))
        late = key("1", 2, "not read before a run's deadline")
        for _ in range(2):
            self.killed_at("/pages/1?body-format=atlas_doc_format")
        self.site.broken = {"1"}
        for _ in range(2):
            self.run_job(status=1)
            self.assertEqual(self.site.failing(), [late])
        self.site.broken = set()
        self.run_job()
        self.assertEqual(self.site.failing(), [])

    # Source: the alerts say they stay until what failed or is owed has been read, or has left the space.
    def test_an_alert_is_sent_again_though_the_run_cannot_start(self):
        self.site.add("1", doc(paragraph("Backups.")))
        self.site.add("2", doc(paragraph(ADDRESS)))
        self.run_job()
        for text in ("Backups run nightly.", "Backups."):
            self.site.edit("1", doc(paragraph(text)))
        self.killed_at("/pages/1/versions?limit=50")
        # The first is owed by the run just stopped and was never sent; the second has been up since the first run.
        owed = [key("1", "", "history not read before a run's deadline"), key("2", 1, "internal address in body")]
        for ending in ("/user/current", "/api/v2/spaces", "/api/v2/pages", "/spaces/100/pages"):
            with self.subTest(ending):
                sent = len(self.site.metrics)
                self.site.drops = {("GET", ending): ["unanswered"] * 3}
                self.run_job(status=1)
                for series in owed:
                    self.assertIn(f"{series} 1", self.site.metrics[sent:])

    # Source: the same alerts.
    def test_what_left_the_space_is_no_longer_alerted_though_another_page_cannot_be_read(self):
        self.site.add("1", doc(paragraph("Backups.")))
        self.run_job()
        for text in ("Backups run nightly.", "Backups."):
            self.site.edit("1", doc(paragraph(text)))
        self.killed_at("/pages/1/versions?limit=50")
        self.site.edit("1", doc(paragraph("Backups run.")))
        for _ in range(2):
            self.killed_at("/pages/1?body-format=atlas_doc_format")
        self.assertEqual(len(self.site.failing()), 2)
        self.site.add("2", doc(paragraph("Backups.")))
        self.site.broken = {"2"}
        self.site.pages["1"]["status"] = "trashed"
        self.site.unlisted = {"1"}
        self.run_job(status=1)
        self.assertEqual(self.site.failing(), [])

    # Source: the same alerts: owed work is alerted only while it is owed.
    def test_an_alert_for_work_that_is_done_or_gone_does_not_come_back_while_a_page_cannot_be_read(self):
        history = key("1", "", "history not read before a run's deadline")
        for name, gone, sent, then in (("read", False, True, "2 unreadable"),
                                       ("read, unsent", False, False, "2 unreadable"),
                                       ("gone, unsent", True, False, "2 unreadable"),
                                       ("read, unsent, no start", False, False, "cannot start")):
            with self.subTest(name):
                self.setUp()
                self.site.add("1", doc(paragraph("Backups.")))
                self.run_job()
                for text in ("Backups run nightly.", "Backups."):
                    self.site.edit("1", doc(paragraph(text)))
                for _ in range(2):
                    self.killed_at("/pages/1/versions?limit=50")
                self.assertEqual(self.site.failing(), [history])
                if gone:
                    self.site.pages["1"]["status"] = "trashed"
                    self.site.unlisted = {"1"}
                if not sent:
                    with mock.patch.object(docs_watch.Watch, "send", return_value=False), \
                            contextlib.redirect_stdout(io.StringIO()):
                        docs_watch.main(self.environment())
                self.site.add("2", doc(paragraph("Backups.")))
                if then == "cannot start":
                    self.site.drops = {("GET", "/user/current"): ["unanswered"] * 3}
                    self.run_job(status=1)
                else:
                    self.site.broken = {"2"}
                    self.run_job(status=1)
                self.assertEqual(self.site.failing(), [])
            self.doCleanups()

    # Source: the same.
    def test_a_hidden_page_read_at_last_loses_its_deadline_alert_though_another_page_cannot_be_read(self):
        self.site.add("1", doc(paragraph("Backups.")))
        self.run_job()
        self.site.edit("1", doc(paragraph(ADDRESS)))
        self.run_job()
        self.site.edit("1", doc(paragraph(f"{ADDRESS} still.")))
        for _ in range(2):
            self.killed_at("/pages/1?body-format=atlas_doc_format")
        finding = key("1", 3, "internal address in body")
        self.assertIn(key("1", 3, "not read before a run's deadline"), self.site.failing())
        self.site.add("2", doc(paragraph("Backups.")))
        self.site.broken = {"2"}
        self.run_job(status=1)
        self.assertEqual(self.site.failing(), [finding])

    # Source: the same.
    def test_a_deadline_alert_whose_clear_was_lost_stays_away_though_its_hidden_page_cannot_be_read(self):
        self.site.add("1", doc(paragraph("Backups.")))
        self.run_job()
        self.site.edit("1", doc(paragraph(ADDRESS)))
        self.run_job()
        self.site.edit("1", doc(paragraph(f"{ADDRESS} still.")))
        for _ in range(2):
            self.killed_at("/pages/1?body-format=atlas_doc_format")
        self.assertIn(key("1", 3, "not read before a run's deadline"), self.site.failing())
        with mock.patch.object(docs_watch.Watch, "send", return_value=False), contextlib.redirect_stdout(io.StringIO()):
            docs_watch.main(self.environment())
        # The clear sent before anything is read is lost too, which leaves it to the end of the run.
        self.site.broken = {"1"}
        send, lost = docs_watch.Watch.send, iter([True])
        with mock.patch.object(docs_watch.Watch, "send", autospec=True,
                               side_effect=lambda *call: not next(lost, False) and send(*call)):
            self.run_job(status=1)
        self.assertEqual(self.site.failing(), [key("1", 2, "internal address in body")])

    # Source: the runbook's hour for the finding on a replaced version.
    def test_the_finding_on_a_replaced_version_ends_after_its_hour_whatever_cannot_be_read(self):
        for page in ("1", "2"):
            self.site.add(page, doc(paragraph("Backups.")))
        self.run_job()
        for text in (ADDRESS, "Backups."):
            self.site.edit("1", doc(paragraph(text)))
        self.site.edit("2", doc(paragraph(ADDRESS)))
        self.run_job()
        replaced, hidden = key("1", 2, "internal address in body"), key("2", 2, "internal address in body")
        self.assertEqual(self.site.failing(), [replaced, hidden])
        with mock.patch.object(docs_watch, "REPLACED_ALERT_SECONDS", 0):
            self.site.drops = {("GET", "/user/current"): ["unanswered"] * 3}
            self.run_job(status=1)
        self.assertEqual(self.site.failing(), [hidden])

    # Source: the project's rule that an alert never holds a value: what a listing says is checked before it is kept.
    def test_what_a_listing_says_reaches_no_alert_unless_it_is_an_id_a_type_or_a_number(self):
        for part, content_id, change in (("id", f"7 {WORD}", {}), ("type", "7", {"kind": WORD}),
                                         ("version", "7", {"version": WORD})):
            with self.subTest(part):
                self.setUp()
                self.site.add_other(content_id, "whiteboard").update(change)
                # The second run is the one that would send what the first kept. Both stop as soon as the item is
                # taken up, before anything about it is refused.
                for _ in range(2):
                    with mock.patch.object(docs_watch.Watch, "other", side_effect=Stopped()), \
                            mock.patch.object(docs_watch.Watch, "error", side_effect=Stopped()), \
                            contextlib.redirect_stdout(io.StringIO()), self.assertRaises(Stopped):
                        docs_watch.main(self.environment())
                self.run_job(status=1)
                for held in ("\n".join(self.site.metrics), self.output,
                             pathlib.Path(self.environment()["STATE_FILE"]).read_text()):
                    self.assertNotIn(WORD, held)
            self.doCleanups()

    def test_a_comment_or_attachment_that_fails_is_named_with_its_own_version(self):
        self.site.add("1", doc(paragraph("Backups.")))
        comment = {"id": "7", "parent": None, "surface": "footer-comments", "document": doc(paragraph(ADDRESS)),
                   "version": 2}
        self.site.pages["1"]["comments"] = [comment]
        self.site.pages["1"]["files"] = [{"id": "att5", "title": f"{WORD}.txt", "fileId": "f-5",
                                          "version": {"number": 4}, "content": b"ok"}]
        self.run_job()
        first = key("1", 2, "internal address in comment 7", "comment 7")
        attached = [name for name in self.site.failing() if 'item="attachment att5",version="4"' in name]
        self.assertIn(first, self.site.failing())
        # One for its name, read before the download, and one for the file nobody has accepted.
        self.assertEqual(len(attached), 2)
        comment["version"] = 3
        self.run_job()
        self.assertIn(key("1", 3, "internal address in comment 7", "comment 7"), self.site.failing())
        self.assertEqual(self.site.series()[first], 0)

    def test_a_page_moved_after_it_was_listed_gets_no_new_viewing_settings(self):
        for space in ("300", None):
            with self.subTest(space=space):
                self.setUp()
                self.site.add("1", doc(paragraph(ADDRESS)))
                self.site.once_after("/wiki/api/v2/spaces/100/pages",
                                     lambda: self.site.pages["1"].update(space=space))
                self.run_job(status=1)
                self.assertEqual([r for r in self.site.requests if r[0] in ("PUT", "DELETE")], [])
            self.doCleanups()

    def writes(self):
        return [(method, path) for method, path, _, _ in self.site.requests if method in ("PUT", "DELETE")]

    def test_a_page_moved_between_two_writes_gets_no_further_one_and_keeps_its_settings(self):
        permissions, state = "/wiki/api/v2/pages/1/permissions", "/wiki/api/v2/pages/1/restriction-state"
        cases = [("hiding", [("PUT", permissions)]), ("giving back", [("PUT", state)]),
                 # The earlier settings here hold no grants, which are given back by removing them all.
                 ("given back", [("PUT", state), ("DELETE", permissions)])]
        for doing, written in cases:
            with self.subTest(doing):
                self.setUp()
                self.site.add("1", doc(paragraph(ADDRESS)))
                if doing != "hiding":
                    self.run_job()
                    self.site.edit("1", doc(paragraph("Backups.")))
                before = len(self.writes())
                method, path = written[-1]
                self.site.once_after(path, lambda: self.site.pages["1"].update(space="300"), method=method)
                self.run_job(status=1)
                self.assertEqual(self.writes()[before:], written)
                self.assertIn("1", json.loads(self.state.read_text())["hidden"])
            self.doCleanups()

    def test_what_the_listing_shows_fails_though_the_content_cannot_be_read(self):
        with self.subTest("a title, with a body that cannot be parsed"):
            self.site.add("1", {"type": "broken"}, title=f"{WORD}'s notes")
            self.run_job(status=1)
            self.assertEqual(self.site.failing(), [key("1", 1, "private word in title")])
            self.assertFalse(self.site.can_view("1", FRIEND))
        self.doCleanups()

        with self.subTest("a comment's selected words, with a comment that cannot be parsed"):
            self.setUp()
            self.commented({"id": "7", "parent": None, "surface": "inline-comments", "document": {"type": "broken"},
                            "selected": WORD})
            self.run_job(status=1)
            self.assertEqual(self.site.failing(), [key("1", 1, "private word in comment 7", "comment 7")])
        self.doCleanups()

        file = {"id": "att5", "title": "notes.txt", "comment": ADDRESS, "fileId": "f-5", "content": b"ok"}
        cases = [("a description, stopped at its download", {**file, "version": {"number": 1}}, 1),
                 ("a replaced version's, stopped at its download",
                  {**file, "comment": "", "version": {"number": 2}, "history": {1: {**file}}}, 1)]
        for name, attached, number in cases:
            with self.subTest(name):
                self.setUp()
                self.site.add("1", doc(paragraph("Backups.")))
                self.site.pages["1"]["files"] = [attached]
                self.killed_at(f"/att5/download?version={number}")
                self.assertIn(key("1", number, "internal address in attachment att5", "attachment att5"),
                              self.site.failing())
            self.doCleanups()

    def test_an_old_removal_line_is_void_though_the_run_stops_after_hiding_the_page_again(self):
        self.site.add("1", doc(paragraph(ADDRESS)))
        self.run_job()
        self.site.pages["1"]["space"] = "300"
        self.site.accepted = ["gone@1"]
        self.run_job()
        self.site.pages["1"].update(space="100", state="OPEN", grants=[])
        self.site.add("2", doc(paragraph("Backups.")))
        self.killed_at("/pages/2?body-format=atlas_doc_format")
        self.assertFalse(self.site.can_view("1", FRIEND))
        self.site.pages["1"]["grants"] = [g for g in self.site.pages["1"]["grants"] if g["id"] != ME]
        self.run_job(status=1)
        self.assertIn("1", json.loads(self.state.read_text())["hidden"])

    def test_the_job_never_reopens_a_reviewed_whiteboard_or_database_on_what_the_search_says(self):
        for content_id, kind in (("3", "whiteboard"), ("4", "database")):
            self.site.add_other(content_id, kind)
        self.run_job()
        self.site.accepted = [self.review_key("3"), self.review_key("4")]
        # The owner edits both, and neither the search, the number nor the title shows it yet.
        writes = [r for r in self.site.requests if r[0] in ("PUT", "DELETE")]
        self.run_job()
        self.assertEqual([r for r in self.site.requests if r[0] in ("PUT", "DELETE")], writes)
        for content_id in ("3", "4"):
            self.assertFalse(self.site.can_view(content_id, FRIEND))

    def cut_short(self):
        """A fixed page whose restore was killed once viewing was wide."""
        self.site.add("1", doc(paragraph(ADDRESS)))
        self.run_job()
        self.site.edit("1", doc(paragraph("Backups.")))
        real = docs_watch.Watch.set_grants

        def set_grants(watch, *args, **kwargs):
            real(watch, *args, **kwargs)
            if kwargs.get("lock_out"):
                raise Stopped()

        with mock.patch.object(docs_watch.Watch, "set_grants", set_grants), self.assertRaises(Stopped):
            with contextlib.redirect_stdout(io.StringIO()):
                docs_watch.main(self.environment())
        self.assertTrue(self.site.can_view("1", FRIEND))

    def test_an_edit_that_lands_while_viewing_is_widened_hides_the_page_again(self):
        for method, path in (("PUT", "restriction-state"), ("DELETE", "permissions")):
            with self.subTest(after=path):
                self.site.add("1", doc(paragraph(ADDRESS)))
                self.run_job()
                self.site.edit("1", doc(paragraph("Backups.")))
                self.site.once_after(f"/wiki/api/v2/pages/1/{path}",
                                     lambda: self.site.edit("1", doc(paragraph(ADDRESS))), method)
                self.run_job()
                self.assertFalse(self.site.can_view("1", FRIEND))
                self.site.edit("1", doc(paragraph("Backups.")))
                self.run_job()
                self.assertEqual(self.site.settings("1"), ("OPEN", []))

    def test_a_large_file_is_still_checked_by_its_description_once_accepted(self):
        self.site.add("1", doc(paragraph("Backups.")))
        self.site.pages["1"]["files"] = [{"id": "att5", "title": "video.mov", "fileId": "f-5", "version": {"number": 1},
                                          "content": b"0" * 2000}]
        self.site.accepted = ["large@att5-1"]
        with mock.patch.object(docs_watch, "MAX_FILE_BYTES", 1000):
            self.run_job()
            # A description can change without a new version of the file.
            self.site.pages["1"]["files"][0]["comment"] = f"from {ADDRESS}"
            self.run_job()
        self.assertFalse(self.site.can_view("1", FRIEND))
        self.assertEqual(self.site.failing(), [key("1", 1, "internal address in attachment att5", "attachment att5")])

    def test_a_comment_or_attachment_version_replaced_between_runs_is_reported(self):
        self.site.add("1", doc(paragraph("Backups.")))
        self.run_job()
        page = self.site.pages["1"]
        page["comments"] = [{"id": "7", "parent": None, "surface": "footer-comments", "version": 3,
                             "document": doc(paragraph("Done.")),
                             "history": {1: doc(paragraph("Asked.")), 2: doc(paragraph(f"Ask {WORD}."))}}]
        content = b"nothing here"
        self.site.accepted = [f"file@{hashlib.sha256(content).hexdigest()[:16]}"]
        page["files"] = [{"id": "att5", "title": "notes.txt", "fileId": "f-5", "version": {"number": 2},
                          "content": content, "history": {1: {"content": f"see {ADDRESS}".encode()}}}]
        self.run_job()
        self.assertTrue(self.site.can_view("1", FRIEND))
        found = self.site.failing()
        self.assertEqual(len(found), 2, found)
        self.assertIn(key("1", 2, "private word in comment 7", "comment 7"), found)
        self.assertEqual(len([one for one in found if 'item="attachment att5",version="1"' in one]), 1, found)

    def test_both_findings_of_one_replaced_attachment_version_are_reported(self):
        # An alert names the kind of finding: a file too large to read must not stand in for its description.
        self.site.add("1", doc(paragraph("Backups.")))
        self.run_job()
        content = b"ok"
        self.site.accepted = [f"file@{hashlib.sha256(content).hexdigest()[:16]}"]
        self.site.pages["1"]["files"] = [{"id": "att5", "title": "video.mov", "fileId": "f-5", "version": {"number": 2},
                                          "content": content,
                                          "history": {1: {"comment": f"from {ADDRESS}", "content": b"0" * 2000}}}]
        with mock.patch.object(docs_watch, "MAX_FILE_BYTES", 1000):
            self.run_job()
        self.assertEqual(self.site.failing(), [
            key("1", 1, "file too large to read (key large@att5-1) in attachment att5", "attachment att5"),
            key("1", 1, "internal address in attachment att5", "attachment att5")])

    def test_a_title_replaced_after_it_was_listed_closes_nothing(self):
        # The chosen rule reopens a page on what it holds now, so a superseded title must not close it.
        self.site.add("1", doc(paragraph("Backups.")), title=f"At {ADDRESS}")
        self.site.add_other("2", "folder", title=f"At {ADDRESS}")
        self.site.once_after("/wiki/api/v2/spaces/100/pages",
                             lambda: self.site.edit("1", doc(paragraph("Backups."))))
        self.site.once_after("/wiki/rest/api/search", lambda: self.site.others["2"].update(title="Network"))
        self.run_job()
        self.assertEqual([r for r in self.site.requests if r[0] in ("PUT", "DELETE")], [])
        # It was still published, so it is alerted, at the revision that held it.
        self.assertEqual(self.site.failing(), [key("1", 1, "internal address in title"),
                                               key("2", 1, "internal address in title", "folder")])

    def test_an_accepted_whiteboard_key_does_not_stand_for_a_newer_revision_its_own_read_shows(self):
        # A review covers the edit people will see, not the one a lagging search still describes.
        def listed_then_renamed():
            self.site.add_other("3", "whiteboard", title=f"At {ADDRESS}")
            self.site.once_after("/wiki/rest/api/search",
                                 lambda: self.site.others["3"].update(title="Network", version=2))

        self.site.add_other("3", "whiteboard", title=f"At {ADDRESS}")
        self.run_job()
        reviewed = self.site.failing()[0].split("(key ")[1].split(")")[0]
        self.doCleanups()
        self.setUp()
        listed_then_renamed()
        self.site.accepted = [reviewed]
        self.run_job()
        self.assertFalse(self.site.can_view("3", FRIEND))

    def test_a_review_made_once_the_search_catches_up_is_not_undone(self):
        # The chosen manual review is of an edit, so the search catching up on that edit must not hide it again.
        board = self.site.add_other("3", "whiteboard", title=f"At {ADDRESS}")
        earlier = {"state": board["state"], "grants": board["grants"]}
        self.site.once_after("/wiki/rest/api/search", lambda: board.update(title="Network", version=2,
                                                                           modified="2026-12-29T11:00:00Z"))
        self.run_job()
        self.assertEqual([one for one in self.site.failing() if "(key " in one and 'version="2"' in one], [],
                         "a key from a search that is behind would change when it catches up")
        self.run_job()
        current = [one for one in self.site.failing() if "(key " in one and 'version="2"' in one]
        self.site.accepted = [current[0].split("(key ")[1].split(")")[0]]
        self.run_job()
        board.update(copy.deepcopy(earlier))
        self.run_job()
        self.run_job()
        self.assertTrue(self.site.can_view("3", FRIEND))

    def test_a_listed_title_that_cannot_be_read_again_still_closes(self):
        # Fail closed: an outside reader must not see a title only because reading it again failed.
        self.site.add("1", doc(paragraph("Backups.")), title=f"At {ADDRESS}")
        self.site.add_other("2", "folder", title=f"At {ADDRESS}")
        self.site.unreadable = {"1", "2"}
        # Only that one read of each fails, so the job can still see where it is writing.
        for content_id, path in (("1", "pages/1"), ("2", "folders/2")):
            self.site.once_after(f"/wiki/api/v2/{path}", lambda one=content_id: self.site.unreadable.discard(one))
        self.run_job(status=1)
        self.assertFalse(self.site.can_view("1", FRIEND))
        self.assertFalse(self.site.can_view("2", FRIEND))

    def test_a_page_that_leaves_the_jobs_sight_fails_the_run_until_it_is_accounted_for(self):
        self.site.add("1", doc(paragraph("Backups.")))
        self.site.add("2", doc(paragraph("Backups.")))
        self.run_job()
        # Restricted to people other than the job, who may include a reader from outside.
        self.site.pages["1"].update(state="VIEW_RESTRICTED",
                                    grants=[{"operation": "read", "type": "user", "id": FRIEND}])
        self.run_job(status=1)
        self.assertIn("page 1 was read before and is no longer listed", self.output)
        self.run_job(status=1)

        self.site.pages["1"].update(state="OPEN", grants=[])
        self.site.pages["2"]["status"] = "trashed"
        self.run_job()
        self.assertEqual(sorted(json.loads(self.state.read_text())["items"]), ["1"])

    def test_a_run_stopped_at_its_deadline_keeps_what_it_read(self):
        self.site.add("1", doc(paragraph("Backups.")))
        self.site.add("2", doc(paragraph("Backups.")))
        real = docs_watch.Confluence.call

        def call(api, what, method, path, body=None, raw=False):
            if path.startswith("/wiki/api/v2/pages/2"):
                raise Stopped()
            return real(api, what, method, path, body, raw)

        with mock.patch.object(docs_watch.Confluence, "call", call), self.assertRaises(Stopped):
            with contextlib.redirect_stdout(io.StringIO()):
                docs_watch.main(self.environment())
        self.assertEqual(list(json.loads(self.state.read_text())["items"]), ["1"])

    def test_confirmed_removed_content_is_forgotten(self):
        self.site.add("1", doc(paragraph(ADDRESS)))
        self.run_job()
        del self.site.pages["1"]
        self.run_job(status=1)
        self.site.accepted = ["gone@1"]
        self.run_job()
        self.assertEqual(self.site.failing(), [])

    def test_a_version_published_while_the_run_reads_does_not_hide_the_one_before_it(self):
        self.site.add("1", doc(paragraph("Backups.")))
        self.run_job()
        self.site.edit("1", doc(paragraph(ADDRESS)))
        self.site.once_after("/wiki/api/v2/spaces/100/pages", lambda: self.site.edit("1", doc(paragraph("Backups."))))
        self.run_job()
        self.assertEqual(self.site.failing(), [key("1", 2, "internal address in body")])

    def test_an_edit_that_lands_while_a_fixed_page_is_read_keeps_it_hidden(self):
        self.site.add("1", doc(paragraph(ADDRESS)))
        self.run_job()
        self.site.edit("1", doc(paragraph("Backups.")))
        self.site.once_after("/wiki/api/v2/pages/1", lambda: self.site.edit("1", doc(paragraph(ADDRESS))))
        writes = [r for r in self.site.requests if r[0] in ("PUT", "DELETE")]
        self.run_job()
        self.assertFalse(self.site.can_view("1", FRIEND))
        # Viewing is never widened, not even to be narrowed again.
        self.assertEqual([r for r in self.site.requests if r[0] in ("PUT", "DELETE")], writes)

    def test_a_deleted_version_does_not_stop_the_later_ones_or_the_restore(self):
        self.site.add("1", doc(paragraph(ADDRESS)))
        self.run_job()
        for text in ("Draft.", f"Ask {WORD}.", "Backups."):
            self.site.edit("1", doc(paragraph(text)))
        self.site.deleted_versions = {("1", 2)}
        self.run_job()
        self.assertTrue(self.site.can_view("1", FRIEND))
        self.assertEqual(self.site.failing(), [key("1", 3, "private word in body")])

    def test_a_finding_is_sent_before_the_next_page_is_read(self):
        self.site.add("1", doc(paragraph(ADDRESS)))
        self.site.add("2", doc(paragraph("Backups.")))
        self.run_job()
        order = [role if role == "metrics" else path for _, path, role, _ in self.site.requests]
        self.assertLess(order.index("metrics"), order.index("/wiki/api/v2/pages/2"))

    def test_a_file_too_large_to_read_is_reported_and_the_other_pages_are_still_checked(self):
        self.site.add("1", doc(paragraph("Backups.")))
        self.site.add("2", doc(paragraph(ADDRESS)))
        self.site.pages["1"]["files"] = [{"id": "att5", "title": "video.mov", "fileId": "f-5", "version": {"number": 1},
                                          "content": b"0" * 2000}]
        with mock.patch.object(docs_watch, "MAX_FILE_BYTES", 1000):
            self.run_job()
            self.assertFalse(self.site.can_view("2", FRIEND))
            self.assertEqual(self.review_key("1"), "large@att5-1")
            self.site.accepted = ["large@att5-1"]
            self.run_job()
        self.assertTrue(self.site.can_view("1", FRIEND))

    def test_an_office_file_that_unpacks_too_large_is_not_unpacked(self):
        packed = io.BytesIO()
        with zipfile.ZipFile(packed, "w", zipfile.ZIP_DEFLATED) as archive:
            archive.writestr("word/document.xml", f"<w:t>{ADDRESS}</w:t>" + " " * 5000)
        self.site.add("1", doc(paragraph("Backups.")))
        self.site.pages["1"]["files"] = [{"id": "att5", "title": "a.docx", "fileId": "f-5", "version": {"number": 1},
                                          "content": packed.getvalue()}]
        with mock.patch.object(docs_watch.docs_rules, "MAX_UNPACKED_BYTES", 1000):
            self.run_job()
        self.assertFalse(self.site.can_view("1", FRIEND))
        self.assertTrue(self.site.failing()[0].count("file not accepted"), self.site.failing())
        self.assertNotIn("internal address", self.site.failing()[0])

    def test_a_page_that_cannot_be_read_fails_the_run_and_the_others_are_still_checked(self):
        self.site.add("1", doc(paragraph("Backups.")))
        self.site.add("2", doc(paragraph(ADDRESS)))
        self.site.broken = {"1"}
        self.run_job(status=1)
        self.assertIn("NOT CHECKED: page 1", self.output)
        self.assertFalse(self.site.can_view("2", FRIEND))
        self.site.broken = set()
        self.run_job()

    # Source: HOO-1530. One dropped connection failed a live run, and one failed run alerts a phone.
    def test_a_read_whose_connection_drops_once_is_read_again(self):
        self.site.add("1", doc(paragraph("Backups.")))
        self.site.pages["1"]["files"] = [{"id": "att5", "title": "notes.txt", "fileId": "f-5",
                                          "version": {"number": 1}, "content": b"Backups run nightly."}]
        self.run_job()
        for way, ending in (("unanswered", "/pages/1"), ("half", "/pages/1"), ("half", "/download")):
            with self.subTest(way=way, ending=ending):
                self.read_every_page_again()
                undropped = self.site.sent("GET", ending)
                self.read_every_page_again({("GET", ending): [way]})
                self.assertGreater(self.site.sent("GET", ending), undropped)

    def read_every_page_again(self, drops=None):
        self.site.requests.clear()
        self.site.words.append(f"word-{len(self.site.words)}")  # A new private word reads every page again.
        self.site.drops = drops or {}
        self.run_job()

    def test_a_read_that_keeps_dropping_fails_the_run(self):
        self.site.add("1", doc(paragraph("Backups.")))
        self.site.add("2", doc(paragraph(ADDRESS)))
        self.site.drops = {("GET", "/pages/1"): ["unanswered"] * 3}
        self.run_job(status=1)
        self.assertIn("NOT CHECKED: page 1", self.output)
        # One more try and no third: each adds up to the timeout to a run with a deadline.
        self.assertEqual(self.site.sent("GET", "/pages/1"), 2)
        self.assertFalse(self.site.can_view("2", FRIEND))

    def test_a_write_whose_connection_drops_is_not_sent_again(self):
        api = docs_watch.Confluence(self.environment()["API_BASE"], EMAIL, TOKEN)
        for method in ("PUT", "DELETE", "POST"):
            with self.subTest(method):
                self.site.requests.clear()
                self.site.drops = {(method, "/restriction-state"): ["unanswered"]}
                with self.assertRaises(docs_watch.Unchecked):
                    api.call("the write", method, "/wiki/api/v2/pages/1/restriction-state", {})
                self.assertEqual(self.site.sent(method, "/restriction-state"), 1)

    def test_a_read_answered_with_what_is_not_http_is_not_sent_again(self):
        self.site.add("1", doc(paragraph("Backups.")))
        self.site.drops = {("GET", "/pages/1"): ["garbled"]}
        self.run_job(status=1)
        self.assertEqual(self.site.sent("GET", "/pages/1"), 1)

    def test_a_read_that_cannot_connect_is_tried_again(self):
        with socket.socket() as unused:
            unused.bind(("127.0.0.1", 0))
            # Bound and not listening, so every connection to it is refused.
            api = docs_watch.Confluence(f"http://127.0.0.1:{unused.getsockname()[1]}", EMAIL, TOKEN)
            with mock.patch.object(api.opener, "open", wraps=api.opener.open) as opened:
                with self.assertRaises(docs_watch.Unchecked):
                    api.get("the read", "/wiki/api/v2/pages/1")
        self.assertEqual(opened.call_count, 2)

    def test_a_read_refused_for_another_reason_is_not_sent_again(self):
        self.site.add("1", doc(paragraph("Backups.")))
        self.site.broken = {"1"}
        self.run_job(status=1)
        self.assertEqual(self.site.sent("GET", "/pages/1"), 1)

    # Source: one 429 failed a live run, and the owner chose to send a refused read once more after its wait.
    def test_a_read_refused_once_for_too_many_requests_is_sent_again_after_the_wait_confluence_names(self):
        self.site.add("1", doc(paragraph("Backups.")))
        self.site.limits = {("GET", "/pages/1/attachments"): ["7"]}
        self.run_job()
        self.assertEqual(self.clock.waits, [7])
        first, second = [at for path, at in self.site.arrivals if path.endswith("/pages/1/attachments")]
        self.assertEqual(second - first, 7)

    def test_a_read_refused_twice_for_too_many_requests_fails_the_run(self):
        self.site.add("1", doc(paragraph("Backups.")))
        self.site.add("2", doc(paragraph(ADDRESS)))
        self.site.limits = {("GET", "/pages/1/attachments"): ["1", "1", "1"]}
        self.run_job(status=1)
        self.assertIn("NOT CHECKED: page 1: the attachments of 1 failed with status 429", self.output)
        self.assertEqual(self.site.sent("GET", "/pages/1/attachments"), 2)
        self.assertFalse(self.site.can_view("2", FRIEND))
        self.assertNotIn("1", json.loads(self.state.read_text())["items"])

    def test_a_wait_that_is_missing_or_unreadable_is_short(self):
        self.site.add("1", doc(paragraph("Backups.")))
        for named in (None, "soon", "-3", "1.5", "Thu, 31 Dec 2026 18:08:45 GMT"):
            with self.subTest(named=named):
                self.clock.waits.clear()
                self.site.limits = {("GET", "/user/current"): [named]}
                self.run_job()
                self.assertEqual(self.clock.waits, [5])

    # The two refusals of that run came one second apart, on the attachments of two pages.
    def test_the_waits_of_several_refused_reads_add_up_to_no_more_than_the_runs_allowance(self):
        for named, waited, status in (("1", [1, 1], 0), ("31", [31], 1)):
            with self.subTest(named=named):
                self.setUp()
                for page in ("1", "2"):
                    self.site.add(page, doc(paragraph("Backups.")))
                self.site.limits = {("GET", f"/pages/{page}/attachments"): [named] for page in ("1", "2")}
                self.run_job(status=status)
                self.assertEqual(self.clock.waits, waited)

    def test_a_wait_that_would_run_into_the_runs_deadline_is_not_waited(self):
        self.site.add("1", doc(paragraph("Backups.")))

        def take_most_of_the_run():
            self.clock.now += 270  # Of 330 seconds, which leaves no room for the wait and a 60 second read.

        self.site.once_after("/wiki/api/v2/pages/1", take_most_of_the_run)
        self.site.limits = {("GET", "/pages/1/attachments"): ["7"]}
        self.run_job(status=1)
        self.assertEqual(self.clock.waits, [])
        self.assertEqual(self.site.sent("GET", "/pages/1/attachments"), 1)

    def test_a_job_that_started_late_or_by_hand_does_not_wait_past_its_deadline(self):
        self.site.add("1", doc(paragraph("Backups.")))
        for name in (f"docs-watch-{int(time.time()) // 60 - 5}", "docs-watch-manual", None):
            with self.subTest(name=name):
                self.site.limits = {("GET", "/user/current"): ["1"]}
                environment = {**self.environment(), "JOB_NAME": name}
                out = io.StringIO()
                with contextlib.redirect_stdout(out):
                    self.assertEqual(docs_watch.main(environment), 1)
                self.assertIn("status 429", out.getvalue())
                self.assertEqual(self.clock.waits, [])

    # The name of the Job of the run that failed, which started at 18:08 UTC on December 31.
    def test_the_time_left_is_counted_from_the_minute_in_the_jobs_name(self):
        self.clock.time = lambda: 1798740492.0  # 18:08:12 UTC
        self.assertEqual(docs_watch.seconds_left("docs-watch-29979008"), 318)
        self.assertEqual(docs_watch.seconds_left("docs-watch-29979009"), 0)  # A minute still to come.

    # Each byte arrives well inside the socket timeout, and the whole answer not inside the time kept for the read.
    @stops_reads
    def test_a_slow_answer_to_the_read_after_a_wait_is_given_up(self):
        path = "/wiki/rest/api/user/current"
        api = docs_watch.Confluence(self.environment()["API_BASE"], EMAIL, TOKEN, 330)
        self.site.limits, self.site.drips = {("GET", path): ["0"]}, {("GET", path): 0.2}
        with mock.patch.object(docs_watch, "READ_TIMEOUT_SECONDS", 1):
            began = time.monotonic()
            with self.assertRaises(docs_watch.Unchecked):
                api.get("the read", path)
        self.assertLess(time.monotonic() - began, 3)  # The whole answer takes over 5 seconds.
        self.assertTrue(api.refused)

    # A page a stopped run still owed, and the listing no longer holds: the job asks where it is, takes a refusal for
    # "unknown" and goes on.
    def test_a_read_that_stays_refused_fails_the_run_though_the_job_goes_on_without_it(self):
        self.state.write_text(json.dumps({"unfinished": {"7": [1, "page", "1"]}}))
        self.site.limits = {("GET", "/pages/7"): ["1", "1"]}
        self.run_job(status=1)
        self.assertEqual(self.site.sent("GET", "/pages/7"), 2)
        self.assertIn("Confluence refused a read with status 429", self.output)

    def test_a_read_is_not_sent_again_once_its_time_has_passed(self):
        path = "/wiki/rest/api/user/current"
        api = docs_watch.Confluence(self.environment()["API_BASE"], EMAIL, TOKEN, 330)
        self.clock.late = 61  # Of the 60 seconds kept for the read.
        self.site.limits = {("GET", path): ["0"]}
        with self.assertRaises(docs_watch.Unchecked):
            api.get("the read", path)
        self.assertEqual(self.site.sent("GET", path), 1)
        self.assertTrue(api.refused)

    @stops_reads
    def test_a_read_sent_again_near_its_cutoff_has_only_what_is_left(self):
        path = "/wiki/rest/api/user/current"
        api = docs_watch.Confluence(self.environment()["API_BASE"], EMAIL, TOKEN, 330)
        self.clock.late = 59  # One of the 60 seconds kept for the read is left.
        self.site.limits, self.site.drips = {("GET", path): ["0"]}, {("GET", path): 0.2}
        began = time.monotonic()
        with self.assertRaises(docs_watch.Unchecked):
            api.get("the read", path)
        self.assertLess(time.monotonic() - began, 3)  # The whole answer takes over 5 seconds.
        self.assertEqual(self.site.sent("GET", path), 2)

    # Confluence answers the download's second read, with the redirect to the file, after the cutoff.
    @stops_reads
    def test_a_download_stopped_at_its_cutoff_goes_no_further(self):
        path = "/wiki/rest/api/content/1/child/attachment/att5/download"
        self.site.add("1", doc(paragraph("Backups.")))
        self.site.pages["1"]["files"] = [{"id": "att5", "title": "notes.txt", "fileId": "f-5",
                                          "version": {"number": 1}, "content": b"Backups run nightly."}]
        api = docs_watch.Confluence(self.environment()["API_BASE"], EMAIL, TOKEN, 330)
        self.clock.late = 119  # One of the 120 seconds kept for a download is left.
        self.site.limits, self.site.delays = {("GET", path): ["0"]}, {("GET", path): 2}
        with self.assertRaises(docs_watch.Unchecked):
            api.call("the download", "GET", path + "?version=1", raw=True)
        time.sleep(2)  # Past the answer the read no longer waits for.
        self.assertEqual(self.site.hung_up, [path])  # Closed by the read, as this process still runs.
        self.assertEqual(self.site.sent("GET", "/download"), 2)  # Refused, then stopped: none at the media host.

    @stops_reads
    def test_a_read_sent_again_leaves_no_timer_behind(self):
        path = "/wiki/rest/api/user/current"
        api = docs_watch.Confluence(self.environment()["API_BASE"], EMAIL, TOKEN, 330)
        self.site.limits = {("GET", path): ["0"]}
        api.get("the read", path)
        self.assertEqual(signal.getitimer(signal.ITIMER_REAL), (0, 0))

    def test_an_answer_that_is_complete_only_after_the_cutoff_does_not_count(self):
        def read():
            self.clock.now += 2  # A second past the cutoff.
            return {}

        with self.assertRaises(TimeoutError):
            docs_watch.read_by(self.clock.now + 1, read)

    @stops_reads
    def test_nothing_is_sent_when_the_cutoff_passes_while_the_timer_is_set_up(self):
        set_timer, sent = signal.setitimer, []

        def stall(which, seconds):
            if seconds:
                self.clock.now += 2  # The time left is read, and the timer does not run yet.
            return set_timer(which, seconds)

        with mock.patch.object(signal, "setitimer", stall), self.assertRaises(TimeoutError):
            docs_watch.read_by(self.clock.now + 1, lambda: sent.append("read"))
        self.assertEqual(sent, [])

    @stops_reads
    def test_a_timer_that_fires_while_it_is_cleared_fails_the_read_as_usual(self):
        path = "/wiki/rest/api/user/current"
        api = docs_watch.Confluence(self.environment()["API_BASE"], EMAIL, TOKEN, 330)
        self.site.limits = {("GET", path): ["0"]}
        set_timer, fired, before = signal.setitimer, [], signal.getsignal(signal.SIGALRM)

        def fire_first(which, seconds):
            if not seconds and not fired:
                fired.append(True)
                signal.raise_signal(signal.SIGALRM)
            return set_timer(which, seconds)

        with mock.patch.object(signal, "setitimer", fire_first), self.assertRaises(docs_watch.Unchecked):
            api.get("the read", path)
        self.assertTrue(api.refused)
        self.assertEqual(signal.getitimer(signal.ITIMER_REAL), (0, 0))
        self.assertIs(signal.getsignal(signal.SIGALRM), before)

    def test_a_download_the_media_host_refuses_is_not_sent_again(self):
        self.site.add("1", doc(paragraph("Backups.")))
        self.site.pages["1"]["files"] = [{"id": "att5", "title": "notes.txt", "fileId": "f-5",
                                          "version": {"number": 1}, "content": b"Backups run nightly."}]
        self.site.media_limits = {("GET", "/download"): ["1"]}
        self.run_job(status=1)
        self.assertEqual(self.clock.waits, [])
        self.assertEqual(self.site.sent("GET", "/download"), 2)  # Once at Confluence and once at the media host.

    def test_the_run_is_as_long_as_the_cron_job_lets_it_be(self):
        manifest = (ROOT / "deployments/production/docs-watch/cronjob.yaml").read_text()
        self.assertEqual(docs_watch.RUN_SECONDS, int(re.search(r"activeDeadlineSeconds: (\d+)", manifest)[1]))

    def test_a_write_refused_for_too_many_requests_is_not_sent_again(self):
        api = docs_watch.Confluence(self.environment()["API_BASE"], EMAIL, TOKEN, 330)
        for method in ("PUT", "DELETE", "POST"):
            with self.subTest(method):
                self.site.requests.clear()
                self.site.limits = {(method, "/restriction-state"): ["1"]}
                with self.assertRaises(docs_watch.Unchecked):
                    api.call("the write", method, "/wiki/api/v2/pages/1/restriction-state", {})
                self.assertEqual(self.site.sent(method, "/restriction-state"), 1)
        self.assertEqual(self.clock.waits, [])

    def test_an_unreadable_word_list_fails_the_run_before_anything_is_changed(self):
        self.site.add("1", doc(paragraph(ADDRESS)))
        self.site.words = []
        self.run_job(status=1)
        self.assertIn("the private word list is not there", self.output)
        self.assertEqual(self.site.settings("1"), ("OPEN", []))

    def test_a_refused_token_fails_the_run(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            result = docs_watch.main({**self.environment(), "ATLASSIAN_API_TOKEN": "expired"})
        self.assertEqual(result, 1)
        self.assertIn("status 401", out.getvalue())


class NoFoundValue(Case):
    """Property check of one rule, on the real code: nothing the job prints, stores or sends holds a found value,
    wherever on a page it is and whether or not the run can read it. Cases are generated from a fixed seed.
    """

    SEED, CASES = 1393, 200

    def put(self, place, value):
        """A page "1" holding the value at the given place."""
        text, around = doc(paragraph("Ask", f" {value} ", "first.")), doc(paragraph("Backups."))
        link = doc({"type": "paragraph", "content": [{"type": "text", "text": "page", "marks": [
            {"type": "link", "attrs": {"href": f"https://example.org/?q={value}"}}]}]})
        comment = {"id": "7", "parent": None, "surface": "footer-comments", "document": text}
        inline = {"id": "7", "parent": None, "surface": "inline-comments", "document": around}
        attachment = {"id": "att5", "title": "notes.txt", "fileId": "f-5", "version": {"number": 1}, "content": b"ok"}
        if place.endswith(" title") and place != "title":
            self.site.add_other("1", place.split()[0], title=value)
            return
        page = {"title": around, "body": text, "link": link}.get(place, around)
        self.site.add("1", page, title=value if place == "title" else "Running the backups")
        stored = self.site.pages["1"]
        if place == "comment":
            stored["comments"] = [comment]
        if place == "reply":
            stored["comments"] = [inline, {**comment, "id": "8", "parent": "7", "surface": "inline-comments"}]
        if place == "selected text":
            stored["comments"] = [{**inline, "selected": value}]
        if place == "attachment name":
            stored["files"] = [{**attachment, "title": f"{value}.txt"}]
        if place == "attachment content":
            stored["files"] = [{**attachment, "content": f"see {value}".encode()}]
        if place == "body that cannot be parsed":
            stored["versions"] = [("Running the backups", {"type": "other", "text": value})]
        if place == "refused read":
            self.site.broken = {"1"}
            self.site.error = f"could not render {value}"
        if place == "replaced version":
            stored["versions"] = [("Running the backups", text), ("Running the backups", around)]

    def test_wherever_the_value_is(self):
        places = ("title", "body", "link", "comment", "reply", "selected text", "attachment name",
                  "attachment content", "body that cannot be parsed", "refused read", "replaced version",
                  "folder title", "whiteboard title", "database title", "embed title")
        generator = random.Random(self.SEED)
        for number in range(self.CASES):
            place, value = generator.choice(places), generator.choice((ADDRESS, WORD))
            with self.subTest(seed=self.SEED, case=number, place=place):
                self.setUp()
                if place == "replaced version":
                    self.state.write_text(json.dumps({"since": 0}))
                self.put(place, value)
                out = io.StringIO()
                with contextlib.redirect_stdout(out):
                    docs_watch.main(self.environment())
                self.output = out.getvalue()
                # The case reached the job: it found something or could not read it.
                self.assertRegex(self.output, "FAIL |NOT CHECKED")
                self.assert_no_value()
            self.doCleanups()


class Answers:
    """Stands in for the opener: each request gets the next of the planned answers, and is counted."""

    def __init__(self):
        self.planned, self.count = [], 0

    def open(self, request, timeout):
        self.count += 1
        way, named = self.planned.pop(0) if self.planned else ("answered", None)
        if way == "dropped":
            raise ConnectionResetError
        if way != "answered":
            headers = email.message.Message()
            if named is not None:
                headers["Retry-After"] = named
            raise urllib.error.HTTPError(request.full_url, way, "", headers, io.BytesIO())
        answer = io.BytesIO(b"{}")
        answer.length = 0
        return contextlib.nullcontext(answer)


class RefusedReads(unittest.TestCase):
    """Bounded check of three rules, on the real request code.

    A read is sent at most twice and a write once, whatever the first answer is, and a call whose last send was not
    answered fails. A read refused with 429 is sent again exactly when its wait fits both what is left of the run's waiting allowance and the time before the run's deadline.
    """

    # Source: the owner's choice to send a read refused with 429 once more after its wait.
    # Each answer, and whether a read that got it first is sent again while the run has time.
    ANSWERS = [(("answered", None), False), (("dropped", None), True), ((500, None), False), ((429, None), True),
               ((429, "0"), True), ((429, "60"), True), ((429, "61"), False), ((429, "9" * 5000), False)]

    def setUp(self):
        self.clock = Clock()
        patched = mock.patch.object(docs_watch, "time", self.clock)
        patched.start()
        self.addCleanup(patched.stop)

    def api(self, time_left=330):
        api = docs_watch.Confluence("http://confluence.invalid", EMAIL, TOKEN, time_left)
        api.opener = Answers()
        return api

    def test_every_method_and_pair_of_answers(self):
        for method, (first, resent), (second, _) in itertools.product(
                ("GET", "PUT", "POST", "DELETE"), self.ANSWERS, self.ANSWERS):
            with self.subTest(method=method, first=str(first)[:20], second=str(second)[:20]):
                api = self.api()
                api.opener.planned = [first, second, ("answered", None)]
                again = method == "GET" and resent
                last = second if again else first
                status = None
                try:
                    api.call("the call", method, "/x")
                    failed = False
                except docs_watch.Unchecked as error:
                    failed, status = True, getattr(error, "status", None)
                self.assertEqual(failed, last[0] != "answered")
                self.assertEqual(api.opener.count, 2 if again else 1)
                if last[0] == 429:
                    self.assertEqual(status, 429)

    # Seconds left when the run starts, whether the read is a download, the waits asked and the waits made.
    EXAMPLES = [(330, False, [60], [60]), (330, False, [61], []), (330, False, [31, 31], [31]),
                (330, False, [30, 30, 1], [30, 30]), (67, False, [7], [7]), (66, False, [7], []),
                (127, True, [7], [7]), (126, True, [7], []), (0, False, [0], []), (-30, False, [1], [])]

    def refused_reads(self, api, asked, raw=False):
        for wait in asked:
            sent, waited = api.opener.count, len(self.clock.waits)
            api.opener.planned = [(429, str(wait))]
            with contextlib.suppress(docs_watch.Unchecked):
                api.call("the read", "GET", "/x", raw=raw)
            # Sent again exactly when it was waited for.
            self.assertEqual(api.opener.count - sent, 1 + len(self.clock.waits) - waited)

    def test_the_waits_at_each_limit(self):
        for time_left, raw, asked, made in self.EXAMPLES:
            with self.subTest(time_left=time_left, raw=raw, asked=asked):
                self.clock.waits.clear()
                self.refused_reads(self.api(time_left), asked, raw)
                self.assertEqual(self.clock.waits, made)

    def test_every_run_of_up_to_four_refused_reads(self):
        for length, time_left, raw in itertools.product((1, 2, 3, 4), (0, 61, 90, 120, 150, 330), (False, True)):
            for asked in itertools.product((1, 30, 31, 60), repeat=length):
                with self.subTest(time_left=time_left, raw=raw, asked=asked):
                    api = self.api(time_left)
                    started = self.clock.now
                    self.clock.waits.clear()
                    self.refused_reads(api, asked, raw)
                    self.assertLessEqual(sum(self.clock.waits), 60)
                    if self.clock.waits:
                        # The last resend can take 60 seconds, a download's two requests 120.
                        self.assertLessEqual(self.clock.now - started + (120 if raw else 60), time_left)


class ViewingSettings(Case):
    """Bounded check of two rules, on the real code: every earlier viewing setting below, the job killed before or
    after any one of its writes to Confluence, and the page fixed or broken again before the next run.

    After any run that finishes, a page that fails cannot be opened by anyone but the owner and the job, and a page that
    passes has exactly the viewing settings it had before the job first hid it.
    """

    SETTINGS = [
        {"state": "OPEN", "grants": []},
        {"state": "OPEN", "grants": [{"operation": "read", "type": "group", "id": GROUP}]},
        {"state": "EDIT_RESTRICTED", "grants": [{"operation": "update", "type": "user", "id": OWNER},
                                                {"operation": "update", "type": "group", "id": GROUP}]},
        {"state": "VIEW_RESTRICTED", "grants": [{"operation": "update", "type": "user", "id": ME},
                                                {"operation": "read", "type": "user", "id": FRIEND}]},
        {"state": "VIEW_RESTRICTED", "grants": [{"operation": "update", "type": "user", "id": ME},
                                                {"operation": "update", "type": "user", "id": OWNER}]},
        {"state": "VIEW_RESTRICTED", "grants": [{"operation": "read", "type": "user", "id": ME},
                                                {"operation": "update", "type": "user", "id": OWNER}]},
    ]
    # Hiding and restoring each write twice. None is a run that is not killed.
    STOPS = [None, *itertools.product((1, 2), ("before", "after"))]

    def stopped_run(self, stop):
        """One run, killed at its given write."""
        if stop is None:
            return self.run_job()
        number, when = stop
        real, writes = docs_watch.Confluence.call, []

        def call(api, what, method, path, body=None, raw=False):
            if method == "GET":
                return real(api, what, method, path, body, raw)
            writes.append(path)
            if len(writes) == number and when == "before":
                raise Stopped()
            answer = real(api, what, method, path, body, raw)
            if len(writes) == number:
                raise Stopped()
            return answer

        docs_watch.Confluence.call = call
        try:
            with contextlib.redirect_stdout(io.StringIO()):
                with self.assertRaises(Stopped):
                    docs_watch.main(self.environment())
        finally:
            docs_watch.Confluence.call = real

    def assert_rules(self, fails, earlier):
        # A version replaced before a run saw it may alert too, which is not this rule: only the current one counts.
        current = f'page="1",item="page",version="{len(self.site.pages["1"]["versions"])}",'
        reported = [series for series in self.site.failing() if current in series]
        if fails:
            for user in (FRIEND, "anyone-else"):
                self.assertFalse(self.site.can_view("1", user))
            self.assertTrue(self.site.can_view("1", OWNER, groups=()) and self.site.can_view("1", ME, groups=()))
            self.assertEqual(len(reported), 1, self.site.failing())
        else:
            self.assertEqual(self.site.settings("1"), earlier)
            self.assertEqual(reported, [], self.site.failing())

    def test_every_setting_and_every_stop(self):
        good, bad = doc(paragraph("Backups.")), doc(paragraph(ADDRESS))
        cases = itertools.product(self.SETTINGS, self.STOPS, (True, False), self.STOPS, (True, False))
        count = 0
        for settings, hiding, fixed_early, restoring, broken_again in cases:
            count += 1
            with self.subTest(settings=settings["state"], grants=len(settings["grants"]), hiding=hiding,
                              fixed_early=fixed_early, restoring=restoring, broken_again=broken_again):
                self.setUp()
                self.site.add("1", good, settings=settings)
                earlier = self.site.settings("1")
                self.run_job()

                self.site.edit("1", bad)
                self.stopped_run(hiding)
                if not fixed_early:
                    self.run_job()
                    self.assert_rules(True, earlier)

                self.site.edit("1", good)
                self.stopped_run(restoring)
                if broken_again:
                    self.site.edit("1", bad)
                    self.run_job()
                    self.assert_rules(True, earlier)
                    self.site.edit("1", good)
                self.run_job()
                self.assert_rules(False, earlier)
            self.doCleanups()
        self.assertEqual(count, 600)


if __name__ == "__main__":
    unittest.main()
