"""scripts/bin/push-check.py, run by a real `git push` in a throwaway repository, over the stand-in `twg` that
docs-check.test.py owns. Every private value here is made up.

The intent is the owner's ask: new details about their home never reach the public repository.
"""

import importlib.util
import itertools
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "packages/test-leftovers"))
import leftovers

leftovers.begin()
_SPEC = importlib.util.spec_from_file_location("docs_check_test", pathlib.Path(__file__).with_name("docs-check.test.py"))
docs_test = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(docs_test)

SCRIPTS = ("push-check.py", "docs-check.py", "install-push-check.mjs")
# The listed words: a family name today's files hold, a street and a place they do not, and a phone number.
KEPT, STREET, AREA = "Quillfeather", "Thimbleberry", "Marigold Hollow"
WORDS = [KEPT, STREET, AREA, "+1 (202) 555-0142"]
# Built from parts, so that this file passes the check it tests.
PUBLIC_ADDRESS, BASELINE_ADDRESS = ".".join(["93", "184", "216", "34"]), ".".join(["93", "184", "216", "99"])
EXCLUDED = "apps/tailscale/tests/test_textfile_metrics.py"

GH = r'''#!/usr/bin/env python3
import json, os, pathlib, sys

site = json.loads(pathlib.Path(os.environ["SITE"]).read_text())
if site.get("gh") == "broken":
    sys.exit(1)
branch = sys.argv[2].split(":", 1)[1]
print(json.dumps([p for p in site.get("pulls", []) if p["branch"].replace("/", "%2F") == branch]))
'''


class Repository(unittest.TestCase):
    """A clone with the check installed, its baseline its first commit, and a bare remote whose path reads as GitHub."""

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = pathlib.Path(folder.name)
        self.tools, self.clone = self.folder / "tools", self.folder / "clone"
        self.remote = self.folder / "github.com/someone/thing.git"
        self.tools.mkdir()
        for name, source in (("twg", docs_test.TWG), ("gh", GH)):
            (self.tools / name).write_text(source)
            (self.tools / name).chmod(0o755)
        # urllib's proxy settings, so that a broken gh does not send the test to GitHub.
        self.env = {**{k: v for k, v in os.environ.items() if k != "CI" and not k.startswith("GIT_")},
                    "PATH": f"{self.tools}{os.pathsep}{os.environ['PATH']}", "SITE": str(self.folder / "site.json"),
                    "HOME": str(self.folder), "https_proxy": "http://127.0.0.1:9", "GIT_CONFIG_NOSYSTEM": "1",
                    "GIT_AUTHOR_NAME": "T", "GIT_AUTHOR_EMAIL": "t@example.invalid",
                    "GIT_COMMITTER_NAME": "T", "GIT_COMMITTER_EMAIL": "t@example.invalid"}
        self.site = {"pages": {
            "2": {"space": "HOPRIVATE", "title": "Docs check word list",
                  "body": docs_test.code([*WORDS, "allow: thimbleberry-jam"])}}}
        self.save()
        self.git("init", "-q", "--bare", str(self.remote), cwd=self.folder)
        self.git("init", "-q", "-b", "main", str(self.clone), cwd=self.folder)
        (self.clone / "scripts/bin").mkdir(parents=True)
        for name in SCRIPTS:
            shutil.copy(ROOT / "scripts/bin" / name, self.clone / "scripts/bin" / name)
        self.write("family.md", f"The {KEPT} house. Test server {BASELINE_ADDRESS}.\n")
        self.write(EXCLUDED, f"journal = '{PUBLIC_ADDRESS}'\n")
        self.commit("start")
        self.baseline = self.git("rev-parse", "HEAD")
        self.git("remote", "add", "origin", str(self.remote))
        self.git("push", "-q", "origin", "main")
        self.install()
        self.patch_baseline()

    def save(self):
        (self.folder / "site.json").write_text(json.dumps(self.site))

    def run_(self, args, cwd=None, **env):
        return subprocess.run(args, cwd=cwd or self.clone, env={**self.env, **env}, capture_output=True, text=True,
                              timeout=60)

    def git(self, *args, cwd=None):
        done = self.run_(["git", *args], cwd)
        self.assertEqual(done.returncode, 0, done.stderr)
        return done.stdout.strip()

    def write(self, name, content):
        path = self.clone / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content)

    def commit(self, message):
        self.git("add", "-A")
        self.git("commit", "-q", "--allow-empty", "-m", message)

    def install(self, **env):
        return self.run_(["node", "scripts/bin/install-push-check.mjs"], **env)

    def patch_baseline(self):
        """The real baseline is a commit of this repository, which the throwaway one does not have."""
        script = self.clone / ".git/home-ops-push-check/push-check.py"
        lines = [f'BASELINE = "{self.baseline}"' if line.startswith("BASELINE = ") else line
                 for line in script.read_text().split("\n")]
        script.write_text("\n".join(lines))

    def branch(self, name="topic"):
        self.git("checkout", "-q", "-B", name, "main")

    def push(self, ref="topic"):
        done = self.run_(["git", "push", "origin", ref])
        return done.returncode, done.stderr + done.stdout

    def on_remote(self, ref):
        return ref in self.git("ls-remote", "origin")

    def assert_passes(self, ref="topic"):
        status, output = self.push(ref)
        self.assertEqual(status, 0, output)
        self.assertTrue(self.on_remote(ref))

    def assert_refused(self, kind, place, hidden, ref="topic"):
        status, output = self.push(ref)
        self.assertNotEqual(status, 0, output)
        self.assertRegex(output, rf"(?m)^  {kind}: {place}")
        for line in output.splitlines():
            # git names the ref it could not push; the check's own lines never hold what matched.
            if line.startswith(("  ", "push check")):
                self.assertNotIn(hidden.lower(), line.lower())
        self.assertFalse(self.on_remote(ref))


class Pushes(Repository):
    def test_a_clean_push_passes_with_what_today_s_files_already_hold(self):
        self.branch()
        self.write("notes.md", f"{KEPT} at 10.1.2.3, documented at 203.0.113.7, {BASELINE_ADDRESS}.\n"
                               "Co-Authored-By: a <noreply" + "@" + "anthropic.com>\nthimbleberry-jam\n")
        self.commit(f"docs: note about {KEPT}")
        self.assert_passes()

    def test_a_changed_line_is_named_by_file_and_line(self):
        self.branch()
        self.write("notes.md", f"one\ntwo\nnear {STREET} today\n")
        self.commit("docs: add notes")
        self.assert_refused("private word", r"notes\.md:3 \(commit ", STREET)

    def test_a_new_file_s_name_is_withheld(self):
        self.branch()
        self.write(f"docs/{STREET}.md", "nothing\n")
        self.commit("docs: add a file")
        self.assert_refused("private word", r"name of a file whose name is withheld \(commit ", STREET)

    def test_a_word_a_later_commit_removes_is_still_published_so_refused(self):
        self.branch()
        self.write("notes.md", f"near {STREET}\n")
        self.commit("docs: add notes")
        self.write("notes.md", "nothing\n")
        self.commit("docs: tidy")
        self.assert_refused("private word", r"notes\.md:1 ", STREET)

    def test_what_a_merge_adds_by_hand_is_read(self):
        self.branch("side")
        self.write("side.md", "side\n")
        self.commit("docs: side")
        self.branch()
        self.write("here.md", "here\n")
        self.commit("docs: here")
        self.git("merge", "-q", "--no-ff", "--no-commit", "side")
        self.write("side.md", f"side near {STREET}\n")
        self.commit("merge side")
        self.assert_refused("private word", r"side\.md:1 ", STREET)

    def test_each_private_value_the_ask_names_is_refused(self):
        values = {"phone number": "(202) 555" + "-0199", "street address": "742 Evergreen" + " Terrace",
                  "email": "sam.rivers" + "@" + "mailbox.org", "internet address": PUBLIC_ADDRESS}
        for kind, value in values.items():
            with self.subTest(kind):
                self.branch()
                self.write("notes.md", f"value {value}\n")
                self.commit("docs: add notes")
                self.assert_refused(kind, r"notes\.md:1 ", value)

    def test_a_word_broken_over_two_lines_of_a_message_is_refused(self):
        self.branch()
        self.commit("docs: walk to Marigold\nHollow")
        self.assert_refused("private word", "message of commit ", AREA)

    def test_an_annotated_tag_s_message_is_read(self):
        self.git("tag", "-a", "v1", "-m", f"released near {STREET}")
        self.assert_refused("private word", "tag message", STREET, ref="v1")

    def test_the_open_pull_request_s_text_is_read(self):
        self.branch()
        self.commit("docs: nothing")
        self.site["pulls"] = [{"branch": "topic", "title": "docs: nothing", "body": f"one\nthe {STREET} project"}]
        self.save()
        self.assert_refused("private word", "pull request body, line 2", STREET)

    def test_a_branch_the_check_never_saw_is_checked_by_the_installed_copy(self):
        self.branch()
        shutil.rmtree(self.clone / "scripts")
        self.write("notes.md", f"near {STREET}\n")
        self.commit("docs: remove scripts")
        self.assert_refused("private word", r"notes\.md:1 ", STREET)


class BeforePublishing(Repository):
    def check(self, *args):
        done = self.run_([sys.executable, str(self.clone / ".git/home-ops-push-check/push-check.py"), *args])
        return done.returncode, done.stdout + done.stderr

    def test_pull_request_text_is_read_before_it_is_opened(self):
        body = self.folder / "body.md"
        body.write_text(f"For the {STREET} project.\n")
        status, output = self.check("--pr-title", "docs: notes", "--pr-body-file", str(body))
        self.assertEqual(status, 1, output)
        self.assertIn("private word: pull request body, line 1", output)
        self.assertNotIn(STREET.lower(), output.lower())

    def test_a_local_branch_can_be_checked_without_pushing_it(self):
        self.branch()
        self.commit(f"docs: near {STREET}")
        self.git("checkout", "-q", "main")
        status, output = self.check("topic")
        self.assertEqual(status, 1, output)
        self.assertIn("private word: message of commit ", output)
        self.assertEqual(self.check("main")[0], 0)


class Installing(Repository):
    def test_another_pre_push_hook_is_left_alone(self):
        hook = self.clone / ".git/hooks/pre-push"
        hook.write_text("#!/bin/sh\nexit 0\n")
        done = self.install()
        self.assertNotEqual(done.returncode, 0)
        self.assertEqual(hook.read_text(), "#!/bin/sh\nexit 0\n")

    def test_a_ci_job_gets_no_hook(self):
        hook = self.clone / ".git/hooks/pre-push"
        hook.unlink()
        self.assertEqual(self.install(CI="true").returncode, 0)
        self.assertFalse(hook.exists())


class EveryPlace(Repository):
    """Bounded check: a listed word that today's files lack is refused and never printed, in every place a push
    publishes text and in every way of writing it."""

    FORMS = {"as listed": AREA, "upper case": AREA.upper(), "hyphenated": AREA.replace(" ", "-"),
             "underscored": AREA.lower().replace(" ", "_")}

    def place(self, place, word):
        """Puts `word` in one place of a new topic branch and returns the ref to push."""
        if place == "branch name":
            self.branch(f"topic-{word.replace(' ', '-')}")
            self.commit("docs: nothing")
            return f"topic-{word.replace(' ', '-')}"
        self.branch()
        if place == "added line":
            self.write("notes.md", f"at {word}.\n")
        if place == "edited line":
            self.write("family.md", f"The {KEPT} house at {word}.\n")
        if place == "file name":
            self.write(f"notes/{word}.md", "x\n")
        if place == "renamed file":
            self.git("mv", "family.md", f"{word}.md")
        self.commit(f"docs: at {word}" if place == "commit subject" else "docs: notes")
        if place == "commit body":
            self.git("commit", "-q", "--allow-empty", "--amend", "-m", "docs: notes", "-m", f"At {word}.")
        if place == "tag name":
            self.git("tag", "-f", word.replace(" ", "-"))
            return word.replace(" ", "-")
        return "topic"

    def test_every_place_and_form(self):
        places = ("added line", "edited line", "file name", "renamed file", "commit subject", "commit body",
                  "branch name", "tag name")
        for place, (form, word) in itertools.product(places, self.FORMS.items()):
            with self.subTest(place=place, form=form):
                self.git("checkout", "-q", "-f", "main")
                ref = self.place(place, word)
                status, output = self.push(ref)
                self.assertNotEqual(status, 0, output)
                ours = [line for line in output.splitlines() if line.startswith(("  ", "push check"))]
                self.assertTrue(any(line.startswith("  private word:") for line in ours), output)
                for line in ours:
                    self.assertNotIn("marigold", line.lower())
                self.assertFalse(self.on_remote(ref))


class NothingUnread(Repository):
    """Bounded check: a clean push is refused whenever any one read the check needs fails."""

    def refused(self):
        status, output = self.push()
        self.assertNotEqual(status, 0, output)
        self.assertIn("NOT CHECKED", output)
        self.assertNotIn("10.20.30.40", output)
        self.assertFalse(self.on_remote("topic"))

    def test_every_failed_read_refuses_the_push(self):
        self.branch()
        self.write("notes.md", "nothing\n")
        self.commit("docs: notes")
        real = shutil.which("git")
        log, fail = self.folder / "git.calls", self.folder / "git.fail"
        # Stands between the hook and git, and fails the one call whose number is in git.fail.
        (self.tools / "git").write_text(
            f'#!/bin/sh\ncase "$*" in "-c core.quotePath=false "*)\n  echo x >> {log}\n'
            f'  if [ "$(wc -l < {log})" -eq "$(cat {fail})" ]; then echo 10.20.30.40 >&2; exit 2; fi;;\nesac\n'
            f'exec {real} "$@"\n')
        (self.tools / "git").chmod(0o755)
        # git puts its own programs first on a hook's search path, so the hook is told where to look.
        hook = self.clone / ".git/hooks/pre-push"
        hook.write_text(hook.read_text().replace("\nscript=", f'\nPATH="{self.tools}:$PATH"\nscript='))
        fail.write_text("0")
        done = self.run_(["git", "push", "--dry-run", "origin", "topic"])
        self.assertEqual(done.returncode, 0, done.stderr)
        calls = len(log.read_text().splitlines())
        self.assertGreater(calls, 10)
        for number in range(1, calls + 1):
            with self.subTest(git_call=number):
                log.unlink()
                fail.write_text(str(number))
                # `git cat-file` asking whether the remote's old commit is here may fail: the check then reads more.
                self.refused()
        (self.tools / "git").unlink()
        for number, way in itertools.product(range(2), ("status", "garbage", "refused", "shape")):
            with self.subTest(twg_call=number, way=way):
                pathlib.Path(self.env["SITE"] + ".calls").unlink(missing_ok=True)
                self.site.update(fail=[number, way], leak="10.20.30.40")
                self.save()
                self.refused()
        del self.site["fail"]
        for name, change in (("no word list", {"pages": {}}), ("pull request unreadable", {"gh": "broken"})):
            with self.subTest(name):
                saved = dict(self.site)
                self.site.update(change)
                self.save()
                self.refused()
                self.site = saved
        with self.subTest("no baseline"):
            self.save()
            self.baseline = "f" * 40
            self.patch_baseline()
            self.refused()


if __name__ == "__main__":
    unittest.main()
