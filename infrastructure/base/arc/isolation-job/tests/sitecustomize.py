import os, socket, sys
if os.environ.get('FAKE_NET') == '1':
    original = socket.create_connection
    counts = 0

    def connection(address, timeout=socket._GLOBAL_DEFAULT_TIMEOUT, source_address=None, **kwargs):
        global counts
        host, port = address
        role = os.environ.get('ROLE', 'main')
        counts += 1
        blocked = role == 'main' and os.environ.get('FAIL') == 'discovery' or (role == 'pod' and host != 'github.com' and os.environ.get('FAIL') != 'pod-answered') or (role == 'pod' and host == 'github.com' and os.environ.get('FAIL') == 'pod-github') or (role == 'host' and host != '1.1.1.1') or (role == 'control' and os.environ.get('FAIL') == 'before') or (role == 'control' and os.environ.get('FAIL') == 'after' and ('control-after' in sys.argv))
        return original(('127.0.0.1', int(os.environ['CLOSED_PORT'] if blocked else os.environ['OPEN_PORT'])), timeout, source_address, **kwargs)
    socket.create_connection = connection
