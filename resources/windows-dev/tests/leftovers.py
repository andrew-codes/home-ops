"""Load the shared cleanup module without requiring Git symlink support."""

import importlib.util
from pathlib import Path
import sys


package = Path(__file__).resolve().parents[3] / "packages" / "test-leftovers"
spec = importlib.util.spec_from_file_location(__name__, package / "leftovers.py")
module = importlib.util.module_from_spec(spec)
sys.path.insert(0, str(package))
try:
    spec.loader.exec_module(module)
finally:
    sys.path.pop(0)
sys.modules[__name__] = module
