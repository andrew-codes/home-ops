#!/usr/bin/env python3
"""Fails when a Home Ops (HA) page holds something that must not be published. See AGENTS.md, "Documentation".

    docs-check.py PAGE...              published text, unpublished draft, comments and attachments
    docs-check.py [PAGE] --title T     a title about to be published
    docs-check.py [PAGE] --body-file F a body about to be published, which replaces the page's
    docs-check.py [PAGE] --comment-file F
                                       a comment about to be added
    docs-check.py [PAGE] --file F...   a file about to be attached, checked before its first upload
    docs-check.py PAGE --save-files DIR
                                       also saves the attachments nobody has accepted, to open them
    docs-check.py PAGE --destination SPACE TITLE --accept KEY...
                                       records that a file was opened and is fit to publish; takes nothing else. PAGE is
                                       the accepted files page of the private space
    docs-check.py PAGE --destination SPACE TITLE
                                       before a write in any space: compares the live page's ID, title and space key
                                       with the approved ones, and checks no text

With PAGE, new text is checked together with everything on the page that stays visible beside it. A body or comment
file ending in .html is read as HTML, any other as plain text. PAGE is a page or whiteboard ID or URL.
New text for a PAGE needs --destination as well. The destination is then compared before anything else is read and
again last, so chain the write to this command with `&&`. PAGE, SPACE and TITLE come from what was approved, never
from a new read or search.
Exit status: 0 nothing found, 1 something found or another destination, 2 not checked. The text of a whiteboard is
never more than "not checked", because twg cannot read its comments.

A picture or embed from outside Confluence always fails, since what its address shows can change: attach a copy.
So does a synced block without its content, and a macro or app that shows content from somewhere else.

A finding names the page ID, the kind and the place, never the title or the text that matched: the output goes into
transcripts and pull requests. The same holds for every error, so no message carries twg's output or an
exception's text. Only --destination prints a title, beside the page ID, space key and version.

This repository is public, so only general patterns are here. Own domains, names, the street, phone numbers and
emails are lines of a page in a private Confluence space, one word or phrase each; `allow: <text>` there lets a
string through that holds one of them.
"""

import argparse
import collections
import html
import json
import os
import pathlib
import re
import stat
import subprocess
import sys
import tempfile

SHARED_RULES = "deployments/production/docs-watch/docs_rules.py"


def _shared_rules():
    """The patterns, shared with the job that checks every published edit.

    The pre-push hook runs this file alone, copied from origin/main, and a hook already installed in a clone copies no
    other. push-check.py then sets RULES_FROM_MAIN, and they are read from origin/main too, never from a file: the
    temporary copy may sit anywhere, the checkout included, and a branch must not weaken the check of its own push.
    """
    if not globals().get("RULES_FROM_MAIN"):
        source = (pathlib.Path(__file__).resolve().parents[2] / SHARED_RULES).read_text(encoding="utf-8")
    else:
        try:
            source = subprocess.run(["git", "--no-replace-objects", "show", f"refs/remotes/origin/main:{SHARED_RULES}"],
                                    capture_output=True, check=True, timeout=60).stdout.decode()
        except (OSError, subprocess.SubprocessError):
            print(f"NOT CHECKED: origin/main has no {SHARED_RULES} to read", file=sys.stderr)
            sys.exit(2)
    module = sys.modules["docs_rules"] = type(sys)("docs_rules")
    exec(compile(source, SHARED_RULES, "exec"), module.__dict__)
    return module


docs_rules = _shared_rules()
_PUBLIC, PHONE, STREETS, normalize = docs_rules._PUBLIC, docs_rules.PHONE, docs_rules.STREETS, docs_rules.normalize
Rules, Unchecked, code_lines = docs_rules.Rules, docs_rules.Unchecked, docs_rules.code_lines
personal_emails = docs_rules.personal_emails

PRIVATE_SPACE = "HOPRIVATE"
WORD_LIST = "Docs check word list"
ACCEPTED = "Docs check accepted files"
DOCUMENTS = ("page", "live_doc", "blogpost")


# --- reading ---------------------------------------------------------------------------------------------------------

def twg(what, *args):
    """One twg call's data. `what` names the read in an error, so it is fixed text or an ID."""
    try:
        run = subprocess.run(["twg", *args, "-o", "json", "--output-summary", "none"], stdin=subprocess.DEVNULL,
                             capture_output=True, timeout=120)
        if run.returncode:
            raise Unchecked(f"{what} could not be read (twg ended with status {run.returncode})")
        data = json.loads(run.stdout.decode())["data"]
    except (OSError, subprocess.TimeoutExpired, ValueError, KeyError, TypeError):
        raise Unchecked(f"{what} could not be read") from None
    if not isinstance(data, dict) or data.get("ok") is False:
        raise Unchecked(f"{what} could not be read")
    return data


def paged(what, key, *args):
    """Every item of a listing. A listing with no `key` list is not an empty one."""
    cursor, seen = None, set()
    while True:
        data = twg(what, *args, *(["--cursor", cursor] if cursor else []))
        items = data.get(key)
        if not isinstance(items, list):
            raise Unchecked(f"{what} could not be read")
        yield from items
        cursor = data.get("nextCursor")
        if not cursor:
            return
        if cursor in seen:
            raise Unchecked(f"{what} did not end")
        seen.add(cursor)


def whole(what, data):
    """The body of an answer, only when twg says nothing about it was left out."""
    body = data.get("body")
    if (not isinstance(body, dict) or not isinstance(body.get("value"), str)
            or any(body.get(sign) for sign in ("lossyConversion", "lostFeatures", "outputFile", "truncated"))):
        raise Unchecked(f"{what} could not be read whole")
    return body["value"]


def titled(what, content_id, *args):
    data = twg(what, "confluence", "content", "get", content_id, "--detail", "full", "--format", "html", *args)
    if not isinstance(data.get("title"), str):
        raise Unchecked(f"{what} could not be read")
    return data


def body(what, content_id, *args):
    data = titled(what, content_id, *args)
    return data, data["title"], whole(what, data)


def at_destination(content_id, space_key, title):
    """Whether the live page is the approved one. Prints what it compared and the version, and nothing else of it."""
    what = f"the destination of page {content_id}"
    page = twg(what, "confluence", "content", "get", content_id, "--include-metadata")
    space_id = page.get("spaceId")
    if not isinstance(space_id, str) or not space_id:
        raise Unchecked(f"{what} could not be read")
    # A page names its space only by number, and people approve a space by its key.
    space = twg(what, "confluence", "space", "get", space_id)
    live = {"page ID": page.get("id"), "title": page.get("title"), "space key": space.get("key")}
    try:
        version = page["metadata"]["version"]["number"]
    except (KeyError, TypeError):
        version = None
    if (space.get("id") != space_id or not isinstance(version, int)
            or not all(isinstance(value, str) and value for value in live.values())):
        raise Unchecked(f"{what} could not be read")
    approved = {"page ID": content_id, "title": title, "space key": space_key}
    different = [name for name in approved if live[name] != approved[name]]
    # As JSON, a title cannot start a line of its own, and two that only look alike read differently.
    shown = ", ".join(f"{name} {json.dumps(value)}" for name, value in live.items())
    print(f"{'WRONG DESTINATION' if different else 'DESTINATION MATCHES'}: {shown}, version {version}")
    for name in different:
        print(f"  {name}: approved {json.dumps(approved[name])}, live {json.dumps(live[name])}. Do not write.")
    return not different


def private_page(space, title):
    for item in paged("the private space", "results", "confluence", "content", "list", "--space", space,
                      "--limit", "100"):
        if item.get("title") == title:
            return item["id"]
    return None


def load_rules(space):
    page = private_page(space, WORD_LIST)
    if page is None:
        raise Unchecked("the private word list is not there")
    return Rules(code_lines(body("the private word list", page)[2]))


def load_accepted(space):
    page = private_page(space, ACCEPTED)
    if page is None:
        return set()
    return {line.strip() for line in code_lines(body("the accepted files", page)[2]) if line.strip()}


def accept(space, page, destination, keys):
    """Adds keys to the accepted files page. Returns False, and writes nothing, when the page is not the approved one."""
    if not all(re.fullmatch(r"file@[0-9a-f]{16}", key) for key in keys):
        raise Unchecked("a key is not one this check printed")
    # The keys replace the page's whole body, so no other page may be named, not even one that matches.
    if destination != [space, ACCEPTED]:
        raise Unchecked("--accept writes only to the accepted files page of the private space")
    if not at_destination(page, *destination):
        return False
    # A blog post may have the same title in the same space, and only the page is ever read for keys.
    if private_page(space, ACCEPTED) != page:
        raise Unchecked("--accept writes only to the accepted files page of the private space")
    data, title, value = body("the accepted files", page, "--draft")
    lines = list(dict.fromkeys([l.strip() for l in code_lines(value) if l.strip()] + keys))
    with tempfile.TemporaryDirectory() as folder:
        file = pathlib.Path(folder, "accepted.html")
        file.write_text("<p>Files that were opened and may be published, written by docs-check.py.</p>\n"
                        f"<pre><code>{html.escape(chr(10).join(lines))}</code></pre>\n")
        if not at_destination(page, *destination):
            return False
        twg("the accepted files", "confluence", "content", "update", page, "--body-file", str(file), "--format", "html",
            "--ack-body-formats", "--snapshot-token", data.get("snapshotToken", ""), "-y")
    if not set(keys) <= load_accepted(space):
        raise Unchecked("the accepted files page did not keep the keys")
    return True


def save_private(folder, name, content):
    """Writes a copy that only this user can read, and never into a repository, which could publish it."""
    # Windows and macOS keep access in ACLs that mode bits neither set nor show. On Linux the group bits mask them.
    if not sys.platform.startswith("linux"):
        raise Unchecked("--save-files cannot keep a copy private on this system, so open the attachment in Confluence")
    folder = folder.resolve() if not folder.is_symlink() else folder.absolute()
    if any((parent / ".git").exists() for parent in [folder, *folder.parents]):
        raise Unchecked("--save-files must not be inside a git repository")
    try:
        folder.mkdir(mode=0o700, parents=True, exist_ok=True)
        info = folder.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise Unchecked("--save-files needs a new folder, or one only you can open")
        target = folder / name
        with os.fdopen(os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as file:
            file.write(content)
    except FileExistsError:
        raise Unchecked("a file is already where a copy would go, so --save-files needs another folder") from None
    except OSError:
        raise Unchecked("a copy could not be saved") from None


def every_reply_is_there(comment):
    """Whether a top-level comment's list holds all its replies. Only the top-level comment says so: it carries
    `repliesIncluded` and the count of its direct replies, while a reply carries neither and `replies` holds every
    descendant."""
    replies = comment.get("replies") or []
    ids = [str(reply.get("id")) for reply in replies]
    parents = collections.Counter(str(reply.get("parentCommentId")) for reply in replies)
    return (comment.get("repliesIncluded") is True and isinstance(comment.get("replyCount"), int)
            and len(set(ids)) == len(ids) and set(parents) <= {str(comment.get("id")), *ids}
            and all((one.get("replyCount") or 0) <= parents[str(one.get("id"))] for one in [comment, *replies]))


class Check(docs_rules.Check):
    def __init__(self, rules, accepted, save_to):
        super().__init__(rules, accepted)
        self.save_to = save_to

    def new_text(self, path, label):
        """Checks a body or comment that is about to be published, and returns it parsed when it is HTML."""
        try:
            source = path.read_text(encoding="utf-8")
        except (OSError, UnicodeError):
            raise Unchecked("the new text could not be read") from None
        if path.suffix.lower() in (".html", ".htm"):
            return self.html(source, label)
        for number, line in enumerate(source.splitlines(), 1):
            self.text(f"{label}, line {number}", line)
            if re.search(r"!\[|<(?:img|iframe|image)\b", line, re.I):
                self.outside(f"{label}, line {number}")
        self.text(label, source)
        return None

    def files(self, content_id):
        """Checks the page's attachments and returns the file IDs that have been accepted."""
        accepted_files = set()
        with tempfile.TemporaryDirectory() as folder:
            for item in paged(f"the attachments of {content_id}", "results", "confluence", "content", "attachments",
                              "list", "--id", content_id, "--limit", "100"):
                self.read["files"] += 1
                attachment = str(item.get("id", ""))
                if not re.fullmatch(r"[\w:-]+", attachment):
                    raise Unchecked(f"an attachment of {content_id} has no usable ID")
                target = pathlib.Path(folder, attachment.replace(":", "_"))
                twg(f"attachment {attachment}", "confluence", "content", "attachments", "download",
                    "--attachment-id", attachment, "--out", str(target))
                try:
                    content = target.read_bytes()
                except OSError:
                    raise Unchecked(f"attachment {attachment} could not be read") from None
                title = str(item.get("title", ""))
                if self.file(f"attachment {attachment}", title, str(item.get("comment") or ""), content):
                    accepted_files.add(item.get("fileId"))
                elif self.save_to:
                    suffix = re.sub(r"[^\w.]", "", pathlib.Path(title).suffix)[:10]
                    save_private(self.save_to, target.name + suffix, content)
        return accepted_files

    def comments(self, content_id):
        for surface in ("footer", "inline"):
            what = f"the comments of {content_id}"
            for comment in paged(what, "comments", "confluence", "content", "comments", "list", "--id", content_id,
                                 "--comment-type", surface, "--include-replies", "true", "--body-format", "html",
                                 "--limit", "100"):
                if not every_reply_is_there(comment):
                    comment = twg(what, "confluence", "content", "comments", "get", "--comment-id", str(comment["id"]),
                                  "--include-replies", "true", "--body-format", "html").get("comment") or {}
                    if not every_reply_is_there(comment):
                        raise Unchecked(f"not every reply in {what} could be read")
                for one in [comment, *(comment.get("replies") or [])]:
                    value = whole(what, one)
                    self.read["comments"] += 1
                    label = f"comment {re.sub(r'[^0-9]', '', str(one.get('id')))}"
                    yield self.html(value, label)
                    # An inline comment keeps the text it was made on, even after the page no longer has it.
                    self.text(label + ", selected text", str(one.get("inlineOriginalSelection") or ""))


def check_content(check, content_id, new_title, new_body, new_pages):
    """Reads everything on one page that stays visible: what a new title or body replaces is not read."""
    kind = twg(f"page {content_id}", "confluence", "content", "get", content_id).get("type")
    if kind == "whiteboard":
        data = twg(f"whiteboard {content_id}", "confluence", "content", "get", content_id, "--format", "svg")
        if not new_title:
            check.text("title", str(data.get("title") or ""))
        if not new_body:
            check.html(whole(f"whiteboard {content_id}", data), "whiteboard")
        raise Unchecked(f"the comments of whiteboard {content_id} cannot be read")
    if kind not in DOCUMENTS:
        raise Unchecked(f"{content_id} is not a page or a whiteboard")
    pages = list(new_pages)
    if not (new_title and new_body):
        # Under a new body only the titles stay, so what the old body cannot be read whole for does not matter.
        published = titled(f"page {content_id}", content_id)
        draft = titled(f"the draft of page {content_id}", content_id, "--draft")
        if not new_title:
            check.text("title", published["title"])
            if draft["title"] != published["title"]:
                check.text("draft title", draft["title"])
        if not new_body:
            value = whole(f"page {content_id}", published)
            draft_value = whole(f"the draft of page {content_id}", draft)
            pages.append(check.html(value, "body"))
            if draft_value != value:
                pages.append(check.html(draft_value, "draft"))
    pages.extend(check.comments(content_id))
    check.media(pages, check.files(content_id))


def report(check, name, read):
    findings = list(dict.fromkeys(check.findings))
    if not findings:
        print(f"PASS {name}: nothing found in {read}")
        return 0
    print(f"FAIL {name}: {len(findings)} findings")
    for kind, place in findings:
        print(f"  {kind}: {place}")
    return 1


def content_id(argument):
    match = re.search(r"(?:^|/(?:pages|whiteboard)/(?:edit-v2/)?)(\d+)(?=$|[/?#])", argument)
    if not match:
        raise Unchecked("an argument is not a page ID or URL")
    return match.group(1)


def run(arguments):
    new = bool(arguments.title is not None or arguments.body_file or arguments.comment_file or arguments.file)
    ids = [content_id(page) for page in arguments.pages]
    if new and len(ids) > 1:
        raise Unchecked("new text and files belong to at most one page")
    if not ids and not new:
        raise Unchecked("name a page, or give new text or a file")
    destination = arguments.destination
    if destination:
        if len(ids) != 1:
            raise Unchecked("--destination belongs to exactly one page")
        if not at_destination(ids[0], *destination):
            return 1
        if not new and not arguments.save_files:
            return 0
    elif new and ids:
        raise Unchecked("new text for a page needs --destination with the approved space key and title")
    rules = load_rules(arguments.word_list_space)
    accepted = load_accepted(arguments.word_list_space)
    status = 0
    for page in ids or [None]:
        check = Check(rules, accepted, arguments.save_files)
        try:
            new_pages = []
            if arguments.title is not None:
                check.text("new title", arguments.title)
            for path, label in ((arguments.body_file, "new body"), (arguments.comment_file, "new comment")):
                if path:
                    parsed = check.new_text(path, label)
                    new_pages.extend([parsed] if parsed else [])
            for number, path in enumerate(arguments.file or [], 1):
                try:
                    content = path.read_bytes()
                except OSError:
                    raise Unchecked("a new file could not be read") from None
                check.file(f"new file {number}", path.name, "", content)
            if page is None:
                check.media(new_pages, set())
                status = max(status, report(check, "new content", "what was given"))
                continue
            check_content(check, page, arguments.title is not None, bool(arguments.body_file), new_pages)
            # Last, so that nothing but the write comes after it.
            if destination and not at_destination(page, *destination):
                return 1
            read = f"title, body, {check.read['comments']} comments and {check.read['files']} attachments"
            status = max(status, report(check, f"page {page}", read + (" as they will be" if new else "")))
        except Unchecked as error:
            report_unchecked(error, check)
            status = 2
    return status


def report_unchecked(error, check=None):
    print(f"NOT CHECKED: {error}. Do not publish.")
    for kind, place in dict.fromkeys(check.findings if check else []):
        print(f"  {kind}: {place}")


class Parser(argparse.ArgumentParser):
    def error(self, message):
        # argparse's message repeats the argument it refused.
        self.print_usage(sys.stderr)
        self.exit(2, "NOT CHECKED: the arguments were not understood\n")


def main(argv=None):
    parser = Parser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter, allow_abbrev=False)
    parser.add_argument("pages", nargs="*", metavar="PAGE")
    parser.add_argument("--title", help="the title about to be published")
    parser.add_argument("--body-file", type=pathlib.Path, help="the body about to replace the page's")
    parser.add_argument("--comment-file", type=pathlib.Path, help="a comment about to be added")
    parser.add_argument("--file", type=pathlib.Path, action="append", help="a file about to be attached")
    parser.add_argument("--save-files", type=pathlib.Path, metavar="DIR", help="save unaccepted files here to open them (Linux only)")
    parser.add_argument("--accept", nargs="+", metavar="KEY", help="record files that were opened")
    parser.add_argument("--destination", nargs=2, metavar=("SPACE", "TITLE"),
                        help="the space key and title that were approved for a write to PAGE")
    parser.add_argument("--word-list-space", default=PRIVATE_SPACE, help="space key of the private word list")
    arguments = parser.parse_args(argv)
    try:
        if arguments.accept:
            # Accepting checks no text, so a success must not look like a check of something given with it.
            if (arguments.title is not None or arguments.body_file or arguments.comment_file or arguments.file
                    or arguments.save_files):
                raise Unchecked("--accept takes only its page, destination and keys, so run the check on its own")
            if len(arguments.pages) != 1 or not arguments.destination:
                raise Unchecked("--accept needs the approved accepted files page: PAGE --destination SPACE TITLE")
            if not accept(arguments.word_list_space, content_id(arguments.pages[0]), arguments.destination,
                          arguments.accept):
                return 1
            print(f"Accepted {len(arguments.accept)}.")
            return 0
        return run(arguments)
    except Unchecked as error:
        report_unchecked(error)
    except Exception as error:  # A traceback would print the text being read.
        print(f"NOT CHECKED: the check itself failed ({type(error).__name__}). Do not publish.")
    return 2


if __name__ == "__main__":
    sys.exit(main())
