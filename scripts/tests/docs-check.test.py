"""scripts/bin/docs-check.py, run as a crew runs it, over a stand-in `twg` that answers in the shapes the real one
does. Every value here is made up.

The intent is the owner's ask: no sensitive information is ever added to the Home Ops docs. Since a text approved for
a restricted space was published to the shared one, also theirs: a write whose page is not the approved one stops
before it is sent.
"""

import base64
import copy
import importlib.util
import io
import itertools
import json
import os
import pathlib
import random
import re
import shlex
import subprocess
import sys
import tempfile
import types
import unittest
import urllib.parse
import zipfile

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "packages/test-leftovers"))
import leftovers

leftovers.begin()
SCRIPT = ROOT / "scripts/bin/docs-check.py"

# Answers one call from the site file, and logs it. A call listed under `fail` misbehaves instead.
TWG = r'''#!/usr/bin/env python3
import base64, json, os, pathlib, re, sys

site = json.loads(pathlib.Path(os.environ["SITE"]).read_text())
args = sys.argv[1:]
log = pathlib.Path(os.environ["SITE"] + ".calls")
number = len(log.read_text().splitlines()) if log.exists() else 0
with log.open("a") as f:
    f.write(json.dumps(args) + "\n")

def option(name):
    return args[args.index(name) + 1] if name in args else None

code = 0

def answer(data):
    print(json.dumps({"apiVersion": "v2", "data": data}))
    sys.exit(code)

fail = site.get("fail")
if fail and fail[0] == number:
    # "status" is a call that prints a whole answer and still reports failure.
    if fail[1] == "status":
        print("Error: " + site.get("leak", ""), file=sys.stderr)
        code = 1
    if fail[1] == "garbage":
        print("<html>" + site.get("leak", ""))
        sys.exit(0)
    if fail[1] == "refused":
        answer({"ok": False, "error": site.get("leak", "")})
    if fail[1] == "shape":
        answer({"_links": {}})

pages = site["pages"]
SPACES = {"HOPRIVATE": "7340036", "HA": "7340033"}
if args[1:3] == ["space", "get"]:
    key = next(k for k, number in SPACES.items() if number == args[3])
    space = {"id": args[3], "key": key, "name": "Made up", "homepageId": "1"}
    answer({k: v for k, v in space.items() if k not in site.get("spaceLacks", [])})
if args[1:3] == ["content", "list"]:
    start = int(option("--cursor") or 0)
    # Without --content-type the listing holds pages only.
    found = [{"id": i, "title": p["title"], "type": "page"} for i, p in pages.items()
             if p["space"] == option("--space") and p.get("type", "page") == "page"]
    answer({"type": "page", "results": found[start:start + 1], "total": len(found),
            "nextCursor": str(start + 1) if start + 1 < len(found) else None})
if args[1:3] == ["content", "get"]:
    page = pages.get(args[3])
    if page is None:
        print("Error: Content not found", file=sys.stderr)
        sys.exit(1)
    kind = page.get("type", "page")
    if "--detail" not in args and "--format" not in args:
        found = {"id": args[3], "type": kind, "title": page["title"], "status": "current"}
        if "--include-metadata" in args:
            # `reads` changes what each such read of the page finds, in order; the last one stays.
            earlier = [json.loads(line) for line in log.read_text().splitlines()[:number]]
            reads = page.get("reads", [{}])
            now = reads[min(sum(call == args for call in earlier), len(reads) - 1)]
            found.update(spaceId=SPACES[now.get("space", page["space"])], summary={"excerpt": page["body"]},
                         metadata={"version": {"number": 4}})
            found.update({k: v for k, v in now.items() if k in ("id", "title")})
            found = {k: v for k, v in found.items() if k not in now.get("lacks", [])}
        answer(found)
    draft = "--draft" in args
    answer({"id": args[3], "type": kind, "title": page.get("draftTitle", page["title"]) if draft else page["title"],
            "status": "draft" if draft else "current", "snapshotToken": "v1",
            "body": {"format": option("--format"), "value": page.get("draft", page["body"]) if draft else page["body"],
                     **page.get("draftFlags" if draft else "flags", {})}})
if args[1:4] == ["content", "comments", "list"]:
    comments = [c for c in pages[option("--id")].get("comments", []) if c["commentType"] == option("--comment-type")]
    start = int(option("--cursor") or 0)
    data = {"ok": True, "comments": comments[start:start + 1]}
    if start + 1 < len(comments):
        data["nextCursor"] = str(start + 1)
    answer(data)
if args[1:4] == ["content", "comments", "get"]:
    for page in pages.values():
        for c in page.get("comments", []):
            if c["id"] == option("--comment-id"):
                answer({"ok": True, "comment": c})
if args[1:4] == ["content", "attachments", "list"]:
    start = int(option("--cursor") or 0)
    files = pages[option("--id")].get("attachments", [])
    data = {"_links": {}, "results": [{k: v for k, v in f.items() if k != "content"} for f in files[start:start + 1]]}
    if start + 1 < len(files):
        data["nextCursor"] = str(start + 1)
    answer(data)
if args[1:4] == ["content", "attachments", "download"]:
    for page in pages.values():
        for f in page.get("attachments", []):
            if f["id"] == option("--attachment-id"):
                pathlib.Path(option("--out")).write_bytes(base64.b64decode(f["content"]))
                answer({"ok": True})
if args[1:3] == ["content", "update"]:
    assert "-y" in args and option("--snapshot-token") == "v1"
    pages[args[3]]["body"] = pathlib.Path(option("--body-file")).read_text()
    pathlib.Path(os.environ["SITE"]).write_text(json.dumps(site))
    answer({"ok": True})
sys.exit(2)
'''

WORDS = ["example-family.net", "Quillfeather", "Marigold Hollow", "+1 (202) 555-0142", "pat@quillfeather.example"]


def code(lines):
    return f'<pre data-local-id="a1"><code>{chr(10).join(lines)}</code></pre>'


def paragraph(text):
    return f'<p data-local-id="43e6078b-52ba-376a-af08-02ec1425d917">{text}</p>'


def reply(number, text, parent="339247161", surface="footer"):
    return {"id": f"33875567{number}", "parentCommentId": parent, "commentType": surface,
            "body": {"format": "html", "value": paragraph(text)}}


def comment(text, surface="footer", replies=(), **extra):
    replies = [reply(n, r, surface=surface) for n, r in enumerate(replies)]
    return {"id": "339247161", "commentType": surface, "status": "current", "replyCount": len(replies),
            "repliesIncluded": True, "body": {"format": "html", "value": paragraph(text)}, "replies": replies, **extra}


def attachment(name, content, number=1):
    return {"id": f"att{number}", "fileId": f"file-{number}", "title": name, "status": "current",
            "content": base64.b64encode(content).decode()}


def docx(text):
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        # A word processor splits a value across runs.
        runs = "".join(f"<w:r><w:t>{part}</w:t></w:r>" for part in (text[:3], text[3:]))
        archive.writestr("word/document.xml", f"<w:document><w:p>{runs}</w:p></w:document>")
    return buffer.getvalue()


CLEAN = "".join([
    '<h2 data-local-id="3587d22f-6e6c-303a-8ab3-d38b5c60a59a">Running it</h2>',
    paragraph("Run <code>yarn nx deploy firstmate-vm</code> on windows-dev. The token is in the 1Password item "
              "<code>home-gateway</code>, field <code>ip</code>: <code>op://home-ops/home-gateway/ip</code>."),
    code(["password: op://home-ops/pbs/password", "secretName: grafana-admin-credentials", "token=$GITHUB_TOKEN",
          "uses: actions/checkout@v4.2.2", "git clone git@github.com:someone/thing.git",
          "image: ghcr.io/someone/app:1.2.3@sha256:" + "0123456789abcdef" * 4,
          "yarn nx g @ha/secrets:seal production --secret=control4-licenses", "guest CT 10023, ID 10042",
          "echo '-----BEGIN PRIVATE KEY-----'", "ProArt-X870E-CREATOR-WIFI-ASUS-1804.ZIP",
          "renew its token: PlayStation", "secret: grafana-admin", "password: !secret wifi_password",
          "password = self.password", "password: required",
          "psk: changed", 'password: "${WIFI_PASSWORD}"', "password: WIFI_PASSWORD", "The password is stored in 1Password.", "smb://&lt;NAS_USERNAME&gt;@&lt;NAS_HOST&gt;/&lt;NAS_SHARE&gt;", "nameserver 1.1.1.1", "listen 127.0.0.1:8080 and 0.0.0.0", "source ~/.env.local"]),
    paragraph('See <a href="https://github.com/fluxcd/flux2/releases/tag/v2.4.0">the release</a> of 2026-12-29, '
              "commit 2b177fdcf, build 1.29.3.4051, port 8123 on firstmate."),
])

# One made-up value of each kind the ask names, and the kind the check reports for it.
SENSITIVE = [
    ("internal address", "10.20.30.40"),
    ("internal address", "192.168.7.0/24"),
    ("internal address", "3c:22:fb:9a:01:7e"),
    ("internal domain", "printer.example-net.local"),
    ("internal domain", "firstmate.tail0000.ts.net"),
    ("internal domain", "Printer.Example-Net.LOCAL"),
    ("storage path", "/mnt/tank/media"),
    ("storage path", "/volume1/backups"),
    ("storage path", r"\\attic\photos"),
    ("storage path", "smb://attic/photos"),
    ("key", "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAAMadeUp"),
    ("key", "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMadeUpMadeUpMadeUp"),
    ("token", "ghp_" + "Ab3" * 12),
    ("token", "password: Tr0ub4dor&3"),
    ("token", "pwd=abc"),
    ("token", 'passphrase is "open sesame"'),
    ("token", "token=abcdefgh"),
    ("token", "psk=secret"),
    ("token", 'password: "required"'),
    ("token", 'password="CHANGE_ME"'),
    ("token", "password: 1Password1"),
    ("token", "password: my_pass_word1"),
    ("token", 'token: "$ecret1x"'),
    ("token", "api key: a1b2"),
    ("token", "Xk29LmQp84ZtRv61NsBy37HdWc50FgJa"),
    ("link with a password", "https://admin:hunter2hunter@cam.example.org/live"),
    ("link with a password", "https://files.example.org/s?token=9f8e7d6c5b4a"),
    ("sign-in code", "recovery code: 4F7K-9QXM-22LP"),
    ("sign-in code", "the alarm code is 4417"),
    ("email", "sam.rivers@mailbox.org"),
    ("phone number", "(202) 555-0199"),
    ("phone number", "+44 20 7946 0958"),
    ("phone number", "+442079460958"),
    ("street address", "742 Evergreen Terrace"),
    ("street address", "Springfield, OR 97477"),
]


def to(title="Backups", space="HA"):
    return ("100", "--destination", space, title)


def matches(title="Backups"):
    return f'DESTINATION MATCHES: page ID "100", title "{title}", space key "HA", version 4\n'


ACCEPTED_FILES = ("3", "--destination", "HOPRIVATE", "Docs check accepted files")


# Elsewhere the check refuses to save one, which test_no_copy_is_saved_where_access_cannot_be_checked covers.
SAVES_COPIES = unittest.skipUnless(sys.platform.startswith("linux"), "copies are saved only on Linux")


class Site(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = pathlib.Path(folder.name)
        twg = self.folder / "twg"
        twg.write_text(TWG)
        twg.chmod(0o755)
        self.site = {"pages": {
            "1": {"space": "HOPRIVATE", "title": "Home Ops Private Home", "body": paragraph("Private.")},
            "2": {"space": "HOPRIVATE", "title": "Docs check word list",
                  "body": paragraph("One per line.") + code(["# Own", *WORDS, "allow: quillfeather-codes"])},
            "3": {"space": "HOPRIVATE", "title": "Docs check accepted files", "body": code(["# none yet"])},
            "100": {"space": "HA", "title": "Backups", "body": CLEAN},
        }}

    @property
    def page(self):
        return self.site["pages"]["100"]

    def run_check(self, *args, send=()):
        """`send` is a write chained to the check with `&&`, as AGENTS.md has a crew send it."""
        path = self.folder / "site.json"
        path.write_text(json.dumps(self.site))
        calls = pathlib.Path(f"{path}.calls")
        calls.unlink(missing_ok=True)
        command = [sys.executable, str(SCRIPT), *args]
        if send:
            command = ["sh", "-c", f"{shlex.join(command)} && {shlex.join(send)}"]
        result = subprocess.run(
            command, capture_output=True, text=True, timeout=60,
            env={**os.environ, "PATH": f"{self.folder}{os.pathsep}{os.environ['PATH']}", "SITE": str(path)})
        self.site = json.loads(path.read_text())
        self.calls = [json.loads(line) for line in calls.read_text().splitlines()] if calls.exists() else []
        return result.returncode, result.stdout + result.stderr

    def assert_finds(self, kind, place, hidden, args=("100",)):
        status, output = self.run_check(*args)
        if "--destination" in args:
            # Each comparison repeats the title that the command was given, and shows nothing else of the page.
            self.assertEqual(output.count(matches(args[3])), 2, output)
            output = output.replace(matches(args[3]), "")
        self.assertEqual(status, 1, output)
        self.assertRegex(output, rf"(?m)^  {re.escape(kind)}[^:]*: {re.escape(place)}")
        self.assertNotIn(hidden, output)


class Finds(Site):
    def test_a_clean_page_passes(self):
        status, output = self.run_check("100")
        self.assertEqual(status, 0, output)
        self.assertEqual(output, "PASS page 100: nothing found in title, body, 0 comments and 0 attachments\n")

    def test_each_kind_of_value_fails_without_being_printed(self):
        for kind, value in SENSITIVE:
            with self.subTest(kind=kind, value=value):
                self.page["body"] = CLEAN + paragraph(f"Note {value.replace('&', '&amp;')} here.")
                self.assert_finds(kind, "body, section 1", value)

    def test_a_title_is_never_printed_even_when_nothing_in_it_matches(self):
        for title in ("Quillfeather laptop", "Grandma's hip surgery"):
            with self.subTest(title=title):
                self.page["title"] = title
                output = self.run_check("100")[1]
                self.assertIn("page 100", output)
                self.assertNotIn(title.split()[0], output)

    def test_an_unpublished_draft_is_read(self):
        self.page["draft"] = CLEAN + paragraph("10.20.30.40")
        self.assert_finds("internal address", "draft", "10.20.30.40")

    def test_comments_replies_later_pages_of_comments_and_selected_text_are_read(self):
        for comments in ([comment("10.20.30.40")], [comment("ok", replies=["fine", "10.20.30.40"])],
                         [comment("ok"), comment("10.20.30.40")], [comment("10.20.30.40", "inline")],
                         [comment("ok", "inline", inlineOriginalSelection="was 10.20.30.40")]):
            with self.subTest(comments=comments):
                self.page["comments"] = comments
                self.assert_finds("internal address", "comment", "10.20.30.40")

    def test_a_reply_that_was_not_returned_stops_the_check(self):
        direct, nested = reply(0, "direct"), reply(1, "nested", parent="338755670")
        cases = {
            "none": {**comment("ok"), "replyCount": 3},
            # Two entries for a count of two, but one of them answers a reply, or is the same one again.
            "a nested one in its place": {**comment("ok"), "replyCount": 2, "replies": [direct, nested]},
            "one listed twice": {**comment("ok"), "replyCount": 2, "replies": [direct, direct]},
            "one whose parent is missing": {**comment("ok"), "replyCount": 1, "replies": [direct, reply(1, "x", "77")]},
            "not said to be included": {**comment("ok"), "repliesIncluded": False},
        }
        for name, thread in cases.items():
            with self.subTest(name):
                self.page["comments"] = [thread]
                status, output = self.run_check("100")
                self.assertEqual(status, 2, output)
        self.page["comments"] = [{**comment("ok"), "replyCount": 1, "replies": [direct, nested]}]
        status, output = self.run_check("100")
        self.assertEqual(status, 0, output)

    def test_a_body_that_was_converted_with_loss_is_not_checked(self):
        flags = {"lossyConversion": True, "lostFeatures": ["extension"]}
        whole = copy.deepcopy(self.site)
        cases = {
            "page": lambda pages: pages["100"].update(flags=flags),
            "draft": lambda pages: pages["100"].update(draftFlags=flags),
            "word list": lambda pages: pages["2"].update(flags=flags),
            "accepted files": lambda pages: pages["3"].update(flags=flags),
            "body kept in a file": lambda pages: pages["100"].update(flags={"outputFile": "/nowhere/body.html"}),
            "comment": lambda pages: pages["100"].update(
                comments=[{**comment("ok"), "body": {"format": "html", "value": "<p>ok</p>", **flags}}]),
            "whiteboard": lambda pages: pages["100"].update(type="whiteboard", body="<svg></svg>", flags=flags),
        }
        for name, breaking in cases.items():
            with self.subTest(name):
                self.site = copy.deepcopy(whole)
                breaking(self.site["pages"])
                status, output = self.run_check("100")
                self.assertEqual(status, 2, output)
                self.assertIn("could not be read whole", output)

    def test_an_embedded_whiteboard_is_not_taken_as_read(self):
        self.page["body"] = '<div data-type="extension" data-extension-key="native-embed:whiteboard"></div>'
        self.assert_finds("embedded content is not read", "body", "whiteboard:")

    def test_a_letters_only_password_counts_where_the_statement_ends_at_it(self):
        for body in (paragraph("password: swordfish"), paragraph("Password: swordfish (guests)"),
                     paragraph("secret: swordfish, then restart"), code(["psk: swordfish", "ssid: guests"]),
                     "<table><tr><td>Password</td><td>swordfish</td></tr></table>"):
            with self.subTest(body=body):
                self.page["body"] = body
                self.assert_finds("token", "body", "swordfish")

    def test_a_value_typed_as_a_credential_fails_however_short_or_masked_it_looks(self):
        for line in ('password: "ab"', "password=q7", 'password: "***swordfish"', 'password: "...swordfish"',
                     "password: ...swordfish", 'token: "<id>swordfish"', 'password: "${PASS:-swordfish}"',
                     "password=$PASS-swordfish", 'if password == "swordfish"', 'password: "<x>\\"swordfish"',
                     'password: "$(echo swordfish)"', "password: \"{{ 'swordfish' }}\"", "password=correct.swordfish",
                     "password=SWORD_FISH", "password=/swordfish", "password: (swordfish)",
                     'password: "' + "*" * 80 + 'swordfish"',
                     r'password: \"swordfish\"', r'{\"password\": \"swordfish\"}'):
            with self.subTest(line=line):
                self.page["body"] = code([html_text(line)])
                self.assert_finds("token", "body", "swordfish")

    def test_a_complete_reference_in_a_credential_s_place_passes(self):
        lines = ['password: "op://home-ops/Some item/password"', "password=op://home-ops/item/password",
                 'password: "${PASS}"', "token: $TOKEN;", "password=$1", 'password: "{{ vault_password }}"',
                 "password: {{ lookup('env', 'PASS') }}", "token: ${{ secrets.TOKEN }}",
                 'password="$(op read op://home-ops/item/password)"', "password: <your password>",
                 "password: ***", 'token: "..."', "password: !secret wifi", 'password: ""',
                 "password: (kept in 1Password)", "password: [see the vault]", 'password = os.environ["HA_PASSWORD"]',
                 "token=get_token()", "password: config.password", "password=HA_DB_PASSWORD",
                 "password=/run/secrets/database", 'password="$(cat /run/secrets/database)"',
                 r'password: \"op://home-ops/item/password\"', r'{\"password\": \"${PASS}\"}', r'password: \"\"']
        self.page["body"] = code([html_text(line) for line in lines])
        status, output = self.run_check("100")
        self.assertEqual(status, 0, output)

    def test_content_shown_from_elsewhere_is_not_taken_as_read(self):
        core = 'data-extension-type="com.atlassian.confluence.macro.core"'
        for body in ('<div data-type="sync-block" data-resource-id="r1"></div>',
                     f'<div data-type="extension" data-extension-key="include" {core}></div>',
                     f'<div data-type="extension" data-extension-key="excerpt-include" {core}></div>',
                     *(f'<div data-type="extension" data-extension-key="children" {core} data-parameters="'
                       f'{html_text(json.dumps({"macroParams": {name: {"value": value}}}))}"></div>'
                       for name, value in (("page", "OTHER:Notes"), ("excerptType", "simple"),
                                           ("excerptType", "rich content"), ("excerpt", "true"), ("unknown", "x"),
                                           # An editor draft carries this and nothing says which page it selects.
                                           ("_parentId", "101"))),
                     '<div data-type="extension" data-extension-key="toc" data-extension-type="com.example.app"></div>'):
            with self.subTest(body=body):
                self.page["body"] = body
                self.assert_finds("embedded content is not read", "body", "excerpt-include:")
        # An index page as the editor writes it. The live check blocked such pages, so it must pass.
        own = html_text(json.dumps({"macroParams": {"all": {"value": "true"}, "depth": {"value": "0"},
                                                    "excerptType": {"value": "none"}}}))
        self.page["body"] = (f'<div data-type="extension" data-extension-key="toc" {core}></div>'
                             f'<div data-type="extension" data-extension-key="children" {core} data-parameters="{own}"></div>'
                             '<div data-type="bodied-sync-block" data-resource-id="r2"><p>kept here</p></div>')
        status, output = self.run_check("100")
        self.assertEqual(status, 0, output)
        # A draft may change a link-only setting of a list that is already published.
        def listed(depth):
            settings = html_text(json.dumps({"macroParams": {"depth": {"value": depth}}}))
            return (f'<div data-type="extension" data-extension-key="children" {core} data-local-id="a1" '
                    f'data-parameters="{settings}"></div>')

        self.page["body"], self.page["draft"] = listed("1"), listed("2")
        status, output = self.run_check("100")
        self.assertEqual(status, 0, output)

    def test_a_row_of_headings_is_not_a_label_and_its_value(self):
        self.page["body"] = "<table><tr><th>Secret</th><th>Purpose</th></tr></table>"
        self.assertEqual(self.run_check("100")[0], 0)

    def test_attachment_names_and_the_text_inside_files_are_read(self):
        for files, place in (([attachment("Quillfeather.pdf", b"%PDF\0")], "attachment att1, name"),
                             ([attachment("a.txt", b"host 10.20.30.40")], "attachment att1, content"),
                             ([attachment("a.png", b"\0"), attachment("b.docx", docx("10.20.30.40"), 2)],
                              "attachment att2, content")):
            with self.subTest(place=place):
                self.page["attachments"] = files
                status, output = self.run_check("100")
                self.assertEqual(status, 1, output)
                self.assertIn(place, output)

    def test_a_table_label_and_its_value_are_one_statement(self):
        self.page["body"] = "<table><tr><td>Password</td><td>Tr0ub4dor3</td></tr></table>"
        self.assert_finds("token", "body", "Tr0ub4dor3")

    def test_allowed_strings_pass_and_the_word_alone_does_not(self):
        self.page["body"] = paragraph('<a href="https://github.com/quillfeather-codes/home-ops">code</a>')
        self.assertEqual(self.run_check("100")[0], 0)
        self.page["body"] = paragraph("Quillfeather's laptop")
        self.assert_finds("private word", "body", "Quillfeather")

    def test_a_whiteboard_is_read(self):
        self.page.update(type="whiteboard", body='<svg><text>nas 10.20.30.40</text></svg>')
        status, output = self.run_check("100")
        self.assertIn("internal address: whiteboard", output)
        self.assertNotIn("10.20.30.40", output)
        # Its comments cannot be read, so even a clean one is not passed.
        self.page["body"] = "<svg><text>nas</text></svg>"
        status, output = self.run_check("100")
        self.assertEqual(status, 2, output)


class BeforePublishing(Site):
    def write(self, name, content):
        path = self.folder / name
        path.write_bytes(content if isinstance(content, bytes) else content.encode())
        return str(path)

    def test_new_text_is_read_before_it_is_saved(self):
        draft = self.write("new.html", CLEAN)
        self.assertEqual(self.run_check("--title", "Backups", "--body-file", draft)[0], 0)
        self.write("new.html", CLEAN + paragraph("10.20.30.40"))
        self.assert_finds("internal address", "new body", "10.20.30.40", ("--body-file", draft))
        self.assert_finds("private word", "new title", "Quillfeather", (*to(), "--title", "Quillfeather's"))

    def test_a_replacement_is_checked_in_place_of_what_it_removes(self):
        dirty = paragraph("10.20.30.40")
        self.page.update(title="Quillfeather", body=dirty, draft=dirty)
        clean = self.write("new.html", CLEAN)
        here = to("Quillfeather")
        replace = (*here, "--title", "Backups", "--body-file", clean)
        status, output = self.run_check(*replace)
        self.assertEqual(status, 0, output)
        # A new body leaves the title, and a new title or comment leaves the body.
        self.assert_finds("private word", "title", "Quillfeather", (*here, "--body-file", clean))
        self.assert_finds("internal address", "body", "10.20.30.40", (*here, "--title", "Backups"))
        self.assert_finds("internal address", "body", "10.20.30.40",
                          (*here, "--title", "Backups", "--comment-file", clean))
        self.page["comments"] = [comment("see 10.20.30.40")]
        self.assert_finds("internal address", "comment", "10.20.30.40", replace)
        self.page["comments"] = []
        self.page["attachments"] = [attachment("a.txt", b"10.20.30.40")]
        self.assert_finds("internal address", "attachment att1, content", "10.20.30.40", replace)

    def test_a_new_body_needs_only_the_titles_of_what_it_replaces(self):
        lossy = {"lossyConversion": True, "lostFeatures": ["extension"]}
        self.page.update(flags=lossy, draftFlags=lossy)
        clean = self.write("new.html", CLEAN)
        status, output = self.run_check(*to(), "--body-file", clean)
        self.assertEqual(status, 0, output)
        self.page["title"] = "Quillfeather"
        self.assert_finds("private word", "title", "Quillfeather", (*to("Quillfeather"), "--body-file", clean))

    def test_a_comment_in_plain_text_keeps_what_looks_like_markup(self):
        note = self.write("comment.md", "see <http://10.20.30.40/>\n")
        self.assert_finds("internal address", "new comment, line 1", "10.20.30.40", ("--comment-file", note))

    def test_a_picture_from_outside_in_plain_text_fails(self):
        note = self.write("comment.md", "![cat](https://example.com/cat.png)\n")
        self.assert_finds("picture or embed from outside Confluence", "new comment, line 1", "cat.png",
                          ("--comment-file", note))

    def test_a_new_picture_in_new_text_fails(self):
        draft = self.write("new.html", '<div data-type="media" data-media-type="file" data-id="file-9"></div>')
        self.assertEqual(self.run_check("--body-file", draft)[0], 1)

    def test_a_file_is_accepted_before_its_first_upload(self):
        photo = self.write("photo.png", b"\x89PNG\0one")
        status, output = self.run_check(*to(), "--file", photo)
        self.assertEqual(status, 1, output)
        key = re.search(r"not accepted \(key (\S+)\)", output).group(1)
        self.assertEqual(self.run_check(*ACCEPTED_FILES, "--accept", key)[0], 0)
        status, output = self.run_check(*to(), "--file", photo)
        self.assertEqual(status, 0, output)
        # The same bytes pass once uploaded, and other bytes under the same name do not.
        self.page["attachments"] = [attachment("photo.png", b"\x89PNG\0one")]
        self.assertEqual(self.run_check("100")[0], 0)
        self.write("photo.png", b"\x89PNG\0two")
        self.assertEqual(self.run_check("--file", photo)[0], 1)

    def test_the_name_and_text_of_a_new_file_are_read(self):
        notes = self.write("Quillfeather.txt", "host 10.20.30.40")
        self.assert_finds("private word", "new file 1, name", "Quillfeather", ("--file", notes))
        self.assert_finds("internal address", "new file 1, content", "10.20.30.40", ("--file", notes))

    def test_accepting_cannot_stand_in_for_a_check(self):
        key = "file@0123456789abcdef"
        note = self.write("new.html", paragraph("10.20.30.40"))
        for given in (["--body-file", note], ["--comment-file", note], ["--title", "x"], ["--file", note],
                      ["--save-files", str(self.folder / "saved")]):
            with self.subTest(given=given[0]):
                status, output = self.run_check(*ACCEPTED_FILES, *given, "--accept", key)
                self.assertEqual(status, 2, output)
                self.assertEqual(self.calls, [])
        # Without its page and destination it has nothing approved to write to, and no other page may stand in.
        for given in ((), ("3",), ACCEPTED_FILES[1:], ("100", *ACCEPTED_FILES), to()):
            with self.subTest(given=given):
                status, output = self.run_check(*given, "--accept", key)
                self.assertEqual(status, 2, output)
                self.assertEqual(self.calls, [])


class Destination(Site):
    """Bounded check: every combination of a page ID, title and space key that match the approved ones or do not, at
    the first comparison and at the last, for a check of new text and for the page this script writes itself."""

    IDS, TITLES, SPACES = ("100", "101"), ("Backups", "Restores"), ("HA", "HOPRIVATE")

    def setUp(self):
        super().setUp()
        # Every read of where a page is brings this along, and none of it may be printed.
        self.page["body"] = paragraph("Stop when the key is still listed.")

    def new_text(self):
        path = self.folder / "new.html"
        path.write_text(CLEAN)
        return ("--body-file", str(path))

    def test_a_shared_page_is_refused_where_a_restricted_one_was_approved(self):
        # The ID and the title are both right, as in the write that this check exists for.
        for given in ((), self.new_text()):
            with self.subTest(given=given[:1]):
                status, output = self.run_check(*to(space="HOPRIVATE"), *given)
                self.assertEqual(status, 1, output)
                self.assertEqual(output, 'WRONG DESTINATION: page ID "100", title "Backups", space key "HA", version 4\n'
                                         '  space key: approved "HOPRIVATE", live "HA". Do not write.\n')
                self.assertEqual([call[1:3] for call in self.calls], [["content", "get"], ["space", "get"]])

    def test_a_match_prints_only_where_the_page_is(self):
        self.assertEqual(self.run_check(*to()), (0, matches()))
        self.assertEqual(self.run_check(*to(), *self.new_text()), (0, matches() * 2 + (
            "PASS page 100: nothing found in title, body, 0 comments and 0 attachments as they will be\n")))

    def test_only_the_approved_page_passes(self):
        titles = ("Backups", "backups", "Backups ", "Backups\u200b", "Restores")
        for live_id, live_title, approved_space in itertools.product(self.IDS, titles, ("HA", "ha", "HOPRIVATE")):
            with self.subTest(id=live_id, title=live_title, space=approved_space):
                self.page["reads"] = [{"id": live_id, "title": live_title}]
                wrong = [f'  {name}: approved {json.dumps(approved)}, live {json.dumps(live)}. Do not write.\n'
                         for name, approved, live in (("page ID", "100", live_id), ("title", "Backups", live_title),
                                                      ("space key", approved_space, "HA")) if approved != live]
                status, output = self.run_check(*to(space=approved_space))
                self.assertEqual(status, 1 if wrong else 0, output)
                where = f'page ID "{live_id}", title {json.dumps(live_title)}, space key "HA", version 4\n'
                said = "WRONG DESTINATION: " if wrong else "DESTINATION MATCHES: "
                self.assertEqual(output, said + where + "".join(wrong))

    def test_a_page_that_changed_during_the_check_is_refused_before_the_write(self):
        for new_id, new_title, new_space in itertools.product(self.IDS, self.TITLES, self.SPACES):
            with self.subTest(id=new_id, title=new_title, space=new_space):
                self.page["reads"] = [{}, {"id": new_id, "title": new_title, "space": new_space}]
                status, output = self.run_check(*to(), *self.new_text())
                same = (new_id, new_title, new_space) == ("100", "Backups", "HA")
                self.assertEqual(status, 0 if same else 1, output)
                self.assertEqual("PASS" in output, same, output)
                # Nothing is read between the last comparison and the write chained to this command.
                self.assertEqual([call[1:3] for call in self.calls[-2:]], [["content", "get"], ["space", "get"]])

    def test_a_write_chained_to_the_check_is_not_sent_once_the_approval_is_stale(self):
        text = self.new_text()
        send = ("twg", "confluence", "content", "update", "100", *text, "--snapshot-token", "v1", "-y")
        for given, moved in itertools.product(((), text), (False, True)):
            with self.subTest(given=given[:1], moved=moved):
                self.page["space"] = "HA"
                self.assertEqual(self.run_check(*to())[0], 0)
                if moved:
                    self.page["space"] = "HOPRIVATE"
                status, output = self.run_check(*to(), *given, send=send)
                self.assertEqual(["content", "update"] in [call[1:3] for call in self.calls], not moved, output)
                self.assertEqual(status, 1 if moved else 0, output)

    def test_accepting_a_file_writes_only_to_the_approved_page(self):
        page = self.site["pages"]["3"]
        before = page["body"]
        ids, titles, spaces = ("3", "4"), ("Docs check accepted files", "Restores"), ("HOPRIVATE", "HA")
        for first, live in itertools.product((True, False), itertools.product(ids, titles, spaces)):
            with self.subTest(comparison="first" if first else "last", live=live):
                now = dict(zip(("id", "title", "space"), live))
                page.update(body=before, reads=[now] if first else [{}, now])
                status, output = self.run_check(*ACCEPTED_FILES, "--accept", "file@0123456789abcdef")
                page = self.site["pages"]["3"]
                same = live == ("3", "Docs check accepted files", "HOPRIVATE")
                self.assertEqual(status, 0 if same else 1, output)
                self.assertEqual("file@0123456789abcdef" in page["body"], same)
                calls = [call[1:3] for call in self.calls]
                if same:
                    sent = calls.index(["content", "update"])
                    self.assertEqual(calls[sent - 2:sent], [["content", "get"], ["space", "get"]])
                else:
                    self.assertNotIn(["content", "update"], calls)
                    self.assertEqual(any("--draft" in call for call in self.calls), not first)

    def test_accepting_leaves_a_blog_post_with_the_same_title_alone(self):
        post = {**self.site["pages"]["3"], "type": "blogpost", "body": paragraph("A post.")}
        self.site["pages"]["4"] = post
        status, output = self.run_check("4", *ACCEPTED_FILES[1:], "--accept", "file@0123456789abcdef")
        self.assertEqual(status, 2, output)
        self.assertEqual(self.site["pages"]["4"], post)
        self.assertFalse(any("--draft" in call or call[2] == "update" for call in self.calls))

    def test_a_destination_that_was_not_read_whole_never_matches(self):
        for lacks in ("id", "title", "spaceId", "metadata"):
            with self.subTest(page_lacks=lacks):
                self.page["reads"] = [{"lacks": [lacks]}]
                status, output = self.run_check(*to())
                self.assertEqual((status, "MATCHES" in output), (2, False), output)
        self.page["reads"] = [{}]
        for lacks in ("id", "key"):
            with self.subTest(space_lacks=lacks):
                self.site["spaceLacks"] = [lacks]
                status, output = self.run_check(*to())
                self.assertEqual((status, "MATCHES" in output), (2, False), output)

    def test_new_text_for_a_page_needs_a_destination(self):
        for given in (("--title", "Backups"), self.new_text(), ("--comment-file", *self.new_text()[1:]),
                      ("--file", *self.new_text()[1:])):
            with self.subTest(given=given[0]):
                status, output = self.run_check("100", *given)
                self.assertEqual(status, 2, output)
                self.assertEqual(self.calls, [])


class FilesAndPictures(Site):
    def key(self, output):
        return re.search(r"not accepted \(key (\S+)\)", output).group(1)

    def test_a_new_file_fails_until_accepted_and_again_when_replaced(self):
        self.page["attachments"] = [attachment("photo.png", b"\x89PNG\0one")]
        self.page["body"] = '<div data-type="media" data-media-type="file" data-id="file-1"></div>'
        status, output = self.run_check("100")
        self.assertEqual(status, 1, output)
        self.assertEqual(self.run_check(*ACCEPTED_FILES, "--accept", self.key(output))[0], 0)
        status, output = self.run_check("100")
        self.assertEqual(status, 0, output)
        self.page["attachments"] = [attachment("photo.png", b"\x89PNG\0two")]
        self.assertEqual(self.run_check("100")[0], 1)

    @SAVES_COPIES
    def test_a_saved_copy_holds_the_file_and_only_its_owner_can_open_it(self):
        self.page["attachments"] = [attachment("photo.png", b"\x89PNG\0one")]
        saved = self.folder / "saved"
        status, output = self.run_check("100", "--save-files", str(saved))
        self.assertEqual(status, 1, output)
        self.assertEqual((saved / "att1.png").read_bytes(), b"\x89PNG\0one")
        self.assertEqual(saved.stat().st_mode & 0o777, 0o700)
        self.assertEqual((saved / "att1.png").stat().st_mode & 0o777, 0o600)

    @SAVES_COPIES
    def test_a_file_already_where_a_copy_would_go_is_kept(self):
        self.page["attachments"] = [attachment("photo.png", b"\x89PNG\0one")]
        saved = self.folder / "saved"
        self.run_check("100", "--save-files", str(saved))
        [copy_] = saved.iterdir()
        copy_.write_bytes(b"someone else's")
        status, output = self.run_check("100", "--save-files", str(saved))
        self.assertEqual(status, 2, output)
        self.assertEqual(copy_.read_bytes(), b"someone else's")

    @SAVES_COPIES
    def test_copies_are_not_saved_where_others_could_read_them(self):
        self.page["attachments"] = [attachment("photo.png", b"\x89PNG\0one")]
        repository = self.folder / "repository"
        (repository / ".git").mkdir(parents=True)
        shared = self.folder / "shared"
        shared.mkdir()
        shared.chmod(0o755)
        link = self.folder / "link"
        link.symlink_to(shared)
        for folder in [repository / "saved", shared, link]:
            with self.subTest(folder=folder.name):
                status, output = self.run_check("100", "--save-files", str(folder))
                self.assertEqual(status, 2, output)
                self.assertEqual(list(folder.glob("att*")), [])

    def test_no_copy_is_saved_where_access_cannot_be_checked(self):
        spec = importlib.util.spec_from_file_location("docs_check", SCRIPT)
        check = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(check)
        for platform in ("win32", "darwin"):
            check.sys = types.SimpleNamespace(platform=platform)
            with self.subTest(platform=platform), self.assertRaises(check.Unchecked):
                check.save_private(self.folder / "saved", "att1.png", b"made up")
            self.assertFalse((self.folder / "saved").exists())

    def test_a_picture_or_embed_from_outside_never_passes(self):
        address = "https://example.com/cat.png"
        for body in (f'<figure><img src="{address}" alt="cat"></figure>',
                     f'<div data-type="embed-card"><iframe src="{address}"></iframe></div>',
                     f'<a href="{address}" data-card-appearance="embed"></a>',
                     f'<svg><image href="{address}"></image></svg>'):
            with self.subTest(body=body):
                self.page["body"] = body
                self.assert_finds("picture or embed from outside Confluence", "body", address)

    def test_a_file_shown_from_another_page_fails(self):
        self.page["body"] = '<span data-type="media-inline" data-media-id="file-of-another-page"></span>'
        status, output = self.run_check("100")
        self.assertEqual(status, 1, output)


class WordList(Site):
    def test_without_the_word_list_nothing_passes(self):
        cases = {
            "no page": lambda: self.site["pages"].pop("2"),
            "no words": lambda: self.site["pages"]["2"].update(body=code(["# only a comment", "allow: x"])),
            "no code block": lambda: self.site["pages"]["2"].update(body=paragraph("Quillfeather")),
        }
        whole = copy.deepcopy(self.site)
        for name, breaking in cases.items():
            with self.subTest(name):
                self.site = copy.deepcopy(whole)
                breaking()
                status, output = self.run_check("100")
                self.assertEqual(status, 2, output)
                self.assertNotIn("PASS", output)


class EveryReadMustSucceed(Site):
    """Bounded check: each call of a run that compares the destination of a page with comments and a file and reads it
    all, failing in each way."""

    def test_no_failed_read_passes_or_leaks(self):
        self.page["comments"] = [comment("fine"), comment("fine")]
        self.page["attachments"] = [attachment("a.txt", b"fine")]
        accepted = self.run_check("100")[1]
        self.site["pages"]["3"]["body"] = code([re.search(r"key (\S+)\)", accepted).group(1)])
        args = (*to(), "--title", "Backups")
        self.assertEqual(self.run_check(*args)[0], 0)
        whole, total = copy.deepcopy(self.site), len(self.calls)
        self.assertGreaterEqual(total, 18)
        for number in range(total):
            for way in ("status", "garbage", "refused", "shape"):
                with self.subTest(call=number, way=way):
                    self.site = {**copy.deepcopy(whole), "fail": [number, way], "leak": "10.20.30.40"}
                    # A download answered with the wrong shape writes no file, which is a failed read too.
                    status, output = self.run_check(*args)
                    self.assertEqual(status, 2, f"{self.calls[number]}\n{output}")
                    self.assertNotIn("PASS", output)
                    self.assertNotIn("10.20.30.40", output)


class AnyPlaceAnyValue(Site):
    """Property test: a private word or a sensitive value, written and placed at random, fails the page and is
    never printed. The seed is fixed, so every run tries the same cases."""

    SEED, CASES = 20261229, 120

    def test_it_fails_and_is_not_printed(self):
        rng = random.Random(self.SEED)
        whole = copy.deepcopy(self.site)
        # An allowed string holds a word on purpose; a phone number and an email have their own forms.
        words = ["".join(rng.choices("bcdfgklmnprstvz", k=2)) + rng.choice(["ora", "ilun", "eth", "ymar"])
                 for _ in range(20)]
        whole["pages"]["2"]["body"] = code(WORDS + words)
        for case in range(self.CASES):
            self.site = copy.deepcopy(whole)
            kind, value = rng.choice([("private word", w) for w in words + WORDS] + SENSITIVE)
            written = value
            if kind == "private word":
                written = rng.choice([str.lower, str.upper, str.title, str])(value)
                if value.startswith("+"):
                    written = rng.choice(["202-555-0142", "202.555.0142", "+12025550142", "(202) 555 0142"])
            markup = written.replace("&", "&amp;").replace("\\", "&#92;")
            form = rng.choice(["plain", "formatted", "invisible", "entity"])
            cut = rng.randrange(1, len(written))
            if form == "formatted":
                markup = f"{html_text(written[:cut])}<strong>{html_text(written[cut:])}</strong>"
            elif form == "invisible":
                markup = html_text(written[:cut]) + "\u200b" + html_text(written[cut:])
            elif form == "entity":
                markup = "".join(f"&#{ord(c)};" for c in written)
            sentence = f"was {markup} then"
            place = rng.choice(["paragraph", "cell", "code", "attribute", "href", "title", "comment", "reply",
                                "file", "macro", "html comment"])
            page = self.site["pages"]["100"]
            if place == "paragraph":
                page["body"] = CLEAN + paragraph(sentence)
            elif place == "cell":
                page["body"] = f"<table><tr><td>{sentence}</td></tr></table>" + CLEAN
            elif place == "code":
                page["body"] = CLEAN + code([f"# was {html_text(written)} then"])
            elif place == "attribute":
                page["body"] = paragraph(f'<a title="was {html_text(written)} then">link</a>')
            elif place == "href":
                page["body"] = paragraph(f'<a href="x/{urllib.parse.quote(written, safe="")}">link</a>')
            elif place == "title":
                page["title"] = f"was {written} then"
            elif place == "comment":
                page["comments"] = [comment(sentence, rng.choice(["footer", "inline"]))]
            elif place == "reply":
                page["comments"] = [comment("fine", replies=["fine", sentence])]
            elif place == "file":
                page["attachments"] = [attachment("notes.md", f"was {written} then".encode())]
            elif place == "macro":
                macro = html_text(json.dumps({"note": written}, ensure_ascii=False).replace("\\\\", "\\"))
                page["body"] = f'<div data-type="extension" data-parameters="{macro}"></div>'
            else:
                page["body"] = CLEAN + f"<!-- was {written} then -->"
            status, output = self.run_check("100")
            where = f"seed {self.SEED}, case {case}: {kind} {value!r} as {form} in {place}\n{output}"
            self.assertEqual(status, 1, where)
            self.assertIn(f"  {kind}: ", output, where)
            for shown in (value, written):
                self.assertNotIn(shown.lower(), output.lower(), where)


def html_text(text):
    return text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace('"', "&quot;")


if __name__ == "__main__":
    unittest.main()
