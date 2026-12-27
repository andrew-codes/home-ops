#!/usr/bin/env python3
"""Read the pinned storage facts without copying them into the inventory builder."""
import ipaddress
import pathlib
import re

def read(root):
    root = pathlib.Path(root)
    storage = (root / 'resources/k8s/src/deployment/vars/storage-network.yml').read_text()
    router = (root / 'apps/unifi/src/ci/settings.ts').read_text()

    def one(source, pattern):
        matches = re.findall(pattern, source, re.MULTILINE)
        if len(matches) != 1:
            raise ValueError('Storage source is missing, ambiguous, or changed format')
        return matches[0]
    subnet = one(storage, '^storage_subnet:\\s*([0-9.]+/[0-9]+)\\s*$')
    nas = one(storage, '^storage_nas_address:\\s*([0-9.]+)\\s*$')
    node = one(storage, '^storage_node_address:\\s*([0-9.]+)\\s*$')
    router_range = one(router, '^const STORAGE_RANGE = "([0-9.]+/[0-9]+)"\\s*$')
    network = ipaddress.ip_network(subnet, strict=True)
    if network.version != 4 or subnet != router_range or ipaddress.ip_address(nas) not in network or (ipaddress.ip_address(node) not in network) or (nas == node):
        raise ValueError('Storage sources disagree')
    return {'storage_subnet': subnet, 'storage_nas_address': nas, 'storage_node_address': node, 'router_storage_range': router_range}
if __name__ == '__main__':
    import sys
    read(sys.argv[1])
    print('Storage sources agree')
