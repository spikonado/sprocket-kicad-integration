# sprocket-kicad-integration

Builds, verifies, smoke-tests, and publishes the KiCad nightly binaries, patched `kicad-python` (`kipy`) wheel, patched `KiCadRoutingTools` archives, and locked `requirements.txt` used by [Sprocket](https://github.com/spikonado/sprocket).

## Releases

Each GitHub release (`vX.Y.Z`) contains:

- Unmodified upstream KiCad nightly builds (verified against KiCad's minisign, Windows code-signing, and Apple Developer ID signatures)
- A `kicad_python` wheel built from `kicad-python` with `patches/kipy-*.patch`
- Per-platform `kicad-routing-tools` archives built from `drandyhaas/KiCadRoutingTools` with `patches/routing-tools-*.patch`
- `requirements.txt` with pinned hashes for Python dependencies
- `manifest.json` describing the release versions and asset names

Releases are built automatically by `.github/workflows/release.yml` on a weekly schedule, on patch/build changes, or via manual dispatch.
