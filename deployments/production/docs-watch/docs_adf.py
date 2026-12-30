"""Splits Atlassian Document Format, which the REST API gives for a page or comment body, into what docs_rules.Check
judges. It reads what docs_rules.Page reads from twg's HTML, so both checks find the same things."""

import json

import docs_rules

# Written by the editor itself. Every attribute not named here is read.
TECHNICAL = {"accessLevel", "background", "collection", "color", "colorName", "colspan", "colwidth", "displayMode",
             "height", "id", "layout", "level", "localId", "occurrenceKey", "order", "rowspan", "style", "timestamp",
             "userType", "width", "widthType"}
# Nodes that sit inside a line of text, so their words belong to the block around them.
INLINE = {"date", "emoji", "hardBreak", "inlineCard", "inlineExtension", "mediaInline", "mention", "placeholder",
          "status", "text"}
EXTENSIONS = {"bodiedExtension", "extension", "inlineExtension", "multiBodiedExtension"}


class Document:
    def __init__(self, value, label):
        self.label, self.segments, self.media, self.outside, self.embeds = label, [], [], [], []
        self.block, self.section, self.line = 0, 0, []
        try:
            document = json.loads(value)
            if document.get("type") != "doc":
                raise docs_rules.Unchecked(f"{label} is not a document")
            self._node(document, [])
        except (ValueError, AttributeError, TypeError, KeyError, RecursionError):
            raise docs_rules.Unchecked(f"{label} could not be parsed") from None
        self._end_block([])

    def _place(self):
        return f"{self.label}, section {self.section}, block {self.block}"

    def _add(self, text):
        if text and text.strip():
            self.segments.append((self._place(), text))

    def _end_block(self, cell):
        text = "".join(self.line)
        self.line = []
        if text.strip():
            self.block += 1
            self._add(text)
            cell.append(text)

    def _strings(self, value):
        if isinstance(value, str):
            self._add(value)
        elif isinstance(value, dict):
            for name, one in value.items():
                if name not in TECHNICAL:
                    self._strings(one)
        elif isinstance(value, list):
            for one in value:
                self._strings(one)

    def _node(self, node, cell):
        kind, attributes = node["type"], node.get("attrs") or {}
        if kind not in INLINE:
            self._end_block(cell)
        if kind == "heading":
            self.section += 1
        if kind == "text":
            self.line.append(node["text"])
        elif kind == "hardBreak":
            self.line.append("\n")
        elif kind in ("mention", "status", "placeholder", "emoji"):
            self.line.append(str(attributes.get("text") or ""))
        for mark in node.get("marks") or []:
            self._strings(mark.get("attrs") or {})

        if kind in EXTENSIONS:
            parameters = attributes.get("parameters")
            written = json.dumps(parameters, ensure_ascii=False) if parameters is not None else ""
            self._add(written)
            key = attributes.get("extensionKey")
            own = attributes.get("extensionType") == docs_rules.CORE_MACRO and (
                key in docs_rules.OWN_CONTENT or key == "children" and docs_rules.lists_its_own(written))
            if not own:
                self.embeds.append(self._place())
            self._strings({name: one for name, one in attributes.items()
                           if name not in ("parameters", "extensionKey", "extensionType")})
        else:
            self._strings(attributes)

        if kind in ("media", "mediaInline"):
            if attributes.get("type") == "external":
                self.outside.append(self._place())
            elif attributes.get("id"):
                self.media.append((self._place(), attributes["id"]))
        if kind == "embedCard":
            self.outside.append(self._place())
        if kind == "syncBlock" or attributes.get("datasource"):
            self.embeds.append(self._place())

        if kind == "tableRow":
            cells, data = [], False
            for child in node.get("content") or []:
                inside = []
                self._node(child, inside)
                self._end_block(inside)
                cells.append(" ".join(inside).strip())
                data = data or child["type"] == "tableCell"
            # A label in one cell and its value in the next is one statement. A row of headings is not.
            if data:
                self._add(": ".join(cells))
            cell.extend(cells)
            return
        for child in node.get("content") or []:
            self._node(child, cell)
        if kind not in INLINE:
            self._end_block(cell)
