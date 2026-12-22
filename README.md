# sprocket-kicad-integration

Builds, verifies, smoke-tests, and publishes the KiCad release binaries, patched `kicad-python` (`kipy`) wheel, patched `KiCadRoutingTools` archives, and locked `requirements.txt` used by [Sprocket](https://github.com/spikonado/sprocket).

## Releases

Each GitHub release (`vX.Y.Z`) contains:

- Unmodified upstream KiCad builds of the newest release or release candidate in `KICAD_SERIES` (verified against KiCad's minisign, Windows code-signing, and Apple Developer ID signatures)
- A `kicad_python` wheel built from `kicad-python` with `patches/kipy-*.patch`
- Per-platform `kicad-routing-tools` archives built from `drandyhaas/KiCadRoutingTools` with `patches/routing-tools-*.patch`
- `requirements.txt` with pinned hashes for Python dependencies
- `manifest.json` describing the release versions and asset names

Releases are built automatically by `.github/workflows/release.yml` on a weekly schedule, on patch/build changes, or via manual dispatch.
