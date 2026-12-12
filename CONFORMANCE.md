# Conformance

| Check | Status | Coverage |
| --- | --- | --- |
| CI error detection and toolchain pinning | Pass | Local workflow checks verified the Node.js 22.23.5 archive checksum, installed locked dependencies, checked types, ran the offline suite including nullable content, and built the plugin. All five commands rejected error markers on either output stream, preserved exit code 7, and accepted warning-only output. |
