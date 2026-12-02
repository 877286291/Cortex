import pathlib
import sys

# Make `import cortex` work when pytest is launched from the backend/ dir.
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
