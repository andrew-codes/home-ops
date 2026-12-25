"""Runs an Ansible module's file as Python itself would, but compiles Ansible's library once for all of them.

Ansible sends its library inside every module, in a zip, and Python compiles each file of a zip twice whenever
it is imported: once for its name and once to run it. That is over a third of a module's processor time, and
the verify play runs about 80 modules. The code is kept in MODULE_CODE_CACHE under a digest of its source, and
each file there appears whole, so plays that run at the same time can share the folder.

test_verify.py copies this file with its own Python as the interpreter line, for ansible_python_interpreter.
"""

import hashlib
import marshal
import os
import runpy
import sys
import zipimport


class CachingImporter(zipimport.zipimporter):
    def get_filename(self, fullname):
        path = os.path.join(self.archive, self.prefix, fullname.rpartition(".")[2])
        return os.path.join(path, "__init__.py") if self.is_package(fullname) else f"{path}.py"

    def get_code(self, fullname):
        source = self.get_source(fullname)
        digest = hashlib.sha256(f"{fullname}\0{source}".encode()).hexdigest()
        kept = os.path.join(os.environ["MODULE_CODE_CACHE"], digest)
        try:
            with open(kept, "rb") as file:
                return marshal.load(file)
        except FileNotFoundError:
            pass
        code = compile(source, self.get_filename(fullname), "exec", dont_inherit=True)
        part = f"{kept}.{os.getpid()}"
        with open(part, "wb") as file:
            marshal.dump(code, file)
        os.replace(part, kept)
        return code


sys.path_hooks.insert(0, CachingImporter)
# What `python3 <module>` has: the module's own path as the first argument, and not this file's folder.
del sys.argv[0], sys.path[0]
runpy.run_path(sys.argv[0], run_name="__main__")
