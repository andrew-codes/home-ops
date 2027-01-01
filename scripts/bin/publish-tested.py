#!/usr/bin/env python3
"""Decide whether a main merge can reuse its pull request's tests and coverage."""

import json
import os
import pathlib
import re
import shutil
import subprocess


REQUIRED = ("Verify PR - Tests", "Verify PR - Package")


def git_output(*args):
    return subprocess.run(["git", *args], check=True, capture_output=True, text=True, timeout=120).stdout.strip()


def gh_output(*args):
    return subprocess.run(["gh", *args], check=True, capture_output=True, text=True, timeout=120).stdout


def decide(commit, repository, coverage):
    try:
        parents = git_output("rev-list", "--parents", "-n", "1", commit).split()
        if len(parents) != 3:
            return False
        tree = git_output("rev-parse", f"{commit}^{{tree}}")
        if not tree or tree != git_output("rev-parse", f"{parents[2]}^{{tree}}"):
            return False

        pages = json.loads(gh_output("api", "--paginate", "--slurp",
                                    f"repos/{repository}/commits/{parents[2]}/check-runs?per_page=100"))
        if not isinstance(pages, list) or not pages:
            return False
        checks = []
        for page in pages:
            if not isinstance(page, dict) or not isinstance(page.get("check_runs"), list):
                return False
            checks.extend(page["check_runs"])

        runs = []
        for name in REQUIRED:
            matches = [check for check in checks if isinstance(check, dict) and check.get("name") == name
                       and isinstance(check.get("app"), dict) and check["app"].get("id") == 15368]
            if len(matches) != 1 or matches[0].get("status") != "completed" or matches[0].get("conclusion") != "success":
                return False
            url = matches[0].get("details_url", "")
            match = re.fullmatch(r"https://github\.com/" + re.escape(repository) + r"/actions/runs/(\d+)/job/\d+", url)
            if not match:
                return False
            runs.append(match.group(1))
        if runs[0] != runs[1]:
            return False

        shutil.rmtree(coverage, ignore_errors=True)
        coverage.mkdir(parents=True)
        gh_output("run", "download", runs[0], "--repo", repository, "--dir", str(coverage),
                  "--pattern", "coverage-part-*")
        all_reports = []
        for part in (1, 2):
            folder = coverage / f"coverage-part-{part}"
            reports = sorted(path for path in folder.rglob("lcov.info") if path.is_file() and path.stat().st_size > 0)
            if (folder / "coverage-tree.txt").read_text().strip() != tree or not reports:
                return False
            all_reports.extend(reports)
        destination = coverage / "reports"
        destination.mkdir()
        for number, report in enumerate(all_reports):
            shutil.copyfile(report, destination / f"coverage-{number}.info")
        return True
    except (OSError, ValueError, TypeError, KeyError, subprocess.SubprocessError):
        return False


def main():
    coverage = pathlib.Path(os.environ["RUNNER_TEMP"]) / "verified-coverage"
    skip = decide(os.environ["GITHUB_SHA"], os.environ["GITHUB_REPOSITORY"], coverage)
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
        print(f"skip={'true' if skip else 'false'}", file=output)
    print("Reusing the pull request tests and coverage." if skip else "Running the full tests.")


if __name__ == "__main__":
    main()
