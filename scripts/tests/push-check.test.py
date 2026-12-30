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
# The patterns docs-check.py reads, which an installed hook does not copy.
SHARED_RULES = "deployments/production/docs-watch/docs_rules.py"
# The listed words: a family name, its domain and a machine today's files hold, a street and a place they do not, and
# a phone number and an email.
KEPT, MACHINE, STREET, AREA = "Quillfeather", "Gizmoforge", "Thimbleberry", "Marigold Hollow"
DOMAIN, POOL = "quillfeather.example", "tank/gizmo"
WORDS = [KEPT, DOMAIN, MACHINE, STREET, AREA, "+1 (202) 555-0142", "pat@quillfeather.example",
         POOL]
# Built from parts, so that this file passes the check it tests.
PUBLIC_ADDRESS, BASELINE_ADDRESS = ".".join(["93", "184", "216", "34"]), ".".join(["93", "184", "216", "99"])
LISTED_EMAIL = "pat@quillfeather.example"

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
        self.write("family.md", f"The {KEPT} house, {LISTED_EMAIL}, {BASELINE_ADDRESS}.\n")
        self.write("apps/gizmoforge/README.md", f"{MACHINE} keeps its files in {POOL}\n")
        self.commit("start")
        self.baseline = self.git("rev-parse", "HEAD")
        self.publish_check(self.baseline)
        self.git("remote", "add", "origin", str(self.remote))
        self.git("push", "-q", "origin", "main")
        self.assertEqual(self.install().returncode, 0)

    def publish_check(self, baseline):
        """Commits the check with `baseline` in place of this repository's own, which a throwaway one does not have."""
        (self.clone / "scripts/bin").mkdir(parents=True, exist_ok=True)
        for name in SCRIPTS:
            shutil.copy(ROOT / "scripts/bin" / name, self.clone / "scripts/bin" / name)
        (self.clone / SHARED_RULES).parent.mkdir(parents=True, exist_ok=True)
        shutil.copy(ROOT / SHARED_RULES, self.clone / SHARED_RULES)
        script = self.clone / "scripts/bin/push-check.py"
        # The approved words are this repository's own, so the made-up family and machine stand in for them.
        ours = {"BASELINE": f'"{baseline}"', "APPROVED": repr({KEPT.lower(), DOMAIN, MACHINE.lower()})}
        script.write_text("\n".join(f"{name} = {ours[name]}" if (name := line.split(" = ")[0]) in ours else line
                                    for line in script.read_text().split("\n")))
        self.commit("add the check")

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
        self.assertNotIn(hidden.lower(), output.lower())
        self.assertFalse(self.on_remote(ref))
        return output


class Pushes(Repository):
    def test_a_clean_push_passes_with_the_names_today_s_files_already_hold(self):
        self.branch()
        self.write("notes.md", f"{KEPT} on {MACHINE} at 10.1.2.3, documented at 203.0.113.7, all of 2000::/3, call (202) 555-0199.\n"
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
        cases = (
            ("phone number", "(202) 555" + "-4199"),
            ("phone number", "+44 " + "20 555 0199"),
            ("street address", "742 Evergreen" + " Terrace"),
            ("email", "sam.rivers" + "@" + "mailbox.org"),
            ("internet address", PUBLIC_ADDRESS),
            # Today's files holding these two lets neither stand.
            ("internet address", BASELINE_ADDRESS),
            ("private word", LISTED_EMAIL),
        )
        for kind, value in cases:
            with self.subTest(kind):
                self.branch()
                self.write("notes.md", f"value {value}\n")
                self.commit("docs: add notes")
                self.assert_refused(kind, r"notes\.md:1 ", value)

    def test_a_word_broken_over_two_lines_of_a_message_is_refused(self):
        self.branch()
        self.commit("docs: walk to Marigold\nHollow")
        self.assert_refused("private word", "message of commit ", AREA)

    def test_a_word_broken_over_two_lines_of_a_file_is_refused(self):
        self.branch()
        self.write("family.md", f"The {KEPT} house, {LISTED_EMAIL}, {BASELINE_ADDRESS}.\nnear Marigold\nHollow\n")
        self.commit("docs: add a place")
        self.assert_refused("private word", r"family\.md:[23] ", AREA)

    def test_lines_brought_together_are_read(self):
        for name, before, after in (
            ("reordered", "Hollow\none\nMarigold\n", "Marigold\nHollow\none\n"),
            ("a line between removed", "Marigold\nand\nHollow\n", "Marigold\nHollow\n"),
            ("over three lines", "one\n", "one\nMarigold\n\nHollow\n"),
        ):
            with self.subTest(name):
                self.git("checkout", "-q", "main")
                self.branch()
                self.git("checkout", "-q", "-B", "start")
                self.write("places.md", before)
                self.commit("docs: places")
                # The starting text is taken as published, so only the change to it is new.
                self.git("push", "-q", "--no-verify", "-f", "origin", "start")
                self.git("checkout", "-q", "-B", "topic")
                self.write("places.md", after)
                self.commit("docs: change the places")
                self.assert_refused("private word", r"places\.md:\d ", AREA)

    def test_each_half_of_a_merge_can_bring_one_word_of_a_phrase(self):
        self.branch()
        self.write("places.md", "one\ntwo\nthree\n")
        self.commit("docs: places")
        self.git("push", "-q", "--no-verify", "origin", "topic")
        self.git("checkout", "-q", "-b", "side")
        self.write("places.md", "one\nHollow\nthree\n")
        self.commit("docs: one half")
        self.git("checkout", "-q", "topic")
        self.write("places.md", "Marigold\ntwo\nthree\n")
        self.commit("docs: the other half")
        self.git("push", "-q", "--no-verify", "origin", "side", "topic")
        self.run_(["git", "merge", "-q", "--no-commit", "side"])
        self.write("places.md", "Marigold\nHollow\nthree\n")
        self.commit("merge side")
        status, output = self.push()
        self.assertNotEqual(status, 0, output)
        self.assertRegex(output, r"(?m)^  private word: places\.md:\d ")

    def test_a_line_number_survives_utf_16_and_url_escapes(self):
        for name, encoding, content in (
            # U+0A05 holds the byte that ends a line.
            ("wide.txt", "utf-16", f"\u0a05\u0a05\nnear {STREET}\n"),
            # Every letter escaped, so that only the decoded text holds the word.
            ("escaped.txt", "utf-8", "a%0Ab%0Ac\nnear " + "".join(f"%{ord(c):02X}" for c in STREET) + "\n"),
        ):
            with self.subTest(name):
                self.branch()
                (self.clone / name).write_text(content, encoding=encoding)
                self.commit("docs: add a file")
                output = self.assert_refused("private word", rf"{name}:2 ", STREET)
                self.assertIn("REFUSED, 1 findings", output)

    def test_a_file_with_the_same_content_as_another_is_judged_by_its_own_change(self):
        self.git("checkout", "-q", "main")
        self.write("old.md", f"{STREET}\n")
        self.write("new.md", "nothing\n")
        self.commit("docs: before the check saw them", )
        self.git("push", "-q", "--no-verify", "origin", "main")
        self.branch()
        self.write("old.md", f"{STREET}\nmore\n")
        self.write("new.md", f"{STREET}\nmore\n")
        self.commit("docs: change both")
        status, output = self.push()
        self.assertNotEqual(status, 0, output)
        self.assertRegex(output, r"(?m)^  private word: new\.md:1 ")
        self.assertNotIn("old.md", output)

    def test_a_listed_path_may_stay_in_files_and_nowhere_else(self):
        self.branch()
        self.write("notes.md", f"copy to {POOL}\n")
        self.commit("docs: add notes")
        self.assert_passes()
        self.commit(f"docs: move to {POOL}")
        status, output = self.push()
        self.assertNotEqual(status, 0, output)
        self.assertRegex(output, r"(?m)^  private word: message of commit ")
        done = self.run_(["python3", "scripts/bin/push-check.py", "--pr-title", f"docs: {POOL}"])
        self.assertEqual(done.returncode, 1, done.stderr)

    def test_a_folder_s_or_a_listed_domain_s_name_does_not_let_a_word_stand(self):
        folder, label = "Brindlewood", "Fernhollow"
        self.site["pages"]["2"]["body"] = docs_test.code([*WORDS, folder, label, f"{label.lower()}.example"])
        self.save()
        self.git("checkout", "-q", "main")
        self.write(f"apps/{folder.lower()}/README.md", f"{folder}, and {label}\n")
        self.commit("docs: before the check saw them")
        self.publish_check(self.git("rev-parse", "HEAD"))
        self.git("push", "-q", "--no-verify", "origin", "main")
        for word in (folder, label):
            with self.subTest(word):
                # A branch each, so that one push that gets through does not fail the next for another reason.
                branch = f"topic-{len(word)}"
                self.branch(branch)
                self.write("notes.md", f"the {word}\n")
                self.commit("docs: add notes")
                self.assert_refused("private word", r"notes\.md:1 ", word, ref=branch)

    def test_an_old_block_of_repeated_lines_between_changed_lines_is_not_new(self):
        self.git("checkout", "-q", "main")
        block = f"same\nnear {STREET}\n" * 150
        self.write("long.md", "title\n" + block + "end\n")
        self.commit("docs: a long list")
        self.git("push", "-q", "--no-verify", "origin", "main")
        self.branch()
        # Changed at both ends, so that no line that is in the file only once borders the block.
        self.write("long.md", "new title\n" + block + "new end\n")
        self.commit("docs: retitle")
        self.assert_passes()

    def test_a_symbolic_link_s_target_is_read(self):
        self.branch()
        (self.clone / "link").symlink_to(f"notes/{STREET}")
        self.commit("docs: add a link")
        self.assert_refused("private word", r"link:1 ", STREET)

    def test_a_street_today_s_files_hold_is_still_refused(self):
        self.git("checkout", "-q", "main")
        self.write("old.md", f"{STREET}\n")
        self.commit("docs: an old mention")
        self.publish_check(self.git("rev-parse", "HEAD"))
        self.git("push", "-q", "--no-verify", "origin", "main")
        self.branch()
        self.write("notes.md", f"at {STREET}\n")
        self.commit("docs: add notes")
        self.assert_refused("private word", r"notes\.md:1 ", STREET)

    def test_deleting_a_branch_needs_no_word_list(self):
        self.branch()
        self.commit("docs: nothing")
        self.assert_passes()
        self.site["pages"] = {}
        self.save()
        self.git("push", "-q", "origin", ":topic")
        self.assertFalse(self.on_remote("topic"))

    def test_utf_16_text_is_read(self):
        for mark, encoding in (("with a mark", "utf-16"), ("without one", "utf-16-le")):
            with self.subTest(mark):
                self.branch()
                (self.clone / "notes.ps1").write_bytes(f"one\r\nnear {STREET}\r\n".encode(encoding))
                self.commit("docs: add a script")
                self.assert_refused("private word", r"notes\.ps1:2 ", STREET)

    def test_a_merge_of_three_is_read(self):
        for name in ("one", "two"):
            self.branch(name)
            self.write(f"{name}.md", f"{name}\n")
            self.commit(f"docs: {name}")
        self.branch()
        self.git("merge", "-q", "--no-ff", "--no-commit", "one", "two")
        self.write("two.md", f"two near {STREET}\n")
        self.commit("merge both")
        self.assert_refused("private word", r"two\.md:1 ", STREET)

    def test_a_tracking_ref_does_not_stand_for_what_the_destination_has(self):
        self.branch()
        self.commit(f"docs: near {STREET}")
        self.git("update-ref", "refs/remotes/origin/topic", "HEAD")
        self.commit("docs: nothing")
        self.assert_refused("private word", "message of commit ", STREET)

    def test_an_annotated_tag_s_message_is_read(self):
        self.git("tag", "-a", "v1", "-m", f"released near {STREET}")
        self.assert_refused("private word", "tag message", STREET, ref="v1")

    def test_the_open_pull_request_s_text_is_read(self):
        self.branch()
        self.commit("docs: nothing")
        self.site["pulls"] = [{"branch": "topic", "title": "docs: nothing", "body": f"one\nthe {STREET} project"}]
        self.save()
        self.assert_refused("private word", "pull request body, line 2", STREET)

    def test_a_branch_cannot_weaken_the_check_of_its_own_push(self):
        self.branch()
        (self.clone / "scripts/bin/push-check.py").write_text("raise SystemExit(0)\n")
        (self.clone / SHARED_RULES).write_text("raise SystemExit(0)\n")
        self.write("notes.md", f"near {STREET}\n")
        self.commit("chore: change the check")
        self.assertEqual(self.install().returncode, 0)
        # The hook's copy of the check goes where TMPDIR says, and inside the checkout it sits beside the branch's files.
        (self.clone / "tmp").mkdir()
        for temporary in (self.folder, self.clone / "tmp"):
            with self.subTest(temporary=temporary.name):
                self.env["TMPDIR"] = str(temporary)
                self.assert_refused("private word", r"notes\.md:1 ", STREET)


class BeforePublishing(Repository):
    def check(self, *args):
        done = self.run_([sys.executable, str(self.clone / "scripts/bin/push-check.py"), *args])
        return done.returncode, done.stdout + done.stderr

    def test_pull_request_text_is_read_before_it_is_opened(self):
        body = self.folder / "body.md"
        body.write_text(f"For the {STREET} project.\n")
        status, output = self.check("--pr-title", "docs: notes", "--pr-body-file", str(body))
        self.assertEqual(status, 1, output)
        self.assertIn("private word: pull request body file 1, line 1", output)
        self.assertNotIn(STREET.lower(), output.lower())

    def test_the_squash_message_is_read_beside_the_body(self):
        body, squash = self.folder / "body.md", self.folder / "squash.md"
        body.write_text("Clean.\n")
        squash.write_text(f"For the {STREET} project.\n")
        status, output = self.check("--pr-title", "docs: notes", "--pr-body-file", str(body),
                                    "--pr-body-file", str(squash))
        self.assertEqual(status, 1, output)
        self.assertIn("private word: pull request body file 2, line 1", output)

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

    def test_a_clone_without_the_check_on_origin_main_is_told_it_is_not_protected(self):
        hook = self.clone / ".git/hooks/pre-push"
        hook.unlink()
        # A tracking ref from before the check reached main, which only the documented fetch brings up to date.
        self.git("update-ref", "refs/remotes/origin/main", self.baseline)
        done = self.install()
        self.assertNotEqual(done.returncode, 0)
        self.assertIn("git fetch origin main", done.stderr)
        self.assertFalse(hook.exists())
        self.git("fetch", "-q", "origin", "main")
        self.assertEqual(self.install().returncode, 0)
        self.branch()
        self.write("notes.md", f"near {STREET}\n")
        self.commit("docs: add notes")
        self.assert_refused("private word", r"notes\.md:1 ", STREET)

    def test_a_ci_job_gets_no_hook(self):
        hook = self.clone / ".git/hooks/pre-push"
        hook.unlink()
        self.assertEqual(self.install(CI="true").returncode, 0)
        self.assertFalse(hook.exists())

    def test_a_push_that_is_reading_the_hook_keeps_all_of_it_while_it_is_installed_again(self):
        # The ask: refuse a push that holds a private word. Git passes an empty hook, so a hook rewritten in place
        # would let a push that lands during an install through unchecked.
        hook = self.clone / ".git/hooks/pre-push"
        older = hook.read_text() + "# an older version\n"
        hook.write_text(older)
        with hook.open() as running:
            self.assertEqual(self.install().returncode, 0)
            self.assertEqual(running.read(), older)
        self.assertNotIn("an older version", hook.read_text())
        self.assertTrue(os.access(hook, os.X_OK))


class EveryPlace(Repository):
    """Bounded check: a listed word that today's files lack is refused and never printed, in each of the eight places
    and four forms below."""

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
                self.assertRegex(output, "(?m)^  private word:")
                self.assertNotIn("marigold", output.lower())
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
            f'#!/bin/sh\ncase "$*" in "--no-replace-objects "*)\n  echo x >> {log}\n'
            f'  if [ "$(wc -l < {log})" -eq "$(cat {fail})" ]; then echo 10.20.30.40 >&2; exit 2; fi;;\nesac\n'
            f'exec {real} "$@"\n')
        (self.tools / "git").chmod(0o755)
        # git puts its own programs first on a hook's search path, so the hook is told where to look.
        hook = self.clone / ".git/hooks/pre-push"
        hook.write_text(hook.read_text().replace("\nfolder=", f'\nPATH="{self.tools}:$PATH"\nfolder='))
        fail.write_text("0")
        done = self.run_(["git", "push", "--dry-run", "origin", "topic"])
        self.assertEqual(done.returncode, 0, done.stderr)
        calls = len(log.read_text().splitlines())
        self.assertGreater(calls, 10)
        for number in range(1, calls + 1):
            with self.subTest(git_call=number):
                log.unlink()
                fail.write_text(str(number))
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
        for name, baseline in (("no baseline", "f" * 40), ("no check on origin/main", None)):
            with self.subTest(name):
                self.save()
                self.git("checkout", "-q", "-B", "other", "main")
                if baseline:
                    self.publish_check(baseline)
                else:
                    self.git("rm", "-q", "-r", "scripts")
                    self.commit("remove the check")
                self.git("update-ref", "refs/remotes/origin/main", "HEAD")
                self.git("checkout", "-q", "topic")
                self.refused()


if __name__ == "__main__":
    unittest.main()
