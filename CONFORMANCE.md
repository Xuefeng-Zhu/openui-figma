# Conformance

| Check | Status | Coverage |
| --- | --- | --- |
| CI error detection and toolchain pinning | Pass | Workflow checks verified the Node.js 22.23.5 archive checksum, installed locked dependencies, checked types, ran the offline suite including nullable content, and built the plugin. All five commands rejected error markers on either output stream, preserved exit code 7, and accepted warning-only output. |
| Offline installation and demo | Unverified | The README covers plugin setup, native Hello layers and offline replay. The workspace interaction test checks form validation, a local write, a refreshed report and the submitted values after reset. |
| Library extensions and setup failures | Unverified | Registration tests cover names, signatures, nested schemas and preservation of defaults. Plugin tests cover custom components, functions and actions, recovery from builder errors, setup diagnostics, Figma notifications and a clean Hello render. |
| Native widgets with nullable lists | Unverified | Canvas tests check that tags and gallery images show A and B in order and keep the following text during preview and after completion. The slider test checks two thumbs and panel values changing from `[1, 3]` to `[1, 4]` when the second field is edited. |
| Chat stream delivery | Unverified | Panel and loopback tests cover byte-split UTF-8, multiline CRLF events, combined deltas, chunked transfer, replacement previews, hidden context, source and chat history. They check completion by `[DONE]` or a stop reason and rejection of a truncated HTTP 200 response. |
| Stream completion and incremental edits | Unverified | Split-point tests cover unfinished redefinitions and multiline conditionals. Plugin tests cover independent tools, argument dependencies, cached reads, and polling across completed, failed and cancelled edits. |
| Form actions and state | Unverified | Tests cover secondary submissions, mixed field bindings, page payloads, tab removal, and object-valued variables across commit and Set. |
| Expression evaluation | Unverified | Preview and canvas cases cover unresolved array members, component member access and nested Each bindings. |
| Native layer recovery | Unverified | Tests cover scalar insertion, late text writes, designer edits, child order, actions, redraw and retry. |
| Chart interpolation | Unverified | Natural line and area runs use cubic paths for three or more points. |
