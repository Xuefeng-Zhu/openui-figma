# Conformance

| Check | Status | Coverage |
| --- | --- | --- |
| CI error detection and toolchain pinning | Pass | Workflow checks verified the Node.js 22.23.5 archive checksum, installed locked dependencies, checked types, ran the offline suite including nullable content, and built the plugin. All five commands rejected error markers on either output stream, preserved exit code 7, and accepted warning-only output. |
| Offline installation and demo | Unverified | The README covers plugin setup, native Hello layers and offline replay. The workspace interaction test checks form validation, a local write, a refreshed report and the submitted values after reset. |
| Library extensions and setup failures | Unverified | Registration tests cover names, signatures, nested schemas and preservation of defaults. Plugin tests cover custom components, functions and actions, recovery from builder errors, setup diagnostics, Figma notifications and a clean Hello render. |
| Native widgets with nullable lists | Unverified | Canvas tests check that tags and gallery images show A and B in order and keep the following text during preview and after completion. The slider test checks two thumbs and panel values changing from `[1, 3]` to `[1, 4]` when the second field is edited. |
| Chat stream delivery | Unverified | Panel and loopback tests cover byte-split UTF-8, multiline CRLF events, combined deltas, chunked transfer, hidden metadata, rapid completions, replacement previews and cancellation. A truncated HTTP 200 response must report failure. |
| Stream completion and incremental edits | Unverified | Split-point tests cover unfinished redefinitions with trailing comments. Patch cases cover multiline conditionals, stored retries, deletion, duplicate names, independent tools and cached reads. |
| Form actions and state | Unverified | Form tests compare displayed, validated and submitted defaults for bound radio, slider and checkbox controls, including changes made by earlier action steps. |
| Expression evaluation | Unverified | Preview and plugin tests cover omitted references, nested Each bindings, component member access, conditional diagnostics, computed defaults and read and write arguments. |
| Native layer recovery | Unverified | Tests cover scalar insertion, designer edits, child order and retry. Failed allocations and late writes must preserve the prior state, source, layers and actions. |
| Query lifecycle | Unverified | Plugin tests cover overlapping filter changes, stale replies, dependent calls, and polling across completed, failed and cancelled edits. |
| Chart interpolation | Pass | Natural line and area runs use cubic paths for three or more points. |
