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
import hashlib
import html
import io
import ipaddress
import json
import os
import pathlib
import re
import stat
import subprocess
import sys
import tempfile
import unicodedata
import urllib.parse
import zipfile
from html.parser import HTMLParser

PRIVATE_SPACE = "HOPRIVATE"
WORD_LIST = "Docs check word list"
ACCEPTED = "Docs check accepted files"
DOCUMENTS = ("page", "live_doc", "blogpost")


class Unchecked(Exception):
    """Something that had to be read was not. Its message is fixed text: never put what was read into it."""


# --- patterns -----------------------------------------------------------------------------------------------------

_IPV4 = re.compile(r"(?<![\w.])(\d{1,3}(?:\.\d{1,3}){3})(/\d{1,2})?(?![\w]|\.\d)")
_PARTIAL_IPV4 = re.compile(r"(?<![\w.])(?:10|192\.168|172\.(?:1[6-9]|2\d|3[01]))(?:\.\d{1,3}){1,2}\.(?:x|\*)(?!\w)", re.I)
# Addresses that say nothing about this home: public resolvers and the ranges reserved for examples.
_PUBLIC = {"1.1.1.1", "1.0.0.1", "8.8.8.8", "8.8.4.4", "9.9.9.9"}
_EXAMPLE_NETS = [ipaddress.ip_network(n) for n in ("192.0.2.0/24", "198.51.100.0/24", "203.0.113.0/24")]
# A whole private range, as a firewall rule or an explanation names it.
_WHOLE_RANGES = {"10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "169.254.0.0/16"}


def _addresses(text):
    if _PARTIAL_IPV4.search(text):
        return True
    for match in _IPV4.finditer(text):
        address, prefix = match.group(1), match.group(2) or ""
        try:
            parsed = ipaddress.ip_address(address)
        except ValueError:
            continue
        if (parsed.is_loopback or parsed.is_unspecified or parsed.is_multicast or address.startswith("255.")
                or address in _PUBLIC or address + prefix in _WHOLE_RANGES
                or any(parsed in net for net in _EXAMPLE_NETS)):
            continue
        return True
    return False


# Says where a credential is kept, or stands in for it. A command or a template counts only when nothing in it can be
# the value. Each form matches once, never repeated, so that a line it rejects cannot stall the check.
_KEPT = (
    r"\$\{\{\s*secrets\.\w+\s*\}\}|\$\{[A-Za-z_]\w*(?::?\?[^{}]*)?\}|\$env:[A-Za-z_]\w*"
    r"|\$(?:[A-Za-z_]+|[A-Z_][A-Z0-9_]*)(?!\w)|\$\d"
    r"|\$\((?:op read|cat) +[\"']?(?:op://|/|~/)[\w./ -]*[\"']?\)"
    r"|\{\{\s*[A-Za-z_][\w.]*\s*\}\}|\{\{\s*lookup\( *'(?:env|file)' *, *'[\w./ -]+' *\) *\}\}|\{[A-Za-z_]\w*\}"
    r"|<[A-Za-z][A-Za-z_ -]*>|\*{2,}|\.{3}|!(?:secret|env_var|vault)(?!\w)")
# Between quotes an item path may hold spaces.
_QUOTED_REFERENCE = re.compile(rf"op://.+|{_KEPT}")
# A name in code or configuration says where the value is only when it says it holds a credential.
_NAMES_ONE = r"(?=[\w.]*(?i:pass|pwd|secret|token|key|cred|vault|env|psk))"
_ARGUMENT = r"(?:\d+|[\"'][\w./-]+[\"'])"
# Without quotes there are more ways to say it, and only punctuation may follow, up to where the word ends.
_BARE_REFERENCE = re.compile(
    rf"(?:op://[^\s\"'`]+|{_KEPT}"
    # A note in brackets, a path, a link or a file, a constant, and a call, an item or a member in code.
    r"|\[(?:[^\[\]\s]*\s[^\[\]]*|redacted|hidden)\]|\((?:[^()\s]*\s[^()]*|redacted|hidden)\)"
    r"|(?:[~.]/|/[\w.-]+/)(?:[\w.-]+/)*[\w.-]*|(?i:https?://)[^\s\"'`]+|(?i:1password)"
    r"|[\w-]+\.(?i:ya?ml|json|env|sh|py|ts|js|md|txt|conf|toml)"
    r"|(?=[A-Z0-9_]*(?:PASS|PWD|SECRET|TOKEN|KEY|PSK))[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+"
    rf"|{_NAMES_ONE}[A-Za-z_][\w.]*(?:\(\s*{_ARGUMENT}?\s*\)|\[\s*{_ARGUMENT}\s*\])"
    rf"|{_NAMES_ONE}[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+)"
    r"(?=(?:[\"'`.,;:)\]}]|\\+[\"'nr])*(?:$|[\s<|&]))")
# Words that say something about a credential where its value would stand.
_STATES = set("above below changed correct different empty encrypted expired false generated kept missing needed no none "
              "null optional required rotated saved sealed secret set shared stored there true unchanged wrong yes".split())


# `--secret=` names a sealed Secret to a generator, so it assigns none.
_ASSIGNED = re.compile(
    r"(?P<key>password|passwd|passphrase|pwd|(?<!--)secret|token|api[ _-]?key|access[ _-]?key|client[ _-]?secret|psk)"
    r"(?:\\?[\"'`])?(?P<how>\s*(?:={1,3}|:=|=>|:)\s*|\s+is\s+)(?P<quote>\\?[\"'`]?)(?P<value>\S+)(?=(?P<rest>[^\n]*))", re.I)


def _assigns_a_secret(match):
    # A backslash before the quote is a macro's parameters, which are JSON.
    quote = match["quote"].lstrip("\\")
    raw = match["value"] + match["rest"]
    if quote in ('"', "'"):
        # What is typed between quotes is the value itself, however short, unless it only says where one is.
        # Where the opening quote is escaped, only an escaped quote closes it.
        literal = (rf"(.*?)(?<!\\)\\{quote}" if match["quote"].startswith("\\")
                   else rf"((?:\\.|[^{quote}\\])*){quote}")
        closed = re.match(literal, raw)
        return not closed or bool(closed[1]) and not _QUOTED_REFERENCE.fullmatch(closed[1])
    literal = "=" in match["how"]
    value = match["value"].strip("\\\"'`.,;:)]}")
    if not value or _BARE_REFERENCE.match(raw):
        return False
    if not literal and (len(value) < 3 or value.lower() in _STATES):
        return False
    mixed = bool(re.search(r"\d|[!@#%^&*+=?]", value))
    if mixed and len(value) >= 6:
        return True
    if literal or mixed and ":" in match["how"]:
        return True
    # A letters-only value counts where the statement ends at it; "password: see the vault" goes on.
    tail = match["value"][len(match["value"].rstrip("\"'`.,;:)]}")):] + match["rest"]
    if not re.match(r"[\"'`]*\s*(?:$|[,;.:()\[\]{}|<-])", tail):
        return False
    if mixed:
        return True
    # "token: PlayStation" is a sentence, since a token is never a word; "secret: grafana-admin" names a resource.
    key = match["key"].lower()
    if "token" in key or "key" in key:
        return False
    return not (key.endswith("secret") and re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)+", value))


def _assigned_secret(text):
    return any(_assigns_a_secret(match) for match in _ASSIGNED.finditer(text))


_RANDOM = re.compile(r"(?<![\w+/=.-])[A-Za-z0-9+_-]{32,}={0,2}(?![\w+/=-])")


def _random_string(text):
    """A long string of mixed case and digits, which is how most keys without a known prefix look."""
    # Judged between separators, or every long file name with a version and a model number would match.
    return any(len(part) >= 20 and re.search("[a-z]", part) and re.search("[A-Z]", part)
               and len(re.findall(r"\d", part)) >= 3
               for string in _RANDOM.findall(text) for part in re.split(r"[-_+]", string))


_CODE = re.compile(
    r"\b(?:recovery|backup|sign[ -]?in|log[ -]?in|setup|set-up|pairing|one[ -]time|verification|2fa|mfa|unlock)"
    r"[ -]?(?:code|key|pin)s?\b\s*(?:is\b|are\b|:|=)?\s*[\"'`]?([A-Z0-9]{3,}(?:[ -][A-Z0-9]{3,})*)", re.I)
_PIN = re.compile(r"\b(?:PIN|passcode|(?:door|alarm|gate|garage) code)\b\s*(?:is\b|:|=)?\s*[\"'`]?#?\d{4,10}\b", re.I)


def _sign_in_code(text):
    return (bool(_PIN.search(text)) or any(re.search(r"\d", m.group(1)) for m in _CODE.finditer(text))
            or bool(re.search(r"(?<![\w-])\d{3}-\d{2}-\d{3}(?![\w-])|otpauth://|otpauth-migration://", text, re.I)))


def personal_emails(text):
    for match in re.finditer(r"[\w.+-]+@((?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,})(?![\w-])", text):
        domain = match.group(1).lower()
        if re.search(r"(?:^|\.)(?:example\.(?:com|org|net)|example|test|invalid)$", domain):
            continue
        # An SSH remote, not somebody's mailbox.
        if match.group(0).lower().startswith("git@"):
            continue
        yield match.group(0)


def _emails(text):
    return next(personal_emails(text), None) is not None


def _pattern(expression, flags=0):
    compiled = re.compile(expression, flags)
    return lambda text: bool(compiled.search(text))


PHONE = (
    r"(?<![\w./-])(?:\+?1[ .-]?)?(?:\(\d{3}\)[ .-]?|\d{3}[ .-])\d{3}[ .-]\d{4}(?![\w-]|\.\d)"
    r"|(?<![\w.-])\+[2-9]\d{0,2}(?:[ .-]?\d{2,5}){2,4}(?![\w-]|\.\d)|(?<![\w.+-])\+1\d{10}(?!\d)")
STREETS = (
    (
    r"(?<![\w.-])\d{1,6}[ \t]+(?:[NSEW]\.?[ \t]+)?(?:(?!Google\b|Hard\b|Flash\b)[A-Z][A-Za-z'.-]+[ \t]+){1,3}"
    r"(?:Street|St|Avenue|Ave|Road|Rd|Drive|Dr|Lane|Ln|Court|Ct|Boulevard|Blvd|Place|Pl|Circle|Cir|Terrace|Trail"
    r"|Parkway|Pkwy|Way|Highway|Hwy)\b"),
    (
    r"\b[A-Z][a-z]+,\s*(?:A[KLRZ]|C[AOT]|D[CE]|FL|GA|HI|I[ADLN]|K[SY]|LA|M[ADEINOST]|N[CDEHJMVY]|O[HKR]|PA|RI|S[CD]|T[NX]|UT"
    r"|V[AT]|W[AIVY])\s+\d{5}(?:-\d{4})?\b|\b[Pp]\.?\s?[Oo]\.?\s+Box\s+\d+"),
)


DETECTORS = [
    ("internal address", _addresses),
    ("internal address", _pattern(r"(?<![\w:])(?:fe80|f[cd][0-9a-f]{2}):(?:[0-9a-f]{0,4}:){1,6}[0-9a-f]{0,4}(?![\w:])", re.I)),
    ("internal address", _pattern(r"(?<![\w:-])(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}(?![\w:-])", re.I)),
    ("internal domain", _pattern(
        r"(?<![\w.-])(?:[a-z0-9][a-z0-9-]*\.)+(?:local|lan|internal|intranet|localdomain|home\.arpa|home|corp|ts\.net)"
        r"(?![\w-]|\.\w)", re.I)),
    ("storage path", _pattern(r"(?<![\w.])(?:/mnt/[\w-]{2,}|/volume\d+(?![\w-])|/export/[\w-]+)")),
    ("storage path", _pattern(r"(?<![\w\\])\\\\[\w.-]+\\[\w$.-]+|\b(?:smb|nfs|afp|cifs|iscsi)://(?![^\s\"']*[<{$])\S|\biqn\.\d{4}-\d{2}\.", re.I)),
    # A header with no key under it is a script or a sentence about keys.
    ("key", _pattern(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY[A-Z ]*-----(?:\s|\\n|[\w-]+:[^\n]*\n)*[A-Za-z0-9+/]{16,}|AGE-SECRET-KEY-1|\bssh-(?:rsa|ed25519|dss)\s+AAAA[\w+/]{20,}"
                     r"|\becdsa-sha2-\S+\s+AAAA[\w+/]{20,}")),
    ("token", _pattern(
        r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b|\bgh[pousr]_[A-Za-z0-9]{20,}|\bgithub_pat_\w{20,}|\bglpat-[\w-]{16,}"
        r"|\bxox[abposr]-[\w-]{10,}|\bsk-[\w-]{20,}|\bAIza[\w-]{30,}|\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{4,}"
        r"|\bops_eyJ[\w-]{20,}|\btskey-[\w-]{10,}|\bA[TC]ATT3[\w=-]{20,}|\bnpm_[A-Za-z0-9]{30,}|\bhf_[A-Za-z0-9]{30,}"
        r"|\bBearer\s+(?=[\w.~+/-]*\d)[\w.~+/-]{20,}")),
    ("token", _assigned_secret),
    ("token", _random_string),
    ("link with a password", _pattern(r"\b[a-z][a-z0-9+.-]*://[^\s/:@]+:(?![$<{])[^\s/@]+@", re.I)),
    ("link with a password", _pattern(
        r"[?&#](?:password|passwd|pwd|pass|token|access_token|auth|authkey|api_?key|key|sig|signature|secret|code)="
        r"(?![$<{])[^&\s\"']{4,}", re.I)),
    ("link with a password", _pattern(r"hooks\.slack\.com/services/\w|discord(?:app)?\.com/api/webhooks/\d|\bWIFI:[TSPH]:", re.I)),
    ("sign-in code", _sign_in_code),
    ("email", _emails),
    ("phone number", _pattern(PHONE)),
    *[("street address", _pattern(street)) for street in STREETS],
]


def normalize(text):
    """Undoes what hides text from a pattern but not from a reader: compatibility forms and invisible characters."""
    text = unicodedata.normalize("NFKC", text)
    return "".join(c for c in text if unicodedata.category(c) != "Cf")


class Rules:
    def __init__(self, lines):
        words, allowed = [], []
        for line in lines:
            line = normalize(line).strip()
            if not line or line.startswith("#"):
                continue
            if line.lower().startswith("allow:"):
                allowed.append(line[6:].strip())
            else:
                words.append(line)
        if not words:
            raise Unchecked("the private word list holds no word")
        self.allowed = [re.compile(re.escape(a), re.I) for a in sorted(allowed, key=len, reverse=True) if a]
        self.listed = words
        self.words = [self._word(w) for w in words]

    @staticmethod
    def _word(word):
        digits = re.sub(r"\D", "", word)
        if len(digits) >= 7 and not re.search(r"[^\d\s()+.-]", word):
            # A phone number, however it is punctuated, with or without its country code.
            digits = digits[-10:]
            return re.compile(r"(?<!\d)(?:\+?1[\s.-]*)?\(?" + r"[\s().-]*".join(digits) + r"(?!\d)")
        parts = [re.escape(p) for p in re.split(r"[\s_-]+", word) if p]
        # Letters and digits may not run on either side; punctuation may, so a domain also covers its subdomains.
        return re.compile(r"(?<![^\W_])" + r"[\s_-]+".join(parts) + r"(?![^\W_])", re.I)

    def kinds(self, text):
        text = normalize(text)
        if "%" in text:
            text = text + "\n" + urllib.parse.unquote(text)
        found = [kind for kind, detect in DETECTORS if detect(text)]
        for allowed in self.allowed:
            text = allowed.sub(" ", text)
        if any(word.search(text) for word in self.words):
            found.append("private word")
        return list(dict.fromkeys(found))


# --- text of a page -------------------------------------------------------------------------------------------------

BLOCKS = {"address", "article", "aside", "blockquote", "br", "caption", "details", "div", "dd", "dl", "dt",
          "figcaption", "figure", "h1", "h2", "h3", "h4", "h5", "h6", "hr", "li", "ol", "p", "pre", "section",
          "summary", "table", "tbody", "td", "tfoot", "th", "thead", "tr", "ul", "svg", "text", "foreignobject"}
# The Confluence macros that show only what is in their own body or on their own page. Any other macro, app or synced
# block without a body shows text this check has not read. `children` is the other exception, as `lists_its_own` says.
CORE_MACRO = "com.atlassian.confluence.macro.core"
OWN_CONTENT = {"anchor", "code", "details", "excerpt", "expand", "info", "noformat", "note", "panel", "status", "tip",
               "toc", "toc-zone", "warning"}
# Attributes the editor writes itself. Every attribute not named here is read.
TECHNICAL = {"class", "colspan", "data-access-level", "data-annotation-id", "data-annotation-type", "data-breakout",
             "data-breakout-width", "data-collection", "data-color", "data-colwidth", "data-extension-type", "data-id",
             "data-layout", "data-local-id", "data-media-collection", "data-media-id", "data-media-type",
             "data-status-style", "data-type", "data-user-id", "data-user-type", "data-width", "data-width-type",
             "datetime", "height", "id", "rowspan", "start", "style", "type", "width"}


# What a `children` macro can be set to and still show only links. A `page` parameter points it anywhere, another space
# included, and an excerpt type other than none previews the text and pictures of each page.
LINKS_ONLY = {"all", "depth", "first", "reverse", "sort", "style"}


def lists_its_own(parameters):
    """Whether a `children` macro only links the pages under its own page, whose titles are checked when they are
    published."""
    try:
        settings = json.loads(parameters or "{}").get("macroParams", {})
        return all(name in LINKS_ONLY or name == "excerptType" and value["value"] == "none"
                   for name, value in settings.items())
    except (ValueError, AttributeError, TypeError, KeyError):
        return False


class Page(HTMLParser):
    """Splits HTML into (place, text) segments, and collects the pictures and files it shows."""

    def __init__(self, source, label):
        super().__init__(convert_charrefs=True)
        self.label, self.segments, self.media, self.outside, self.embeds = label, [], [], [], []
        self.data_row = False
        self.block, self.section, self.text, self.row, self.cell = 0, 0, [], [], []
        self.feed(source)
        self.close()
        # An unclosed tag or comment is left unparsed. It still has to be read.
        if self.rawdata:
            self.text.append(self.rawdata)
        self._end_block()

    def _place(self):
        return f"{self.label}, section {self.section}, block {self.block}"

    def _add(self, text):
        if text and text.strip():
            self.segments.append((self._place(), text))

    def _end_block(self):
        text = "".join(self.text)
        self.text = []
        if text.strip():
            self.block += 1
            self._add(text)
            self.cell.append(text)

    def handle_starttag(self, tag, attrs):
        if tag in BLOCKS:
            self._end_block()
        if re.fullmatch("h[1-6]", tag):
            self.section += 1
        if tag == "tr":
            self.row, self.cell, self.data_row = [], [], False
        if tag == "td":
            self.data_row = True
        attributes = dict(attrs)
        for name, value in attrs:
            if value and name not in TECHNICAL:
                self._add(value)
        media = attributes.get("data-id") if attributes.get("data-type") == "media" else attributes.get("data-media-id")
        if media:
            self.media.append((self._place(), media))
        source = attributes.get("src") if tag in ("img", "iframe") else None
        if tag == "image":
            source = attributes.get("href") or attributes.get("xlink:href")
        if tag == "a" and attributes.get("data-card-appearance") == "embed":
            source = attributes.get("href")
        if source:
            self.outside.append(self._place())
        key = attributes.get("data-extension-key")
        own = attributes.get("data-extension-type") == CORE_MACRO and (
            key in OWN_CONTENT or key == "children" and lists_its_own(attributes.get("data-parameters")))
        if attributes.get("data-type") == "sync-block" or key and not own:
            self.embeds.append(self._place())

    def handle_endtag(self, tag):
        if tag in BLOCKS:
            self._end_block()
        if tag in ("td", "th"):
            self.row.append(" ".join(self.cell).strip())
            self.cell = []
        if tag == "tr" and self.data_row:
            # A label in one cell and its value in the next is one statement. A row of headings is not.
            self._add(": ".join(self.row))

    def handle_data(self, data):
        self.text.append(data)

    def handle_comment(self, data):
        self._add(data)

    def handle_decl(self, decl):
        self._add(decl)

    def unknown_decl(self, data):
        self._add(data)

    def handle_pi(self, data):
        self._add(data)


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


def code_lines(source):
    """The lines of a page's code blocks, which is where the word list and the accepted files are kept."""
    blocks = re.findall(r"<pre\b[^>]*>(.*?)</pre>", source, re.S)
    return [line for block in blocks for line in html.unescape(re.sub(r"<[^>]*>", "", block)).splitlines()]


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


def file_texts(content):
    """The text inside a file, as far as it can be read without opening it: a text file, or a zipped office file."""
    if content.startswith(b"PK"):
        try:
            with zipfile.ZipFile(io.BytesIO(content)) as archive:
                for name in archive.namelist():
                    if name.endswith((".xml", ".rels", ".txt")):
                        xml = archive.read(name).decode("utf-8", "replace")
                        # A word processor splits one word over several runs, so tags go without a space.
                        yield html.unescape(re.sub(r"<[^>]*>", "", re.sub(r"</(?:\w+:)?(?:p|row|si)>", "\n", xml)))
                        yield " ".join(re.findall(r'(?:Target|descr|title)="([^"]*)"', xml))
        except (zipfile.BadZipFile, RuntimeError, NotImplementedError, OSError):
            return
    elif b"\0" not in content:
        yield content.decode("utf-8", "replace")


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


class Check:
    def __init__(self, rules, accepted, save_to):
        self.rules, self.accepted, self.save_to = rules, accepted, save_to
        self.findings, self.read = [], {"comments": 0, "files": 0}

    def text(self, place, text):
        for kind in self.rules.kinds(text):
            self.findings.append((kind, place))

    def outside(self, place):
        self.findings.append(("picture or embed from outside Confluence, attach a copy instead", place))

    def html(self, source, label):
        page = Page(source, label)
        for place, text in page.segments:
            self.text(place, text)
        for place in page.outside:
            self.outside(place)
        for place in page.embeds:
            self.findings.append(("embedded content is not read", place))
        return page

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

    def file(self, place, name, description, content):
        """Checks one file and says whether these exact bytes have been accepted."""
        self.text(place + ", name", name)
        self.text(place + ", description", description)
        for text in file_texts(content):
            self.text(place + ", content", text)
        key = "file@" + hashlib.sha256(content).hexdigest()[:16]
        if key in self.accepted:
            return True
        self.findings.append((f"file not accepted (key {key})", place))
        return False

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

    def media(self, pages, accepted_files):
        for page in pages:
            for place, media in page.media:
                if media not in accepted_files:
                    self.findings.append(("picture or file not accepted on this page", place))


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
