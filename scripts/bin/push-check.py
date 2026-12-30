#!/usr/bin/env python3
"""Fails when something about to be pushed holds a private word. See AGENTS.md, "This repository is public".

    push-check.py                      what HEAD would push: each commit not on origin, and the branch name
    push-check.py REF...               the same for other branches or tags
    push-check.py --pr-title T --pr-body-file F...
                                       pull request and squash commit text, before it is published
    push-check.py --pre-push REMOTE URL
                                       git's pre-push hook, installed by install-push-check.mjs

Read: what each commit changes in a file, compared with every parent, names of new files, commit and tag messages, branch and tag
names, and, on a push to GitHub, the title and body of the branch's open pull request. The content of binary files is not
read, apart from UTF-16 and UTF-32 text. A commit counts as new unless it is older than this check or the
destination says it has it.
Exit status: 0 nothing found, 1 something found, 2 not checked.

The private words are those of the Home Ops docs check, read from the same private page, so twg must be signed in.
The family's domains, its name and the machines' names (APPROVED) may stay. A listed path that the repository's files
held when this check was written may stay in files, never in a message, a branch or tag name or a pull request. No
other listed word may, and neither may anything only a pattern finds. A finding names the file and line, never what matched, and no error carries another program's output.
"""

import argparse
import difflib
import importlib.util
import ipaddress
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import urllib.parse
import urllib.request

_DOCS = importlib.util.spec_from_file_location("docs_check", pathlib.Path(__file__).with_name("docs-check.py"))
docs = importlib.util.module_from_spec(_DOCS)
# Only the installed hook passes this, and it must check with origin/main's patterns, not the checkout's.
docs.RULES_FROM_MAIN = "--pre-push" in sys.argv[1:]
_DOCS.loader.exec_module(docs)
Unchecked = docs.Unchecked

# The last commit of main before this check. What it holds is public already; a later commit cannot widen that, which a
# moving reference such as origin/main would let it do.
BASELINE = "692ed1a3335dc41e014e0e7c584f232e928b7a6c"
# The listed words the owner lets stand, each already all over this repository. Named one by one, so that no likeness to
# a folder or to part of a domain lets another word through.
APPROVED = frozenset({"andrew.codes", "smith-simms.family", "andrew", "smith", "simms", "smithsimms", "dorri"})
NO_COMMIT = re.compile("0+")

_IPV4 = re.compile(r"(?<![\w.])\d{1,3}(?:\.\d{1,3}){3}(?![\w]|\.\d)")
# The North American numbers set aside for examples, 555-0100 to 555-0199.
_EXAMPLE_PHONE = re.compile(r"(?:\+?1[ .-]?)?(?:\(\d{3}\)|\d{3})[ .-]?555[ .-]?01\d\d")
# Only global unicast can be the home's address from outside. Followed by /3 it names that whole allocation.
_IPV6 = re.compile(r"(?<![\w:.])[23][0-9a-f]{3}(?::[0-9a-f]{0,4}){2,7}(?![\w:]|/3(?!\d))", re.I)


def git(*args, stdin=None, ok=(0,), raw=False):
    try:
        run = subprocess.run(["git", "--no-replace-objects", *args], input=stdin, capture_output=True, timeout=300)
    except (OSError, subprocess.TimeoutExpired):
        raise Unchecked("git could not be run") from None
    if run.returncode not in ok:
        raise Unchecked(f"git {args[0]} ended with status {run.returncode}")
    return run.stdout if raw else run.stdout.decode("utf-8", "replace")


def blobs(ids):
    """The content of each object in `ids`, read with one call."""
    if not ids:
        return {}
    output = git("cat-file", "--batch", stdin="".join(f"{i}\n" for i in ids).encode(), raw=True)
    found, at = {}, 0
    for wanted in ids:
        end = output.index(b"\n", at)
        header = output[at:end].split()
        if len(header) != 3:
            raise Unchecked("git cat-file could not read a file")
        size = int(header[2])
        found[wanted] = output[end + 1:end + 1 + size]
        if len(found[wanted]) != size:
            raise Unchecked("git cat-file could not read a file")
        at = end + size + 2
    return found


def lines_of(content):
    """The lines of a text file, or none for a binary one."""
    for mark, encoding in ((b"\xff\xfe\0\0", "utf-32"), (b"\0\0\xfe\xff", "utf-32"), (b"\xff\xfe", "utf-16"),
                           (b"\xfe\xff", "utf-16")):
        if content.startswith(mark):
            return content.decode(encoding, "replace").split("\n")
    if b"\0" not in content:
        return content.decode("utf-8", "replace").split("\n")
    # UTF-16 without a mark: text in the Latin alphabet has a zero in every other byte.
    half = len(content) // 2
    for offset, encoding in ((1, "utf-16-le"), (0, "utf-16-be")):
        if content[offset::2].count(0) > half * 0.9 and content[1 - offset::2].count(0) < half * 0.1:
            return content.decode(encoding, "replace").split("\n")
    return []


class Words:
    """What may not appear in anything pushed."""

    def __init__(self, rules, baseline):
        self.allowed = rules.allowed
        try:
            git("cat-file", "-e", baseline + "^{commit}")
        except Unchecked:
            raise Unchecked("this clone lacks the baseline commit, so fetch the whole history of main") from None
        names = git("ls-tree", "-r", "--name-only", "--full-tree", baseline).splitlines()
        self.words, self.paths = [], set()
        for term, pattern in zip(rules.listed, rules.words):
            if term.lower() in APPROVED:
                continue
            self.words.append(pattern)
            # A path is none of the things this check protects, so files may go on holding one that they held.
            if "/" in term:
                # On stdin, so that the word is not on a command line.
                held = git("grep", "-I", "-h", "-i", "-F", "-f", "-", baseline, "--", ":(top)",
                           stdin=term.encode(), ok=(0, 1)).splitlines()
                if any(pattern.search(docs.normalize(line)) for line in [*held, *names]):
                    self.paths.add(pattern)

    def matches(self, text, in_files=False):
        """Each finding in `text`: its kind, and the first and last line it is on, counted from 0."""
        text = docs.normalize(text)
        # Decoded line by line, with any line break it spells turned to a space, so that line numbers hold.
        decoded = "\n".join(urllib.parse.unquote(line).replace("\n", " ") for line in text.split("\n"))
        found = set()
        for version in {text, decoded}:
            for allowed in self.allowed:
                version = allowed.sub(lambda match: " " + "\n" * match[0].count("\n"), version)
            found.update((kind, version.count("\n", 0, start), version.count("\n", 0, end))
                         for kind, start, end in self._spans(version, self.paths if in_files else ()))
        return sorted(found, key=lambda match: (match[1], match[0]))

    def _spans(self, text, passed):
        for word in self.words:
            if word not in passed:
                yield from (("private word", *match.span()) for match in word.finditer(text))
        yield from (("internet address", *match.span()) for match in self._public_addresses(text))
        yield from (("phone number", *match.span()) for match in re.finditer(docs.PHONE, text)
                    if not _EXAMPLE_PHONE.fullmatch(match.group(0)))
        for street in docs.STREETS:
            yield from (("street address", *match.span()) for match in re.finditer(street, text))
        for email in docs.personal_emails(text):
            if "noreply" not in email.lower():
                yield from (("email", *match.span()) for match in re.finditer(re.escape(email), text))

    def kinds(self, text, in_files=False):
        return list(dict.fromkeys(kind for kind, _, _ in self.matches(text, in_files)))

    @staticmethod
    def _public_addresses(text):
        for match in [*_IPV4.finditer(text), *_IPV6.finditer(text)]:
            try:
                address = ipaddress.ip_address(match.group(0))
            except ValueError:
                continue
            if address.is_global and not address.is_multicast and match.group(0) not in docs._PUBLIC:
                yield match


class Check:
    def __init__(self, words):
        self.words, self.findings = words, []

    def text(self, place, text):
        self.findings.extend((kind, f"{place}, line {first + 1}" if first == last else place)
                             for kind, first, last in self.words.matches(text))

    def commit(self, sha):
        short = sha[:9]
        parents, message = git("log", "-1", "--format=%P%n%B", sha).split("\n", 1)
        self.text(f"message of commit {short}", message)
        # A file of a merge is new only where it differs from every parent, so what either side brought is not.
        changes = [self.changes(parent, sha) for parent in parents.split()] or [self.changes(None, sha)]
        paths = set(changes[0]).intersection(*changes[1:])
        content = blobs(sorted({blob for change in changes for path in paths for blob in change[path][:2] if blob}))
        for path in sorted(paths):
            kinds = self.words.kinds(path, in_files=True)
            # A name that holds a finding is not repeated, and neither is one in a place further down.
            shown = f"a file whose name is withheld (commit {short})" if kinds else path
            if any(change[path][2] for change in changes):
                self.findings.extend((kind, f"name of {shown}") for kind in kinds)
            blob = changes[0][path][1]
            if blob:
                befores = [lines_of(content[old]) if (old := change[path][0]) else [] for change in changes]
                self.file(shown, f"(commit {short})", lines_of(content[blob]), befores)

    @staticmethod
    def changes(parent, sha):
        """Each path that differs from `parent`: its old and new blob, and whether the name is new."""
        fields = git("diff-tree", "-r", "-M", "--root", "--no-commit-id", "--raw", "-z", "--no-abbrev",
                     *([parent] if parent else []), sha).split("\0")
        found, at = {}, 0
        while at < len(fields) and fields[at]:
            old_mode, mode, old, new, status = fields[at].lstrip(":").split()
            renamed = status[0] in "RC"
            path = fields[at + (2 if renamed else 1)]
            at += 3 if renamed else 2
            # A file or a symbolic link; a submodule is a commit of another repository.
            found[path] = (old if old_mode.startswith(("10", "12")) else None,
                           new if mode.startswith(("10", "12")) else None, status[0] in "ARC")
        return found

    def file(self, path, where, lines, befores):
        """Refuses each finding that no parent's file already holds in one unchanged piece."""
        lines = [line.rstrip("\r") for line in lines]
        matches = self.words.matches("\n".join(lines), in_files=True)
        if not matches:
            return
        # autojunk would ignore a line that repeats often, and so report an old block under a changed line as new.
        unchanged = [(block.b, block.b + block.size) for before in befores for block in difflib.SequenceMatcher(
            None, [line.rstrip("\r") for line in before], lines, autojunk=False).get_matching_blocks()]
        for kind, first, last in matches:
            if not any(start <= first and last < end for start, end in unchanged):
                number = next((number for number in range(first, last + 1)
                               if not any(start <= number < end for start, end in unchanged)), first)
                self.findings.append((kind, f"{path}:{number + 1} {where}"))

    def ref(self, local, name, excluded):
        """Checks what pushing `local` to the ref `name` would publish."""
        self.findings.extend((kind, "branch or tag name") for kind in self.words.kinds(name))
        kind = git("cat-file", "-t", local).strip()
        if kind == "tag":
            self.text("tag message", git("cat-file", "tag", local).split("\n\n", 1)[-1])
        target = git("rev-parse", "--verify", "--quiet", local + "^{}").strip()
        if git("cat-file", "-t", target).strip() != "commit":
            raise Unchecked("a ref that is not a commit cannot be read")
        for sha in git("rev-list", "--reverse", target, "--not", *excluded).split():
            self.commit(sha)

    def pull_request(self, title, body):
        self.text("pull request title", title)
        self.text("pull request body", body)


def open_pull_requests(url, branch):
    """The open pull requests from `branch` when `url` is a GitHub repository, and none elsewhere."""
    match = re.search(r"github\.com[:/]+([\w.-]+)/([\w.-]+?)(?:\.git)?/?$", url)
    if not match:
        return []
    owner, repository = match.groups()
    path = f"repos/{owner}/{repository}/pulls?state=open&head={owner}:{urllib.parse.quote(branch, safe='')}"
    try:
        if shutil.which("gh"):
            run = subprocess.run(["gh", "api", path], stdin=subprocess.DEVNULL, capture_output=True, timeout=60)
            if not run.returncode:
                return [(pull["title"], pull["body"] or "") for pull in json.loads(run.stdout)]
        # The repository is public, so this needs no sign-in.
        with urllib.request.urlopen("https://api.github.com/" + path, timeout=60) as answer:
            return [(pull["title"], pull["body"] or "") for pull in json.load(answer)]
    except (OSError, subprocess.TimeoutExpired, ValueError, KeyError, TypeError):
        raise Unchecked("the branch's pull request text could not be read") from None


def published_to(url):
    """Commits that are public already, or that the destination says it has. Tracking refs can be out of date, or
    of another address than the one pushed to."""
    tips = {line.split("\t")[0] for line in git("ls-remote", url).splitlines()}
    if not tips:
        return [BASELINE]
    known = git("cat-file", "--batch-check", stdin="".join(f"{t}\n" for t in sorted(tips)).encode()).splitlines()
    return [BASELINE, *[line.split()[0] for line in known if line.split()[1] in ("commit", "tag")]]


def pre_push(check, url, lines):
    pushed, published = [], published_to(url)
    for line in lines:
        local_ref, local, remote_ref, old = line.split()
        if NO_COMMIT.fullmatch(local):
            continue
        name = remote_ref.removeprefix("refs/heads/").removeprefix("refs/tags/")
        check.ref(local, name, published)
        if remote_ref.startswith("refs/heads/"):
            pushed.append(name)
    # The branch name is sent to GitHub here, so only once nothing was found in it or in what it carries.
    if not check.findings:
        for name in pushed:
            for title, body in open_pull_requests(url, name):
                check.pull_request(title, body)


def run(arguments):
    if not shutil.which("twg"):
        # A program that pushes may not have the shell's search path, and twg installs itself here.
        os.environ["PATH"] = os.pathsep.join([os.environ.get("PATH", ""), str(pathlib.Path.home() / ".local/bin")])
    updates = sys.stdin.read().splitlines() if arguments.pre_push else []
    # Deleting a branch or a tag publishes nothing.
    if arguments.pre_push and all(NO_COMMIT.fullmatch(line.split()[1]) for line in updates):
        return 0
    check = Check(Words(docs.load_rules(docs.PRIVATE_SPACE), BASELINE))
    if arguments.pre_push:
        pre_push(check, arguments.pre_push[1], updates)
    elif arguments.pr_title is not None or arguments.pr_body_file:
        try:
            bodies = [path.read_text(encoding="utf-8") for path in arguments.pr_body_file or [None] if path]
        except (OSError, UnicodeError):
            raise Unchecked("the pull request body could not be read") from None
        check.text("pull request title", arguments.pr_title or "")
        for number, body in enumerate(bodies, 1):
            check.text(f"pull request body file {number}", body)
    else:
        published = published_to(git("remote", "get-url", "--push", "origin").strip())
        for ref in arguments.refs or ["HEAD"]:
            name = git("rev-parse", "--abbrev-ref", ref).strip() or ref
            check.ref(git("rev-parse", "--verify", "--quiet", ref).strip(), name, published)
    findings = list(dict.fromkeys(check.findings))
    if not findings:
        print("push check: nothing private found", file=sys.stderr)
        return 0
    print(f"push check: REFUSED, {len(findings)} findings", file=sys.stderr)
    for kind, place in findings:
        print(f"  {kind}: {place}", file=sys.stderr)
    return 1


def main(argv=None):
    parser = docs.Parser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter, allow_abbrev=False)
    parser.add_argument("refs", nargs="*", metavar="REF")
    parser.add_argument("--pr-title")
    parser.add_argument("--pr-body-file", type=pathlib.Path, action="append")
    parser.add_argument("--pre-push", nargs=2, metavar=("REMOTE", "URL"))
    arguments = parser.parse_args(argv)
    try:
        return run(arguments)
    except Unchecked as error:
        print(f"push check: NOT CHECKED, so refused: {error}", file=sys.stderr)
    except Exception as error:  # A traceback would print the text being read.
        print(f"push check: NOT CHECKED, so refused: the check itself failed ({type(error).__name__})", file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main())
