"""Load the shared port helper without requiring Git symlink support."""

import importlib.util
from pathlib import Path
import sys


shared = Path(__file__).resolve().parents[3] / "packages" / "configure-jest" / "src" / "hold_port.py"
spec = importlib.util.spec_from_file_location(__name__, shared)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
sys.modules[__name__] = module
