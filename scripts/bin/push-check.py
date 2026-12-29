#!/usr/bin/env python3
"""Fails when something about to be pushed holds a private word. See AGENTS.md, "This repository is public".

    push-check.py                      what HEAD would push: each commit not on origin, and the branch name
    push-check.py REF...               the same for other branches or tags
    push-check.py --pr-title T --pr-body-file F
                                       pull request or squash commit text, before it is published
    push-check.py --pre-push REMOTE URL
                                       git's pre-push hook, installed by install-push-check.mjs

Read: added lines, names of new files, commit and tag messages, branch and tag names, and, on a push to GitHub,
the title and body of the branch's open pull request. The content of binary files is not read.
Exit status: 0 nothing found, 1 something found, 2 not checked.

The private words are those of the Home Ops docs check, read from the same private page, so twg must be signed in.
A word or value that the repository's files already held when this check was written may stay. A finding names the
file and line, never what matched, and no error carries another program's output.
"""

import argparse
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
_DOCS.loader.exec_module(docs)
Unchecked = docs.Unchecked

# The last commit of main before this check. What its files hold is public already, so it may stay; a later commit
# cannot widen that, which a moving reference such as origin/main would let it do.
BASELINE = "692ed1a3335dc41e014e0e7c584f232e928b7a6c"
# This file held an internet address copied from a log. Without the exclusion the baseline would let it back in.
NOT_A_BASELINE = "apps/tailscale/tests/test_textfile_metrics.py"
NO_COMMIT = re.compile("0+")

_IPV4 = re.compile(r"(?<![\w.])\d{1,3}(?:\.\d{1,3}){3}(?![\w]|\.\d)")
# Only global unicast (2000::/3) can be the home's address from outside.
_IPV6 = re.compile(r"(?<![\w:.])[23][0-9a-f]{3}(?::[0-9a-f]{0,4}){2,7}(?![\w:])", re.I)
_HUNK = re.compile(r"@@ -\S+ \+(\d+)")


def git(*args, stdin=None, ok=(0,)):
    try:
        run = subprocess.run(["git", "-c", "core.quotePath=false", *args], input=stdin, capture_output=True,
                             timeout=300)
    except (OSError, subprocess.TimeoutExpired):
        raise Unchecked("git could not be run") from None
    if run.returncode not in ok:
        raise Unchecked(f"git {args[0]} ended with status {run.returncode}")
    return run.stdout.decode("utf-8", "replace")


class Baseline:
    def __init__(self, commit):
        self.commit = commit
        try:
            git("cat-file", "-e", commit + "^{commit}")
        except Unchecked:
            raise Unchecked("this clone lacks the baseline commit, so fetch the whole history of main") from None
        self.names = [name for name in git("ls-tree", "-r", "--name-only", "--full-tree", commit).splitlines()
                      if name != NOT_A_BASELINE]

    def lines(self, fragment):
        """The lines and file names holding `fragment`, in any letter case. It goes on stdin, not the command line."""
        found = git("grep", "-I", "-h", "-i", "-F", "-f", "-", self.commit, "--", ":(top)",
                    f":(top,exclude){NOT_A_BASELINE}",
                    stdin=fragment.encode(), ok=(0, 1)).splitlines()
        return found + [name for name in self.names if fragment.lower() in name.lower()]


class Words:
    """What may not appear in anything pushed."""

    def __init__(self, rules, baseline):
        self.allowed, self.baseline, self.known = rules.allowed, baseline, {}
        self.words = [pattern for term, pattern in zip(rules.listed, rules.words)
                      if not any(pattern.search(docs.normalize(line))
                                 for line in baseline.lines(max(re.split(r"[\s_().+-]+", term), key=len) or term))]

    def _new(self, value):
        """Whether the baseline holds `value` nowhere, on its own rather than inside a longer one."""
        if value not in self.known:
            alone = re.compile(r"(?<![\w.])" + re.escape(value) + r"(?!\w|\.\w)", re.I)
            self.known[value] = not any(alone.search(line) for line in self.baseline.lines(value))
        return self.known[value]

    def kinds(self, text):
        text = docs.normalize(text)
        if "%" in text:
            text = text + "\n" + urllib.parse.unquote(text)
        for allowed in self.allowed:
            text = allowed.sub(" ", text)
        found = []
        if any(word.search(text) for word in self.words):
            found.append("private word")
        if any(self._new(match) for match in self._public_addresses(text)):
            found.append("internet address")
        for kind, expressions in (("phone number", (docs.PHONE,)), ("street address", docs.STREETS)):
            if any(self._new(match.group(0)) for e in expressions for match in re.finditer(e, text)):
                found.append(kind)
        if any("noreply" not in email.lower() and self._new(email) for email in docs.personal_emails(text)):
            found.append("email")
        return found

    @staticmethod
    def _public_addresses(text):
        for match in [*_IPV4.finditer(text), *_IPV6.finditer(text)]:
            try:
                address = ipaddress.ip_address(match.group(0))
            except ValueError:
                continue
            if address.is_global and not address.is_multicast and match.group(0) not in docs._PUBLIC:
                yield match.group(0)


class Check:
    def __init__(self, words):
        self.words, self.findings = words, []

    def text(self, place, text):
        """Checks each line of `text`, then all of it, which finds a word broken over two lines."""
        by_line = [(kind, f"{place}, line {number}")
                   for number, line in enumerate(text.splitlines(), 1) for kind in self.words.kinds(line)]
        self.findings.extend(by_line)
        self.findings.extend((kind, place) for kind in self.words.kinds(text)
                             if kind not in {found for found, _ in by_line})

    def commit(self, sha):
        short = sha[:9]
        self.text(f"message of commit {short}", git("log", "-1", "--format=%B", sha))
        # A merge is compared with the merge git would have made, so only what was written by hand shows.
        show = ["show", "--format=", "--diff-merges=remerge", "-M", "--no-color", "--no-ext-diff", "--no-textconv"]
        fields = git(*show, "--name-status", "-z", sha).split("\0")
        number = 0
        while number < len(fields) - 1:
            status, renamed = fields[number].lstrip("\n"), fields[number].lstrip("\n")[:1] in ("R", "C")
            path = fields[number + (2 if renamed else 1)]
            number += 3 if renamed else 2
            if status.startswith("D"):
                continue
            kinds = self.words.kinds(path)
            # A name that holds a finding is not repeated, and neither is one in a place further down.
            shown = f"a file whose name is withheld (commit {short})" if kinds else path
            if status[:1] in ("A", "R", "C"):
                self.findings.extend((kind, f"name of {shown}") for kind in kinds)
            old = [fields[number - 2]] if renamed else []
            patch = git(*show, "--patch", "--unified=0", "--src-prefix=a/", "--dst-prefix=b/", sha, "--",
                        *[f":(top,literal){name}" for name in [*old, path]])
            self.added(shown, f"(commit {short})", patch)

    def added(self, path, where, patch):
        line = None
        for text in patch.split("\n"):
            hunk = _HUNK.match(text)
            if hunk:
                line = int(hunk.group(1))
            elif text.startswith("diff --git "):
                line = None
            elif line is not None and text.startswith("+"):
                self.findings.extend((kind, f"{path}:{line} {where}") for kind in self.words.kinds(text[1:]))
                line += 1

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


def excluded_from(remote):
    """Commits that are public already, or on `remote`."""
    return [BASELINE, f"--remotes={remote}"] if remote in git("remote").split() else [BASELINE]


def pre_push(check, remote, url, lines):
    pushed = []
    for line in lines:
        local_ref, local, remote_ref, old = line.split()
        if NO_COMMIT.fullmatch(local):
            continue
        excluded = excluded_from(remote)
        if not NO_COMMIT.fullmatch(old) and git("cat-file", "-t", old, ok=(0, 128)).strip():
            excluded.append(old)
        name = remote_ref.removeprefix("refs/heads/").removeprefix("refs/tags/")
        check.ref(local, name, excluded)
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
    check = Check(Words(docs.load_rules(docs.PRIVATE_SPACE), Baseline(BASELINE)))
    if arguments.pre_push:
        pre_push(check, *arguments.pre_push, sys.stdin.read().splitlines())
    elif arguments.pr_title is not None or arguments.pr_body_file:
        try:
            body = arguments.pr_body_file.read_text(encoding="utf-8") if arguments.pr_body_file else ""
        except (OSError, UnicodeError):
            raise Unchecked("the pull request body could not be read") from None
        check.pull_request(arguments.pr_title or "", body)
    else:
        for ref in arguments.refs or ["HEAD"]:
            name = git("rev-parse", "--abbrev-ref", ref).strip() or ref
            check.ref(git("rev-parse", "--verify", "--quiet", ref).strip(), name, excluded_from("origin"))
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
    parser.add_argument("--pr-body-file", type=pathlib.Path)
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
