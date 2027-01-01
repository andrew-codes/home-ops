"""Runs the docs check on every edit published to the Home Ops space, and hides what fails. See README.md.

Each run reads every page, title, comment and attachment that changed since it last read it whole, then the versions
published and replaced between runs. What fails is limited to the owner until it passes, when it gets its earlier
viewing settings back, or for a whiteboard or database, until someone gives them back. Findings go to VictoriaMetrics as
each is found, where the alert rules read them. The run fails when anything could not be read, hidden, restored or reported.

Nothing it prints, stores or sends holds page text: only IDs, version numbers, kinds and places. That includes errors,
so no message carries an answer's body or an exception's text.
"""

import base64
import datetime
import hashlib
import http.client
import json
import os
import pathlib
import re
import signal
import ssl
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

import docs_adf
import docs_rules
from docs_rules import Rules, Unchecked

WORD_LIST = "Docs check word list"
ACCEPTED = "Docs check accepted files"
# What the API reads the text of. The others have no readable content, so each version of one is hidden until someone
# reads it and adds its key to the accepted files.
READABLE = ("page", "blogpost")
UNREADABLE = ("whiteboard", "database", "embed")
# The API gives no viewing settings for these, so a failing one can only be alerted.
UNHIDEABLE = ("embed",)
KINDS = (*READABLE, *UNREADABLE, "folder")
# The most of one attachment that is read, so one large file cannot run the pod out of memory.
MAX_FILE_BYTES = 32 * 1024 * 1024
# How often a read is sent when the connection drops or times out, or Confluence answers 429, so that one passing fault
# alerts nobody. Each more try adds up to the timeout to a run that must still finish in time for the next alert.
READ_ATTEMPTS = 2
READ_TIMEOUT_SECONDS = 60
# The most a run waits, over all its reads, because Confluence answered 429: half the time between two runs.
RETRY_WAIT_SECONDS = 60
# The wait after a 429 whose Retry-After is missing or is not a number of seconds.
UNNAMED_WAIT_SECONDS = 5
# The CronJob's activeDeadlineSeconds.
RUN_SECONDS = 330
# A connection that was refused, lost or timed out, or an answer cut short. A refused certificate or an answer that is
# not HTTP would fail the same way again.
TRANSIENT = (ConnectionError, TimeoutError, http.client.IncompleteRead, ssl.SSLEOFError)
# Each comment takes a call for its replies, so more than this might never be read within one run.
MAX_COMMENTS = 300
# How long a version that failed and was replaced before any run saw it keeps alerting.
REPLACED_ALERT_SECONDS = 3600
METRIC = "docs_check_failing"
# What a run can leave unfinished, and the words its alert then gives. The state holds, by content ID, how often a run
# has started it, its type and the version to name. History has no version: which one failed, if any, is not known.
PENDING = (("unfinished", "not read"), ("unfinished_history", "history not read"))
# Ends the kind of each of those alerts, which are up only while the state still holds the work.
OWED = "before a run's deadline"


class NoRedirectAuth(urllib.request.HTTPRedirectHandler):
    """An attachment download redirects to a media host, which must not get the token."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        new = super().redirect_request(req, fp, code, msg, headers, newurl)
        if new and urllib.parse.urlsplit(newurl).netloc != urllib.parse.urlsplit(req.full_url).netloc:
            new.remove_header("Authorization")
        return new


def seconds_left(job_name):
    """What is left of the run's Job. A CronJob ends a Job's name with the minute it scheduled it for, counted from
    1970, which is never after the Job's start, where the deadline counts from. A name with no such minute, or with one
    still to come, gives none."""
    scheduled = re.fullmatch(r"docs-watch-([0-9]{1,10})", job_name or "")
    since = time.time() - int(scheduled[1]) * 60 if scheduled else -1
    return RUN_SECONDS - since if since >= 0 else 0


class CutOff(BaseException):
    """Raised by the timer. Not an OSError or an Exception, which the libraries catch on their way to try again."""


def read_by(cutoff, read):
    """What `read` gives, or TimeoutError when `cutoff`, a time on the monotonic clock that a socket's timeout does not
    hold a read to, comes first. Nothing is sent from then on, and no answer counts that is complete only then. A read
    still going at the cutoff is interrupted where it is, which closes its connection; a name lookup only once it returns,
    and nothing is sent after it. Interrupting needs the main thread and SIGALRM: native Windows has none, and the job runs
    only on Linux."""

    def left():
        seconds = cutoff - time.monotonic()
        if seconds <= 0:
            raise TimeoutError
        return seconds

    left()
    answer = interrupted_after(left, read) if hasattr(signal, "SIGALRM") else read()
    left()
    return answer


def interrupted_after(left, read):
    def expire(signum, frame):
        raise CutOff

    def restore():
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, previous)

    previous = signal.signal(signal.SIGALRM, expire)
    # The timer can fire while it is being cleared, so the handler of CutOff is outside the cleanup, and clears again.
    try:
        try:
            signal.setitimer(signal.ITIMER_REAL, left())
            left()  # A pause before the timer took effect may have passed the cutoff.
            return read()
        finally:
            restore()
    except CutOff:
        restore()
        raise TimeoutError from None


class Confluence:
    def __init__(self, base, email, token, time_left=0):
        self.base = base.rstrip("/")
        self.authorization = "Basic " + base64.b64encode(f"{email}:{token}".encode()).decode()
        self.opener = urllib.request.build_opener(NoRedirectAuth)
        self.deadline, self.waited = time.monotonic() + time_left, 0
        # Whether a read stayed refused with 429, which fails the run even where the caller goes on without the answer.
        self.refused = False

    def wait_to_read_again(self, retry_after, longest_read):
        """Waits as long as a 429 asks, and gives the time the read after it has to end by. None, with no wait, when the
        run has no room for both."""
        named = (retry_after or "").strip()
        # A float, since Python refuses to make an int of thousands of digits.
        seconds = float(named) if named.isascii() and named.isdigit() else UNNAMED_WAIT_SECONDS
        # The read after the wait has to end before the deadline kills the run.
        cutoff = time.monotonic() + seconds + longest_read
        if self.waited + seconds > RETRY_WAIT_SECONDS or cutoff > self.deadline:
            return None
        # A sleep that runs late leaves the read less time, never a later end.
        time.sleep(seconds)
        self.waited += seconds
        return cutoff

    def call(self, what, method, path, body=None, raw=False):
        """`what` names the call in an error, so it is fixed text or an ID. `raw` gives a file's bytes, or None when it
        is larger than is read."""
        request = urllib.request.Request(self.base + path, method=method,
                                         data=None if body is None else json.dumps(body).encode())
        request.add_header("Authorization", self.authorization)
        request.add_header("Accept", "application/json")
        if body is not None:
            request.add_header("Content-Type", "application/json")

        def send():
            with self.opener.open(request, timeout=READ_TIMEOUT_SECONDS) as response:
                if raw:
                    # Unlike read(), a bounded read of a dropped body returns short without raising.
                    content = response.read(MAX_FILE_BYTES + 1)
                    if len(content) <= MAX_FILE_BYTES and response.length:
                        raise http.client.IncompleteRead(content, response.length)
                    return content if len(content) <= MAX_FILE_BYTES else None
                content = response.read()
            return json.loads(content) if content else content

        # A download is two requests, each with its own timeout.
        longest_read = READ_TIMEOUT_SECONDS * (2 if raw else 1)
        # Set once the job has waited for this read, which then has only the time the wait left for it.
        cutoff = None
        for attempt in range(1, READ_ATTEMPTS + 1):
            try:
                return send() if cutoff is None else read_by(cutoff, send)
            except urllib.error.HTTPError as error:
                error.close()
                # A download redirects to a media host, whose refusals are not Confluence's.
                if error.code == 429 and urllib.parse.urlsplit(error.url).netloc == urllib.parse.urlsplit(self.base).netloc:
                    # Only a read is sent again, after a wait as after a dropped connection.
                    if method == "GET" and attempt < READ_ATTEMPTS:
                        cutoff = self.wait_to_read_again(error.headers.get("Retry-After"), longest_read)
                        if cutoff is not None:
                            continue
                    self.refused = self.refused or method == "GET"
                failure = Unchecked(f"{what} failed with status {error.code}")
                failure.status = error.code
                raise failure from None
            except (OSError, http.client.HTTPException) as error:
                # urllib wraps what goes wrong while it connects and sends.
                cause = error.reason if isinstance(error, urllib.error.URLError) else error
                # Only a read is sent again: a write whose answer was lost may already have happened.
                if method != "GET" or attempt == READ_ATTEMPTS or not isinstance(cause, TRANSIENT):
                    self.refused = self.refused or cutoff is not None
                    raise Unchecked(f"{what} failed") from None
            except ValueError:
                raise Unchecked(f"{what} failed") from None

    def get(self, what, path, **query):
        return self.call(what, "GET", path + ("?" + urllib.parse.urlencode(query) if query else ""))

    def paged(self, what, path, **query):
        data = self.get(what, path, **query)
        seen = set()
        while True:
            if not isinstance(data, dict) or not isinstance(data.get("results"), list):
                raise Unchecked(f"{what} could not be read")
            yield from data["results"]
            following = (data.get("_links") or {}).get("next")
            if not following:
                return
            if following in seen:
                raise Unchecked(f"{what} did not end")
            seen.add(following)
            # The v1 search links are relative to the context path, the v2 ones hold it.
            data = self.call(what, "GET", following if following.startswith("/wiki/") else "/wiki" + following)


def digits(value):
    value = str(value)
    if not value.isdigit():
        raise Unchecked("an ID is not a number")
    return value


def attachment_id(content_id, item):
    value = str(item.get("id", ""))
    if not value.replace("att", "", 1).isdigit():
        raise Unchecked(f"an attachment of {content_id} has no usable ID")
    return value


def adf(what, item):
    try:
        value = item["body"]["atlas_doc_format"]["value"]
        if not isinstance(value, str):
            raise TypeError
    except (KeyError, TypeError):
        raise Unchecked(f"{what} has no body") from None
    return value


def code_lines(value):
    """The lines of a page's code blocks, which is where the word list and the accepted files are kept."""
    lines = []

    def walk(node):
        if node.get("type") == "codeBlock":
            lines.extend("".join(child.get("text", "") for child in node.get("content") or []).splitlines())
        for child in node.get("content") or []:
            walk(child)

    try:
        walk(json.loads(value))
    except (ValueError, AttributeError, TypeError, RecursionError):
        raise Unchecked("a page of the private space could not be parsed") from None
    return lines


class Check(docs_rules.Check):
    def document(self, value, label):
        document = docs_adf.Document(value, label)
        for place, text in document.segments:
            self.text(place, text)
        for place in document.outside:
            self.outside(place)
        for place in document.embeds:
            self.findings.append(("embedded content is not read", place))
        return document

    def kinds(self):
        """What an alert names: each kind with where on the page it was, and never a section's words."""
        return ", ".join(sorted({f"{kind} in {place.split(',')[0]}" for kind, place in self.findings}))


class Watch:
    def __init__(self, api, state_file, space_key, private_space_key, owner):
        self.api, self.state_file, self.owner = api, pathlib.Path(state_file), owner
        self.space_key, self.private_space_key = space_key, private_space_key
        self.state = self._load()
        self.failed = False

    # --- state --------------------------------------------------------------------------------------------------

    def _load(self):
        state = {"items": {}, "hidden": {}, "reported": [], "replaced": {}, "since": None, "unfinished": {},
                 "unfinished_history": {}, "covered": {}, "files": {}, "void_gone": []}
        try:
            state.update(json.loads(self.state_file.read_text()))
        except FileNotFoundError:
            pass
        return state

    def _save(self):
        temporary = self.state_file.with_suffix(".new")
        with temporary.open("w") as file:
            json.dump(self.state, file)
            file.flush()
            os.fsync(file.fileno())
        temporary.replace(self.state_file)

    def error(self, message):
        self.failed = True
        print(f"NOT CHECKED: {message}", flush=True)

    # --- what there is to read ------------------------------------------------------------------------------------

    def space_id(self, key):
        found = list(self.api.paged("the space", "/wiki/api/v2/spaces", keys=key))
        if len(found) != 1:
            raise Unchecked("a space is not there")
        return digits(found[0]["id"])

    def private_lines(self, space, title, required=True):
        found = list(self.api.paged("the private space", "/wiki/api/v2/pages",
                                    **{"space-id": space, "title": title, "body-format": "atlas_doc_format"}))
        if not found:
            if required:
                raise Unchecked("the private word list is not there")
            return []
        return code_lines(adf("a page of the private space", found[0]))

    def load_rules(self):
        private = self.space_id(self.private_space_key)
        words = self.private_lines(private, WORD_LIST)
        self.rules = Rules(words)
        accepted = [line.strip() for line in self.private_lines(private, ACCEPTED, required=False) if line.strip()]
        self.accepted = set(accepted)
        # A change to the patterns, the words or the accepted files makes every page one to read again.
        digest = hashlib.sha256(json.dumps([words, sorted(accepted)]).encode())
        for source in (docs_rules.__file__, docs_adf.__file__, __file__):
            digest.update(pathlib.Path(source).read_bytes())
        self.digest = digest.hexdigest()

    def listing(self):
        items = []
        for kind, collection in (("page", "pages"), ("blogpost", "blogposts")):
            for item in self.api.paged(f"the {collection}", f"/wiki/api/v2/spaces/{self.space}/{collection}", limit=250):
                items.append((kind, item))
        query = f'space="{self.space_key}" and type in (whiteboard,database,folder,embed)'
        for result in self.api.paged("the other content", "/wiki/rest/api/search", cql=query, limit=100,
                                     expand="content.version"):
            content = dict(result.get("content") or {})
            content["modified"] = result.get("lastModified")
            items.append((content.get("type"), content))
        return items

    def comments(self, collection, content_id):
        for surface in ("footer-comments", "inline-comments"):
            what = f"the comments of {content_id}"
            waiting = list(self.api.paged(what, f"/wiki/api/v2/{collection}/{content_id}/{surface}", limit=100,
                                          **{"body-format": "atlas_doc_format"}))
            while waiting:
                comment = waiting.pop(0)
                comment["surface"] = surface
                yield comment
                waiting.extend(self.api.paged(what, f"/wiki/api/v2/{surface}/{digits(comment['id'])}/children",
                                              limit=100, **{"body-format": "atlas_doc_format"}))

    # --- viewing settings ---------------------------------------------------------------------------------------

    def settings(self, collection, content_id):
        what = f"the viewing settings of {content_id}"
        path = f"/wiki/api/v2/{collection}/{content_id}"
        state = self.api.get(what, path + "/restriction-state").get("state")
        if state not in ("OPEN", "EDIT_RESTRICTED", "VIEW_RESTRICTED"):
            raise Unchecked(f"{what} could not be read")
        grants = [{"operation": one["operation"], "type": one["principal"]["principalType"],
                   "id": one["principal"]["principalId"]}
                  for one in self.api.paged(what, path + "/permissions", limit=250)]
        return {"state": state, "grants": sorted(grants, key=lambda g: (g["operation"], g["type"], g["id"]))}

    def set_grants(self, collection, content_id, grants, lock_out=False):
        what = f"the viewing settings of {content_id}"
        path = f"/wiki/api/v2/{collection}/{content_id}/permissions" + ("?allow-self-lockout=true" if lock_out else "")
        if not grants:
            # With no filter this removes every grant of the content, which is the point.
            self.api.call(what, "DELETE", path)
            return
        self.api.call(what, "PUT", path, {"permissions": [
            {"operation": operation,
             "principals": [{"principalType": g["type"], "principalId": g["id"]}
                            for g in grants if g["operation"] == operation]}
            for operation in ("read", "update") if any(g["operation"] == operation for g in grants)]})

    def set_state(self, collection, content_id, state, lock_out=False):
        self.api.call(f"the viewing settings of {content_id}", "PUT",
                      f"/wiki/api/v2/{collection}/{content_id}/restriction-state"
                      + ("?allow-self-lockout=true" if lock_out else ""), {"state": state})

    def found_in(self, content_id):
        return sorted(list(series[1:]) for series in self.failing if series[0] == content_id)

    def require_here(self, kind, content_id, just_seen=False):
        """Refuses a write outside the watched space. `just_seen` is for closing again what a restore has this moment
        widened, after it was found here: only a known move stops that, as earlier settings can hide the content from
        the job."""
        found = self.whereabouts(kind, content_id)
        if found == "gone" or found != "here" and not just_seen:
            raise Unchecked("it could not be found in the watched space, so its viewing settings are left as they are "
                            "and any saved copy is kept")

    def hide(self, kind, content_id, just_seen=False):
        collection = kind + "s"
        self.require_here(kind, content_id, just_seen)
        record = self.state["hidden"].get(content_id)
        if record is None:
            # Kept before anything changes, so that a run stopped half way cannot lose what to give back.
            record = self.state["hidden"][content_id] = {"type": kind, **self.settings(collection, content_id)}
        record["found"] = self.found_in(content_id) or record.get("found", [])
        self._save()
        # The job keeps access too, or it could never read the content again. Grants go first: the moment the state
        # says restricted, nobody else is among them.
        users = sorted({self.owner, self.me})
        self.set_grants(collection, content_id, [{"operation": "update", "type": "user", "id": u} for u in users])
        # Asked again before each further write, as the content can move between two.
        self.require_here(kind, content_id, just_seen)
        self.set_state(collection, content_id, "VIEW_RESTRICTED")
        record.pop("opened", None)
        self._save()

    def hide_again(self, content_id, just_seen=False):
        self.hide(self.state["hidden"][content_id]["type"], content_id, just_seen)

    def restore(self, content_id, current):
        """Gives back the earlier viewing settings, and says whether it did. `current` says whether what passed is still
        what is there. The API has no conditional write, so it is asked again once viewing is wide, and an edit that
        landed in between hides the content again."""
        record = self.state["hidden"][content_id]
        kind = record["type"]
        collection = kind + "s"
        earlier = {"state": record["state"], "grants": record["grants"]}
        if not current():
            return False
        self.require_here(kind, content_id)
        record["opened"] = True
        self._save()
        try:
            # The earlier settings may leave the job's account out, which Confluence refuses unless told that it may.
            self.set_state(collection, content_id, earlier["state"], lock_out=True)
            self.require_here(kind, content_id)
            self.set_grants(collection, content_id, earlier["grants"], lock_out=True)
            # Both read back, as the saved copy is dropped next. Either fails when the earlier settings leave the job
            # unable to see the content.
            if self.settings(collection, content_id) != earlier:
                raise Unchecked(f"the earlier viewing settings of {content_id} did not come back")
            unchanged = current() and self.whereabouts(kind, content_id) == "here"
        except Exception:
            # Whatever could not be confirmed is closed again, as far as Confluence still takes a write.
            self.hide_again(content_id, just_seen=True)
            raise
        if not unchanged:
            self.hide_again(content_id, just_seen=True)
            return False
        del self.state["hidden"][content_id]
        self._save()
        print(f"RESTORED {kind} {content_id}", flush=True)
        return True

    def recover(self):
        """Hides what a restore left unconfirmed, as when its run was killed, before anything else is read."""
        for content_id, record in list(self.state["hidden"].items()):
            if record.get("opened"):
                try:
                    self.hide_again(content_id)
                except (Unchecked, KeyError, TypeError, ValueError) as error:
                    reason = error if isinstance(error, Unchecked) else type(error).__name__
                    self.error(f"{record['type']} {content_id} could not be hidden again after a restore that was not "
                               f"confirmed: {reason}")

    # --- one item -------------------------------------------------------------------------------------------------

    def judge(self, content_id, item, version, kinds):
        """Alerts at once, so a long run does not hold a finding back. It is reported whether or not hiding works."""
        series = (content_id, item, str(version), kinds)
        print(f"FAIL {content_id} {item} version {version}: {kinds}", flush=True)
        self.failing.add(series)
        self.alert(series)

    def close(self, kind, content_id):
        """Hides failing content once in a run, and then only notes what else fails."""
        if content_id in self.closed:
            self.state["hidden"][content_id]["found"] = self.found_in(content_id)
            self._save()
        else:
            self.hide(kind, content_id)
            self.closed.add(content_id)

    def alert(self, series):
        if self.send([(series, 1)]):
            self.state["reported"] = sorted({*map(tuple, self.state["reported"]), series})
            self._save()

    def latest_title(self, kind, content_id, path, title, version):
        # A listing or search can hold a title since replaced, so a failing one is read again before it closes
        # anything. One that was replaced was still published, so it is alerted like any replaced version. Where the
        # read fails the listed title stands, and the error is returned to raise once it is judged.
        check = Check(self.rules, self.accepted)
        check.text("title", title)
        if check.findings:
            try:
                now = self.api.get(content_id, path)
            except Unchecked as error:
                return title, version, error
            latest = str(now.get("title") or "")
            if latest != title:
                self.replaced(content_id, kind, version, check)
            title, version = latest, int((now.get("version") or {}).get("number") or version)
        return title, version, None

    def attached(self, collection, content_id):
        """The comments and attachments as they are now."""
        return (list(self.comments(collection, content_id)),
                list(self.api.paged(f"the attachments of {content_id}",
                                    f"/wiki/api/v2/{collection}/{content_id}/attachments", limit=250)))

    def fingerprint(self, item, comments, files):
        return hashlib.sha256(json.dumps([
            int(item["version"]["number"]), item.get("title"),
            sorted((str(c["id"]), c["version"]["number"]) for c in comments),
            sorted((str(f["id"]), f["version"]["number"], f.get("title"), f.get("comment")) for f in files),
        ]).encode()).hexdigest()

    def page(self, kind, item):
        content_id = digits(item["id"])
        collection = kind + "s"
        listed = int(item["version"]["number"])
        known = self.state["items"].get(content_id)
        unheld, media, published = [], [], None

        def flag(name, number, check):
            # Acted on before anything slower is read, so that a run stopped later has still closed the page.
            if check.findings:
                self.judge(content_id, name, number, check.kinds())
                try:
                    self.close(kind, content_id)
                except Unchecked as error:
                    # The rest of the page is still read and reported.
                    unheld.append(error)

        def titled(title, number):
            check = Check(self.rules, self.accepted)
            check.text("title", title)
            flag(kind, number, check)

        def read_body():
            path = f"/wiki/api/v2/{collection}/{content_id}"
            title, number, lost = self.latest_title(kind, content_id, path, str(item.get("title") or ""), listed)
            titled(title, number)
            if lost:
                raise lost
            judged = title, number
            # An edit may land after the listing, so what is recorded as read is the version this answer holds.
            answer = self.api.get(content_id, path, **{"body-format": "atlas_doc_format"})
            number = int(answer["version"]["number"])
            if (str(answer.get("title") or ""), number) != judged:
                titled(str(answer.get("title") or ""), number)
            check = Check(self.rules, self.accepted)
            media.append((kind, number, check.document(adf(content_id, answer), "body").media))
            flag(kind, number, check)
            return answer

        # The body of an edited page is read ahead of its comments, however many those are.
        if not known or known.get("read") != [self.digest, listed] or content_id in self.state["hidden"]:
            published = read_body()

        comments = []
        for comment in self.comments(collection, content_id):
            if len(comments) == MAX_COMMENTS:
                check = Check(self.rules, self.accepted)
                check.findings.append((f"more than {MAX_COMMENTS} comments, more than one run can check", "comments"))
                flag(kind, listed, check)
                break
            comments.append(comment)
            label = f"comment {digits(comment['id'])}"
            number = int(comment["version"]["number"])
            check = Check(self.rules, self.accepted)
            selected = (comment.get("properties") or {}).get("inlineOriginalSelection")
            check.text(label + ", selected text", str(selected or ""))
            try:
                media.append((label, number, check.document(adf(label, comment), label).media))
            finally:
                flag(label, number, check)
        files = list(self.api.paged(f"the attachments of {content_id}",
                                    f"/wiki/api/v2/{collection}/{content_id}/attachments", limit=250))

        if published is None:
            if known["fingerprint"] == self.fingerprint(item, comments, files):
                self.history.append((kind, content_id, listed, comments, files))
                return
            published = read_body()
        version = int(published["version"]["number"])
        fingerprint = self.fingerprint(published, comments, files)

        described = {}
        for one in files:
            attachment = attachment_id(content_id, one)
            check = self.describe(f"attachment {attachment}", one)
            described[attachment] = {(found, place.split(",")[0]) for found, place in check.findings}
            flag(f"attachment {attachment}", int(one["version"]["number"]), check)
        accepted = set()
        for one in files:
            attachment = attachment_id(content_id, one)
            check = Check(self.rules, self.accepted)
            if self.current_attachment(check, content_id, attachment, one):
                accepted.add(one.get("fileId"))
            # What its name and description alone show is already reported.
            check.findings = [(found, place) for found, place in check.findings
                              if (found, place.split(",")[0]) not in described[attachment]]
            flag(f"attachment {attachment}", int(one["version"]["number"]), check)
        for name, number, shown in media:
            check = Check(self.rules, self.accepted)
            check.findings.extend(("picture or file not accepted on this page", place)
                                  for place, one in shown if one not in accepted)
            flag(name, number, check)
        if unheld:
            raise unheld[0]

        passed = not self.found_in(content_id)
        if passed and content_id in self.state["hidden"]:
            def current():
                now = self.api.get(content_id, f"/wiki/api/v2/{collection}/{content_id}")
                return self.fingerprint(now, *self.attached(collection, content_id)) == fingerprint

            if not self.restore(content_id, current):
                # Edited while it was being read: the next run reads it before anyone else may.
                return
        self.history.append((kind, content_id, version, comments, files))
        # A failing page stays unrecorded, so every run reads it again, whatever was done to its restrictions.
        self.state["items"][content_id] = {"type": kind, "read": [self.digest, version],
                                           "fingerprint": fingerprint if passed else ""}

    def describe(self, label, item):
        """An attachment's name and description, which are read without downloading it."""
        check = Check(self.rules, self.accepted)
        check.text(label + ", name", str(item.get("title") or ""))
        check.text(label + ", description", str(item.get("comment") or ""))
        return check

    def current_attachment(self, check, content_id, attachment, item):
        """What the current version of an attachment holds, kept from the run that downloaded it, so a page with more
        files than one run can read gets further each time. Says whether it has been accepted."""
        number = int(item["version"]["number"])
        mark = hashlib.sha256(json.dumps([self.digest, number, item.get("title"), item.get("comment")]).encode())
        known = self.state["files"].get(attachment)
        if not known or known["mark"] != mark.hexdigest():
            one = Check(self.rules, self.accepted)
            accepted = self.attachment(one, content_id, attachment, number, item)
            known = self.state["files"][attachment] = {
                "mark": mark.hexdigest(), "accepted": accepted,
                # A place can name a section of the file after its comma, which is the file's own text.
                "findings": [(kind, place.split(",")[0]) for kind, place in one.findings]}
            self._save()
        check.findings.extend(tuple(finding) for finding in known["findings"])
        return known["accepted"]

    def attachment(self, check, content_id, attachment, number, item):
        """Checks one version of an attachment, and says whether it has been accepted."""
        content = self.api.call(f"attachment {attachment}", "GET",
                                f"/wiki/rest/api/content/{content_id}/child/attachment/{attachment}/download"
                                f"?version={number}", raw=True)
        place, name = f"attachment {attachment}", str(item.get("title", ""))
        description = str(item.get("comment") or "")
        if content is not None:
            return check.file(place, name, description, content)
        key = f"large@{attachment}-{number}"
        if key in self.accepted:
            return True
        check.findings.append((f"file too large to read (key {key})", place))
        return False

    def published_since_start(self, version):
        """Whether a listed version was published after the job's first run began. One that does not say counts."""
        try:
            published = datetime.datetime.fromisoformat(version["createdAt"].replace("Z", "+00:00"))
        except (KeyError, AttributeError, ValueError):
            return True
        return published.timestamp() >= self.state["since"]

    def superseded(self, covered, part, what, path, current):
        """Yields the numbers of the versions published and replaced that have not been checked, and records each once
        the caller has checked it, so a stopped run does not start over. Only those still listed: a deleted one can no
        longer be read, by anyone. History from before the first run is not this job's."""
        seen = covered.get(part)
        if current > 1 and (seen is None or seen + 1 < current):
            listed = self.api.paged(f"the versions of {what}", path + "/versions", limit=50)
            for number in sorted(int(one["number"]) for one in listed
                                 if int(one["number"]) < current
                                 and (self.published_since_start(one) if seen is None else int(one["number"]) > seen)):
                yield number
                covered[part] = number
                self._save()
        if seen != current:
            covered[part] = current
            self._save()

    def replaced_versions(self, kind, content_id, version, comments, files):
        """Checks what was published and replaced between two runs, which readers can still open in the history."""
        covered = self.state["covered"].setdefault(content_id, {})
        path = f"/wiki/api/v2/{kind}s/{content_id}"
        for number in self.superseded(covered, "", content_id, path, version):
            old = self.api.get(f"{content_id} version {number}", path, version=number,
                               **{"body-format": "atlas_doc_format"})
            check = Check(self.rules, self.accepted)
            check.text("title", str(old.get("title") or ""))
            try:
                check.document(adf(f"{content_id} version {number}", old), "body")
            finally:
                self.replaced(content_id, kind, number, check)
        for comment in comments:
            part = digits(comment["id"])
            path = f"/wiki/api/v2/{comment['surface']}/{part}"
            label = f"comment {part}"
            for number in self.superseded(covered, part, label, path, int(comment["version"]["number"])):
                old = self.api.get(f"{label} version {number}", path, version=number,
                                   **{"body-format": "atlas_doc_format"})
                check = Check(self.rules, self.accepted)
                check.document(adf(label, old), label)
                self.replaced(content_id, label, number, check)
        for item in files:
            part = attachment_id(content_id, item)
            path = f"/wiki/api/v2/attachments/{part}"
            label = f"attachment {part}"
            for number in self.superseded(covered, part, label, path, int(item["version"]["number"])):
                old = self.api.get(f"{label} version {number}", path, version=number)
                self.replaced(content_id, label, number, self.describe(label, old))
                check = Check(self.rules, self.accepted)
                self.attachment(check, content_id, part, number, old)
                self.replaced(content_id, label, number, check)

    def replaced(self, content_id, item, number, check):
        if not check.findings:
            return
        kinds = check.kinds()
        print(f"FAIL {content_id} replaced {item} version {number}: {kinds}", flush=True)
        # Keyed by the whole series: one version can be found twice, by its description and then by its content.
        series = (content_id, item, str(number), kinds)
        self.state["replaced"][json.dumps(series)] = time.time()
        self.alert(series)

    def other(self, kind, item):
        """A folder is only its title. A whiteboard, database or embed also holds text the API does not give."""
        content_id = digits(item["id"])
        version = int((item.get("version") or {}).get("number") or 1)
        searched = str(item.get("title") or ""), version
        title, version, lost = self.latest_title(kind, content_id, f"/wiki/api/v2/{kind}s/{content_id}", *searched)
        check = Check(self.rules, self.accepted)
        check.text("title", title)
        if kind in UNREADABLE and (title, version) != searched:
            # No key yet: its date is the search's, so catching up alone would change it and undo a review.
            unkeyed = "content the check cannot read (no review key until the search shows the latest edit)"
            check.findings.append((unkeyed, kind))
        elif kind in UNREADABLE:
            # One key for each version, so a review covers only what was read. A hash, as the title may be private.
            seen = json.dumps([content_id, version, item.get("modified"), title])
            key = "review@" + hashlib.sha256(seen.encode()).hexdigest()[:16]
            if key not in self.accepted:
                check.findings.append((f"content the check cannot read (key {key})", kind))
        if check.findings and kind in UNHIDEABLE:
            check.findings.append(("cannot be hidden, so it is still visible", kind))
            self.judge(content_id, kind, version, check.kinds())
        elif check.findings:
            self.judge(content_id, kind, version, check.kinds())
            self.close(kind, content_id)
        elif content_id in self.state["hidden"] and kind in UNREADABLE:
            self.shown_by_hand(kind, content_id)
        elif content_id in self.state["hidden"]:
            def current():
                now = self.api.get(content_id, f"/wiki/api/v2/{kind}s/{content_id}")
                return str(now.get("title") or "") == title

            self.restore(content_id, current)
        if check.findings:
            self.state["items"].pop(content_id, None)
        else:
            self.state["items"][content_id] = {"type": kind, "version": version, "fingerprint": ""}
        if lost:
            raise lost

    def shown_by_hand(self, kind, content_id):
        """A reviewed whiteboard or database is not reopened by the job. Its content has no read, the search that dates
        it can lag, and its own answer need not move with an edit, so nothing says it is still what was reviewed."""
        record = self.state["hidden"][content_id]
        earlier = {"state": record["state"], "grants": record["grants"]}
        if self.settings(kind + "s", content_id) == earlier:
            del self.state["hidden"][content_id]
            self._save()
            print(f"RESTORED {kind} {content_id}", flush=True)
        else:
            print(f"WAITING {kind} {content_id}: reviewed, and hidden until someone gives it these viewing settings "
                  f"back: {json.dumps(earlier)}", flush=True)

    # --- a run ----------------------------------------------------------------------------------------------------

    def run(self, metrics_url):
        self.failing, self.closed, self.metrics_url, self.history, self.late = set(), set(), metrics_url, [], {}
        self.unread = set()
        # Saved before any call: a first run stopped early still marks where history starts.
        if self.state["since"] is None:
            self.state["since"] = time.time()
            self._save()
        self.refresh()
        self.me = self.api.get("the token's account", "/wiki/rest/api/user/current")["accountId"]
        self.space = self.space_id(self.space_key)
        self.recover()
        self.load_rules()
        items = self.listing()
        listed = {str(item.get("id")) for _, item in items}
        # A person's gone@ line speaks of one removal: once the content is listed again, it counts no more while it
        # stays. Saved before anything is hidden again.
        gone = {one.removeprefix("gone@") for one in self.accepted if one.startswith("gone@")}
        self.state["void_gone"] = sorted((set(self.state["void_gone"]) | listed) & gone)
        self._save()
        unfinished = self.state["unfinished"]
        # What a killed run was reading goes last, the more often it was the later, so that it keeps neither the others
        # nor their history from being read.
        ordered = sorted(items, key=lambda one: unfinished.get(str(one[1].get("id")), [0])[0])
        fresh = sum(1 for _, item in items if not unfinished.get(str(item.get("id"))))
        for group in (ordered[:fresh], ordered[fresh:]):
            self.check_current(group)
            self.check_history(stopped_before=False)
        self.check_history(stopped_before=True)
        self.unlisted(listed)
        self._save()
        self.report()
        if self.api.refused:
            self.error("Confluence refused a read with status 429")
        return 1 if self.failed else 0

    def refresh(self):
        """Sends again what is alerted or owed before anything is read, so that no alert runs out while Confluence
        cannot be read, and what a stopped run left is alerted though this run is stopped too."""
        for name, what in PENDING:
            for content_id, (_, kind, version) in self.state[name].items():
                self.late[name, content_id] = (content_id, kind, version, f"{what} {OWED}")
        before = {tuple(one) for one in self.state["reported"]}
        kept = {one for one in before - self.expired() if not one[3].endswith(OWED)}
        self.publish(kept | set(self.late.values()), before)

    def expired(self):
        """The findings on replaced versions that have had their time."""
        now = time.time()
        return {tuple(json.loads(key)) for key, since in self.state["replaced"].items()
                if now - since >= REPLACED_ALERT_SECONDS}

    def check_current(self, items):
        unfinished = self.state["unfinished"]
        for kind, item in items:
            content_id = str(item.get("id"))
            before = unfinished.get(content_id, [0])[0]
            # A later run sends this in an alert, so only digits and a known type are kept.
            if content_id.isdigit() and kind in KINDS:
                version = item.get("version") or {}
                number = str(version.get("number") or 1) if isinstance(version, dict) else ""
                unfinished[content_id] = [before + 1, kind, number if number.isdigit() else ""]
            # Also keeps what the items before added, so a run stopped at its deadline gets further next time.
            self._save()
            try:
                if kind in READABLE:
                    self.page(kind, item)
                elif kind in UNREADABLE or kind == "folder":
                    self.other(kind, item)
                else:
                    raise Unchecked("the space holds content of an unknown type")
                self.late.pop(("unfinished", content_id), None)
                unfinished.pop(content_id, None)
            except (Unchecked, KeyError, TypeError, ValueError) as error:
                self.unread.add(content_id)
                # Only Unchecked carries text written here.
                reason = error if isinstance(error, Unchecked) else type(error).__name__
                # An ID or a type that is none could hold anything, so neither is printed.
                named = kind if kind in KINDS else "content of an unknown type"
                self.error(f"{named} {content_id if content_id.isdigit() else ''}: {reason}")
                # What a stopped run left stays owed until a read succeeds.
                if not before:
                    unfinished.pop(content_id, None)

    def check_history(self, stopped_before):
        """After the current edits, so that however long history takes, it delays none of them and no restore. History
        a killed run was reading goes after all of those, the more often it was the later, so that it keeps no other
        history from being read."""
        unfinished = self.state["unfinished_history"]
        for entry in sorted(self.history, key=lambda one: unfinished.get(one[1], [0])[0]):
            kind, content_id, version, comments, files = entry
            before = unfinished.get(content_id, [0])[0]
            if bool(before) != stopped_before:
                continue
            self.history.remove(entry)
            unfinished[content_id] = [before + 1, kind, ""]
            self._save()
            try:
                self.replaced_versions(kind, content_id, version, comments, files)
                self.late.pop(("unfinished_history", content_id), None)
                del unfinished[content_id]
            except (Unchecked, KeyError, TypeError, ValueError) as error:
                reason = error if isinstance(error, Unchecked) else type(error).__name__
                self.error(f"history of {kind} {content_id}: {reason}")
                if not before:
                    del unfinished[content_id]

    def unlisted(self, listed):
        """What the job read or hid and the listing no longer holds. A restriction can take it out of the job's sight
        while readers still have it, so the job forgets it only once Confluence or a person says it left the space."""
        confirmed = {one.removeprefix("gone@") for one in self.accepted if one.startswith("gone@")}
        confirmed -= set(self.state["void_gone"])
        places = {}

        def place(kind, content_id):
            if content_id not in places:
                places[content_id] = self.whereabouts(kind, content_id)
            return places[content_id]

        for content_id in sorted((set(self.state["items"]) | set(self.state["hidden"])) - listed):
            record = self.state["hidden"].get(content_id)
            found = place((record or self.state["items"][content_id])["type"], content_id)
            # A person's word counts where Confluence cannot show the content, never against it, nor on a failed call.
            if content_id not in confirmed or found not in ("gone", "unseen"):
                if record is None:
                    kind = self.state["items"][content_id]["type"]
                    if found != "gone":
                        self.error(f"{kind} {content_id} was read before and is no longer listed")
                        continue
                elif record.get("opened"):
                    self.error(f"{record['type']} {content_id} was given its earlier settings back, which could not be "
                               "confirmed; its saved copy is kept")
                    continue
                else:
                    self.failing.update((content_id, *one) for one in record["found"])
                    self.error(f"{record['type']} {content_id} is hidden but no longer listed; its earlier settings "
                               "are kept")
                    continue
            self.state["items"].pop(content_id, None)
            self.state["hidden"].pop(content_id, None)
            self.state["covered"].pop(content_id, None)
        # What is owed is dropped only for content that left the space, however long the listing leaves it out.
        for name, _ in PENDING:
            for content_id, (_, kind, _) in list(self.state[name].items()):
                if content_id in listed:
                    continue
                found = place(kind, content_id)
                if found == "gone" or found == "unseen" and content_id in confirmed:
                    del self.state[name][content_id]
                    self.late.pop((name, content_id), None)

    def whereabouts(self, kind, content_id):
        """"here" in the watched space, "gone" when Confluence says it was deleted or moved, "unseen" when it shows the
        job no such content, and "unknown" when the call failed."""
        try:
            now = self.api.get(content_id, f"/wiki/api/v2/{kind}s/{content_id}")
        except Unchecked as error:
            return "unseen" if getattr(error, "status", None) in (403, 404) else "unknown"
        if now.get("status") in ("trashed", "deleted"):
            return "gone"
        if now.get("spaceId") is None:
            return "unknown"
        return "here" if str(now["spaceId"]) == self.space else "gone"

    def send(self, series):
        """Pushes (page, item, version, kinds) series with their values, and says whether that worked."""
        lines = [f'{METRIC}{{page="{page}",item="{item}",version="{version}",kind="{escape(kinds)}"}} {value}'
                 for (page, item, version, kinds), value in series]
        request = urllib.request.Request(self.metrics_url.rstrip("/") + "/api/v1/import/prometheus",
                                         data=("\n".join(lines) + "\n").encode(), method="POST")
        try:
            urllib.request.urlopen(request, timeout=30).close()
        except OSError:
            self.error("the findings could not be reported")
            return False
        return True

    def report(self):
        """One series for each failing version: 1 while it fails, then one 0 so its alert resolves at once."""
        expired = self.expired()
        active = set(self.failing) | set(self.late.values())
        active |= {tuple(json.loads(key)) for key in self.state["replaced"]} - expired
        before = {tuple(one) for one in self.state["reported"]}
        # A page this run could not read may still fail, so what was found on it stays up.
        active |= {one for one in before - expired if one[0] in self.unread and not one[3].endswith(OWED)
                   and (one[0] not in self.state["items"] or one[0] in self.state["hidden"])}
        self.publish(active, before)

    def publish(self, active, before):
        """Sends 1 for each active series and 0 for each that was up and no longer is."""
        expired = self.expired()
        series = [(one, value) for value, group in ((1, active), (0, before - active)) for one in sorted(group)]
        if series and self.send(series):
            self.state["reported"] = sorted(active)
            # Kept until here, so that a 0 that was not received is sent again.
            self.state["replaced"] = {key: since for key, since in self.state["replaced"].items()
                                      if tuple(json.loads(key)) not in expired - active}
        self._save()


def escape(value):
    return value.replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n")


def main(environment=os.environ):
    try:
        api = Confluence(environment["API_BASE"], environment["ATLASSIAN_EMAIL"].strip(),
                         environment["ATLASSIAN_API_TOKEN"].strip(), seconds_left(environment.get("JOB_NAME")))
        watch = Watch(api, environment["STATE_FILE"], environment["SPACE_KEY"], environment["WORD_LIST_SPACE"],
                      environment["OWNER_ACCOUNT_ID"].strip())
        return watch.run(environment["METRICS_URL"])
    except Unchecked as error:
        print(f"NOT CHECKED: {error}")
    except Exception as error:  # A traceback would print the text being read.
        print(f"NOT CHECKED: the check itself failed ({type(error).__name__})")
    return 1


if __name__ == "__main__":
    sys.exit(main())
