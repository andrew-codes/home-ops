"""The kubeconfig that the README walk-through (section Cluster access and Grafana) writes on the VM."""

import pathlib
import re

README = pathlib.Path(__file__).resolve().parent.parent / "README.md"


def kubeconfig():
    """The file's text, with $SERVER and $CA still in it."""
    match = re.search(r"<<EOF\n(apiVersion: v1\nkind: Config\n.*?)\nEOF\n", README.read_text(), re.S)
    assert match, "the README no longer has the kubeconfig heredoc"
    return match.group(1) + "\n"
