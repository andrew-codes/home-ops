"""What the docs check reads a Home Ops page for, and how it takes a page apart.

scripts/bin/docs-check.py runs it over `twg`, and docs_watch.py over Confluence's REST API on the cluster. It is here
because Flux publishes only the deployment folders.
"""

import hashlib
import html
import io
import ipaddress
import json
import re
import unicodedata
import urllib.parse
import zipfile
from html.parser import HTMLParser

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


# --- what is found ---------------------------------------------------------------------------------------------------

def code_lines(source):
    """The lines of a page's code blocks, which is where the word list and the accepted files are kept."""
    blocks = re.findall(r"<pre\b[^>]*>(.*?)</pre>", source, re.S)
    return [line for block in blocks for line in html.unescape(re.sub(r"<[^>]*>", "", block)).splitlines()]


MAX_UNPACKED_BYTES = 32 * 1024 * 1024


def file_texts(content):
    """The text inside a file, as far as it can be read without opening it: a text file, or a zipped office file."""
    if content.startswith(b"PK"):
        try:
            with zipfile.ZipFile(io.BytesIO(content)) as archive:
                members = [one for one in archive.infolist() if one.filename.endswith((".xml", ".rels", ".txt"))]
                # A small file can unpack to far more than the job has memory for. It stays unread, so it fails until
                # someone opens it and accepts it.
                if sum(one.file_size for one in members) > MAX_UNPACKED_BYTES:
                    return
                for name in (one.filename for one in members):
                        xml = archive.read(name).decode("utf-8", "replace")
                        # A word processor splits one word over several runs, so tags go without a space.
                        yield html.unescape(re.sub(r"<[^>]*>", "", re.sub(r"</(?:\w+:)?(?:p|row|si)>", "\n", xml)))
                        yield " ".join(re.findall(r'(?:Target|descr|title)="([^"]*)"', xml))
        except (zipfile.BadZipFile, RuntimeError, NotImplementedError, OSError):
            return
    elif b"\0" not in content:
        yield content.decode("utf-8", "replace")


class Check:
    def __init__(self, rules, accepted):
        self.rules, self.accepted = rules, accepted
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

    def media(self, pages, accepted_files):
        for page in pages:
            for place, media in page.media:
                if media not in accepted_files:
                    self.findings.append(("picture or file not accepted on this page", place))
