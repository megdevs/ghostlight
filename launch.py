"""Console entry point for the Windows launcher."""
import runpy
import sys
from pathlib import Path

folder = Path(sys.argv[0]).resolve().parent
sys.argv = [str(folder / "server.py"), "--live", "--port", "8000", "--open-browser"]
try:
    runpy.run_path(sys.argv[0], run_name="__main__")
except KeyboardInterrupt:
    print("Ghostlight stopped.")
except (OSError, ImportError) as error:
    print(f"Could not start Ghostlight: {error}")
    input("Stop any earlier server and check the extracted folder. Press Enter to close.")
