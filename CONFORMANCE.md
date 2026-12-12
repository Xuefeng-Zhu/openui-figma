# Conformance

| Check | Status | Coverage |
| --- | --- | --- |
| CI error detection and toolchain pinning | Pass | Local workflow checks verified the Node.js 22.23.5 archive checksum, installed locked dependencies, checked types, ran the offline suite including nullable content, and built the plugin. All five commands rejected error markers on either output stream, preserved exit code 7, and accepted warning-only output. |
| Offline installation and demo | Unverified | The README covers plugin setup, native Hello layers and offline replay. The workspace interaction test checks form validation, a local write, a refreshed report and the submitted values after reset. |
| Library extensions and setup failures | Unverified | Registration tests cover names, signatures, nested schemas and preservation of defaults. Plugin tests cover custom components, functions and actions, recovery from builder errors, setup diagnostics, Figma notifications and a clean Hello render. |
