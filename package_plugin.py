"""Build an installable plugin directory, excluding machine-local settings."""
from json import loads
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

root = Path(__file__).resolve().parent
manifest = loads((root / "manifest.json").read_text(encoding="utf-8"))
package = root / "dist" / f"{manifest['id']}-{manifest['version']}.zip"
package.parent.mkdir(exist_ok=True)
with ZipFile(package, "w", compression=ZIP_DEFLATED) as archive:
    for name in ("main.js", "manifest.json", "styles.css", "LICENSE", "README-SSH.md"):
        archive.write(root / name, f"{manifest['id']}/{name}")
print(package)
