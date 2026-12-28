"""Gives every host the secret variables that scripts/playbook.ts hands ansible-playbook on descriptor 3."""
import os

from ansible.plugins.inventory import BaseInventoryPlugin

DOCUMENTATION = """
name: handed_secrets
short_description: Reads secret variables from descriptor 3
description: Reads the inventory source /dev/fd/3, a YAML mapping of variables, through the descriptor itself.
options: {}
"""

# The descriptor is a socket, so it can be read only as the descriptor it is, never opened by this name.
SOURCE = "/dev/fd/3"


class InventoryModule(BaseInventoryPlugin):
    NAME = "handed_secrets"

    def verify_file(self, path):
        return path == SOURCE

    def parse(self, inventory, loader, path, cache=True):
        super().parse(inventory, loader, path, cache)
        # Closed once read, since the workers Ansible forks would hold it too.
        with os.fdopen(3, "rb") as handed:
            text = handed.read().decode()
        for name, value in loader.load(text, file_name=path, show_content=False).items():
            inventory.set_variable("all", name, value)
