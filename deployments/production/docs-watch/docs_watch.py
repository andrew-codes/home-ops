"""Runs the docs check on every edit published to the Home Ops space, and hides what fails. See README.md.

Each run reads every page, title, comment and attachment that changed since it last read it whole. A page that fails is
limited to the owner until it passes, when it gets its earlier viewing settings back. Findings go to VictoriaMetrics,
where the alert rules read them. The run fails when anything could not be read, hidden, restored or reported.

Nothing it prints, stores or sends holds page text: only IDs, version numbers, kinds and places. That includes errors,
so no message carries an answer's body or an exception's text.
"""

import base64
import hashlib
import json
import os
import pathlib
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
# What the API reads the text of. The others have no readable content, so a changed one is hidden until someone reads
# it and gives it its viewing settings back by hand.
READABLE = ("page", "blogpost")
UNREADABLE = ("whiteboard", "database", "embed")
# How long a version that failed and was replaced before any run saw it keeps alerting.
REPLACED_ALERT_SECONDS = 3600
METRIC = "docs_check_failing"


class NoRedirectAuth(urllib.request.HTTPRedirectHandler):
    """An attachment download redirects to a media host, which must not get the token."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        new = super().redirect_request(req, fp, code, msg, headers, newurl)
        if new and urllib.parse.urlsplit(newurl).netloc != urllib.parse.urlsplit(req.full_url).netloc:
            new.remove_header("Authorization")
        return new


class Confluence:
    def __init__(self, base, email, token):
        self.base = base.rstrip("/")
        self.authorization = "Basic " + base64.b64encode(f"{email}:{token}".encode()).decode()
        self.opener = urllib.request.build_opener(NoRedirectAuth)

    def call(self, what, method, path, body=None, raw=False):
        """`what` names the call in an error, so it is fixed text or an ID."""
        request = urllib.request.Request(self.base + path, method=method,
                                         data=None if body is None else json.dumps(body).encode())
        request.add_header("Authorization", self.authorization)
        request.add_header("Accept", "application/json")
        if body is not None:
            request.add_header("Content-Type", "application/json")
        try:
            with self.opener.open(request, timeout=60) as response:
                content = response.read()
            return content if raw or not content else json.loads(content)
        except urllib.error.HTTPError as error:
            error.close()
            raise Unchecked(f"{what} failed with status {error.code}") from None
        except (OSError, ValueError):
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
        state = {"items": {}, "hidden": {}, "reported": [], "replaced": {}, "started": False}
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
        space = self.space_id(self.space_key)
        items = []
        for kind, collection in (("page", "pages"), ("blogpost", "blogposts")):
            for item in self.api.paged(f"the {collection}", f"/wiki/api/v2/spaces/{space}/{collection}", limit=250):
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

    def set_grants(self, collection, content_id, grants):
        what = f"the viewing settings of {content_id}"
        path = f"/wiki/api/v2/{collection}/{content_id}/permissions"
        if not grants:
            # With no filter this removes every grant of the page, which is the point.
            self.api.call(what, "DELETE", path)
            return
        self.api.call(what, "PUT", path, {"permissions": [
            {"operation": operation,
             "principals": [{"principalType": g["type"], "principalId": g["id"]}
                            for g in grants if g["operation"] == operation]}
            for operation in ("read", "update") if any(g["operation"] == operation for g in grants)]})

    def set_state(self, collection, content_id, state):
        self.api.call(f"the viewing settings of {content_id}", "PUT",
                      f"/wiki/api/v2/{collection}/{content_id}/restriction-state", {"state": state})

    def hide(self, kind, content_id):
        collection = kind + "s"
        if content_id not in self.state["hidden"]:
            # Kept before anything changes, so that a run stopped half way cannot lose what to give back.
            self.state["hidden"][content_id] = {"type": kind, **self.settings(collection, content_id)}
            self._save()
        # The job keeps access too, or it could never read the page again. Grants go first: the moment the state says
        # restricted, nobody else is among them.
        users = sorted({self.owner, self.me})
        self.set_grants(collection, content_id, [{"operation": "update", "type": "user", "id": u} for u in users])
        self.set_state(collection, content_id, "VIEW_RESTRICTED")

    def restore(self, content_id):
        earlier = self.state["hidden"][content_id]
        collection = earlier["type"] + "s"
        # Confluence refuses a view restriction that locks out its author. The job's own grant is only sure to be in
        # the earlier grants of a page that was view restricted, so any other state is set before its grants.
        if earlier["state"] == "VIEW_RESTRICTED":
            self.set_grants(collection, content_id, earlier["grants"])
            self.set_state(collection, content_id, earlier["state"])
        else:
            self.set_state(collection, content_id, earlier["state"])
            self.set_grants(collection, content_id, earlier["grants"])
        del self.state["hidden"][content_id]
        self._save()
        print(f"RESTORED {earlier['type']} {content_id}", flush=True)

    # --- one item -------------------------------------------------------------------------------------------------

    def judge(self, content_id, version, kinds):
        """Hides a failing page. Its finding is reported whether or not that works."""
        print(f"FAIL {content_id} version {version}: {kinds}", flush=True)
        self.failing[content_id] = (version, kinds)

    def page(self, kind, item):
        content_id = digits(item["id"])
        collection = kind + "s"
        version = int(item["version"]["number"])
        comments = list(self.comments(collection, content_id))
        files = list(self.api.paged(f"the attachments of {content_id}",
                                    f"/wiki/api/v2/{collection}/{content_id}/attachments", limit=250))
        fingerprint = hashlib.sha256(json.dumps([
            self.digest, version, item.get("title"),
            sorted((str(c["id"]), c["version"]["number"]) for c in comments),
            sorted((str(f["id"]), f["version"]["number"]) for f in files),
        ]).encode()).hexdigest()
        known = self.state["items"].get(content_id)
        if known and known["fingerprint"] == fingerprint and content_id not in self.state["hidden"]:
            return

        check = Check(self.rules, self.accepted)
        unread = None
        try:
            self.read_page(check, collection, content_id, comments, files)
        except Unchecked as error:
            unread = error
        if check.findings:
            self.judge(content_id, version, check.kinds())
            self.hide(kind, content_id)
        if unread:
            raise unread
        self.replaced_versions(collection, content_id, version, known)
        if not check.findings and content_id in self.state["hidden"]:
            self.restore(content_id)
        # A failing page stays unrecorded, so every run reads it again, whatever was done to its restrictions.
        if check.findings:
            self.state["items"][content_id] = {"fingerprint": "", "version": version}
        else:
            self.state["items"][content_id] = {"fingerprint": fingerprint, "version": version}

    def read_page(self, check, collection, content_id, comments, files):
        published = self.api.get(f"{content_id}", f"/wiki/api/v2/{collection}/{content_id}",
                                 **{"body-format": "atlas_doc_format"})
        check.text("title", str(published.get("title") or ""))
        media = list(check.document(adf(content_id, published), "body").media)
        for comment in comments:
            label = f"comment {digits(comment['id'])}"
            media.extend(check.document(adf(label, comment), label).media)
            selected = (comment.get("properties") or {}).get("inlineOriginalSelection")
            check.text(label + ", selected text", str(selected or ""))
        accepted = set()
        for item in files:
            attachment = str(item.get("id", ""))
            if not attachment.replace("att", "", 1).isdigit():
                raise Unchecked(f"an attachment of {content_id} has no usable ID")
            content = self.api.call(f"attachment {attachment}", "GET",
                                    f"/wiki/rest/api/content/{content_id}/child/attachment/{attachment}/download",
                                    raw=True)
            if check.file(f"attachment {attachment}", str(item.get("title", "")), str(item.get("comment") or ""),
                          content):
                accepted.add(item.get("fileId"))
        for place, one in media:
            if one not in accepted:
                check.findings.append(("picture or file not accepted on this page", place))

    def replaced_versions(self, collection, content_id, version, known):
        """The versions published and replaced between two runs, which readers can still open in the page's history."""
        if known:
            first = known["version"] + 1
        elif self.state["started"]:
            first = 1
        else:
            return  # History from before the first run is not this job's.
        for number in range(first, version):
            old = self.api.get(f"{content_id} version {number}", f"/wiki/api/v2/{collection}/{content_id}",
                               version=number, **{"body-format": "atlas_doc_format"})
            check = Check(self.rules, self.accepted)
            check.text("title", str(old.get("title") or ""))
            check.document(adf(f"{content_id} version {number}", old), "body")
            if check.findings:
                print(f"FAIL {content_id} replaced version {number}: {check.kinds()}", flush=True)
                self.state["replaced"][f"{content_id} {number}"] = [check.kinds(), time.time()]

    def other(self, kind, item):
        """A folder is only its title. A whiteboard, database or embed holds text the API does not give."""
        content_id = digits(item["id"])
        version = int((item.get("version") or {}).get("number") or 1)
        title = str(item.get("title") or "")
        check = Check(self.rules, self.accepted)
        check.text("title", title)
        if kind == "folder":
            if check.findings:
                # A folder has no viewing settings of its own to limit.
                self.judge(content_id, version, check.kinds())
            return
        fingerprint = json.dumps([version, item.get("modified"), title])
        known = self.state["items"].get(content_id)
        unchanged = known and known["fingerprint"] == fingerprint
        if unchanged and content_id in self.state["hidden"]:
            if self.settings(kind + "s", content_id)["state"] != "VIEW_RESTRICTED":
                # Someone read it and showed it again.
                del self.state["hidden"][content_id]
            else:
                self.judge(content_id, version, known["kinds"])
                self.hide(kind, content_id)
            return
        if unchanged:
            return
        # What was there before the first run was read by a person, and hiding it would tell nobody anything.
        if not known and not self.state["started"] and not check.findings:
            self.state["items"][content_id] = {"fingerprint": fingerprint, "version": version}
            return
        check.findings.append(("content the check cannot read", kind))
        self.judge(content_id, version, check.kinds())
        self.hide(kind, content_id)
        self.state["items"][content_id] = {"fingerprint": fingerprint, "version": version, "kinds": check.kinds()}

    # --- a run ----------------------------------------------------------------------------------------------------

    def run(self, metrics_url):
        self.failing = {}
        self.load_rules()
        self.me = self.api.get("the token's account", "/wiki/rest/api/user/current")["accountId"]
        items = self.listing()
        read_all = True
        for kind, item in items:
            try:
                if kind in READABLE:
                    self.page(kind, item)
                elif kind in UNREADABLE or kind == "folder":
                    self.other(kind, item)
                else:
                    raise Unchecked("the space holds content of an unknown type")
            except (Unchecked, KeyError, TypeError, ValueError) as error:
                read_all = False
                # Only Unchecked carries text written here.
                reason = error if isinstance(error, Unchecked) else type(error).__name__
                self.error(f"{kind} {item.get('id') if str(item.get('id')).isdigit() else ''}: {reason}")
        if read_all:
            self.state["started"] = True
            listed = {str(item.get("id")) for _, item in items}
            for content_id in set(self.state["items"]) | set(self.state["hidden"]):
                if content_id not in listed:
                    self.state["items"].pop(content_id, None)
                    self.state["hidden"].pop(content_id, None)
        self._save()
        self.report(metrics_url, read_all)
        return 1 if self.failed else 0

    def report(self, metrics_url, read_all):
        """One series for each failing version: 1 while it fails, then one 0 so its alert resolves at once."""
        now = time.time()
        active = {(content_id, str(version), kinds) for content_id, (version, kinds) in self.failing.items()}
        for key, (kinds, since) in list(self.state["replaced"].items()):
            if now - since < REPLACED_ALERT_SECONDS:
                active.add((*key.split(" "), kinds))
            else:
                del self.state["replaced"][key]
        before = {tuple(one) for one in self.state["reported"]}
        if not read_all:
            # A page this run could not read may still fail, so its series stays up.
            active |= {one for one in before if one[0] not in self.state["items"] or one[0] in self.state["hidden"]}
        lines = [f'{METRIC}{{page="{page}",version="{version}",kind="{escape(kinds)}"}} {value}'
                 for value, series in ((1, active), (0, before - active))
                 for page, version, kinds in sorted(series)]
        if not lines:
            return
        request = urllib.request.Request(metrics_url.rstrip("/") + "/api/v1/import/prometheus",
                                         data=("\n".join(lines) + "\n").encode(), method="POST")
        try:
            urllib.request.urlopen(request, timeout=30).close()
        except OSError:
            self.error("the findings could not be reported")
            return
        self.state["reported"] = sorted(active)
        self._save()


def escape(value):
    return value.replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n")


def main(environment=os.environ):
    try:
        api = Confluence(environment["API_BASE"], environment["ATLASSIAN_EMAIL"].strip(),
                         environment["ATLASSIAN_API_TOKEN"].strip())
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
