def allowed_vaults(vaults):
    if not isinstance(vaults, list):
        return False
    names = []
    for vault in vaults:
        if not isinstance(vault, dict) or not isinstance(vault.get("name"), str):
            return False
        names.append(vault["name"])
    return len(names) == 2 and set(names) == {"home-ops", "agents"}


def child_environment(environ):
    allowed = ('PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'TMPDIR', 'TZ')
    result = {key: environ[key] for key in allowed if key in environ}
    result.update({'OP_VAULT': 'home-ops', 'NX_DAEMON': 'false', 'NX_SKIP_NX_CACHE': 'true'})
    return result
