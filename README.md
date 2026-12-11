# OpenUI Figma

A Figma plugin that renders [OpenUI Lang](https://github.com/thesysdev/openui) into native, editable Figma
layers while an LLM answer streams. Every component becomes real auto-layout frames, text, shapes and
vectors you can keep designing with. Built for the OpenUI Burn The Chat buildathon (Renderer track).

The language core is the official [`@openuidev/lang-core`](https://www.npmjs.com/package/@openuidev/lang-core)
1.3.0, bundled to ES2017 for Figma's plugin sandbox. This repository adds the Figma renderer, the
plugin panel and the host runtime around it.

## Status

### Implemented
- OpenUI Lang 1.0 conformance against the official fixtures: Level 1 59/59, Level 2 12/12.
- All 84 default component signatures rendered as native layers (auto-layout frames, editable text,
  table grids, vector/shape charts, image placeholders), light and dark themes, theme token overrides.
- Streaming: previews omit unresolved references (spec §4.5), the final tree equals a batch parse, and
  layers keep their identity as chunks arrive (keyed by slot, statement id and occurrence).
- Plugin panel: OpenAI-compatible endpoint settings (stored in Figma client storage), streaming chat with
  cancel, four offline example replays that need no API key, paste-and-render of OpenUI Lang source.
- Interactivity: selecting a button, option, checkbox or tab on canvas runs its action
  (`@ToAssistant`, `@OpenUrl`, `@Set`, `@Reset`, `@Run`, custom actions); `$state` and form fields are editable
  from the panel; all nine form validation rules with inline errors; Query/Mutation loading, error and retry.
- Live edits: spec §7 patches merge into the current canvas in place, keeping state and layers.
- Parser diagnostics (code, statement id, hint) in the panel; system prompt generated from the active library.
- Extension API: register custom components (schema + prompt signature + Figma builder), custom actions,
  tool providers (function map or MCP client) and theme tokens. See [DEVELOPMENT.md](DEVELOPMENT.md).
- Canvas commands: render to a new page, render at selection, clear, detach (plain design layers).
- CI: typecheck, 195 tests and build on GitHub Actions against the pinned upstream fixtures.
- [GAP_REVIEW.md](GAP_REVIEW.md) maps each requirement to the official renderers and to its tests.

### In progress
- Verification inside Figma desktop. All checks so far run against a typed in-memory Figma API mock
  and the bundled plugin; a real-Figma pass and visual polish are next.
- Remote images render as placeholder fills; line/area charts use straight segments for natural curves.
- Figma Community publishing (not yet submitted), demo video.

## Install (Figma desktop)

Development plugins load only in the Figma desktop app.

```sh
git clone https://github.com/Xuefeng-Zhu/openui-figma.git
cd openui-figma
npm ci
npm run build
```

In a Figma design file choose **Plugins → Development → Import plugin from manifest…** and pick
`manifest.json`. Run **OpenUI Figma**, then start with an **Offline example**, chat with your endpoint, or
paste OpenUI Lang such as:

```
root = Stack([title, card])
title = TextContent("Hello from OpenUI", "large-heavy")
card = Card([CardHeader("Figma renderer", "Native, editable layers")])
```

For live chat, enter an OpenAI-compatible base URL (for example `https://api.openai.com/v1`), model and
key in the panel. The endpoint must accept browser requests from Figma's iframe (null origin).

## Develop

```sh
npm run typecheck
npm test        # single worker; expects the OpenUI fixtures at ../openui/spec/fixtures/1.0
npm run build   # dist/code.js and dist/ui.html
```

Set `OPENUI_FIXTURES` to point the conformance tests at another fixture directory. See
[DEVELOPMENT.md](DEVELOPMENT.md) for architecture, controls and the extension API.

## License

MIT, see [LICENSE](LICENSE). The bundled default component LibrarySpec comes from OpenUI and keeps its
upstream MIT notice in [src/default-library/LICENSE](src/default-library/LICENSE).
