# OpenUI Figma

A Figma plugin that renders [OpenUI Lang](https://github.com/thesysdev/openui) into native, editable Figma
layers while an LLM answer streams. Every component becomes real auto-layout frames, text, shapes and
vectors you can keep designing with. Built for the OpenUI Burn The Chat buildathon (Renderer track).

The language core is the official [`@openuidev/lang-core`](https://www.npmjs.com/package/@openuidev/lang-core)
1.3.0, bundled to ES2017 for Figma's plugin sandbox. This repository adds the Figma renderer, the
plugin panel and the host runtime around it.

## Quick start

Use Node.js 22 and the Figma Desktop app.

```sh
git clone https://github.com/Xuefeng-Zhu/openui-figma.git
cd openui-figma
npm ci
npm run build
```

In a Figma design file, choose **Plugins → Development → Import plugin from manifest…**
and pick `manifest.json`. Run **OpenUI Figma** and choose **Offline examples →
Acquisition dashboard** to stream a sample without an API key.

## Status

### Implemented
- OpenUI Lang 1.0 conformance against the official fixtures: Level 1 59/59, Level 2 12/12.
- All 84 default component signatures rendered as native layers (auto-layout frames, editable text,
  table grids, vector/shape charts, image fills), light and dark themes, theme token overrides.
  Line and area charts use monotone cubic paths for natural curves with three or more consecutive points.
  Mixed child arrays render strings, numbers and booleans as editable text, including nested arrays.
- Streaming: previews omit unresolved references (spec §4.5). Layers keep their identity as chunks
  arrive, keyed by slot, statement ID and occurrence. Tests compare completed previews with batch
  parsing for split strings, multiline conditionals and unfinished redefinitions.
  A replacement preview builds beside the committed canvas. Failed or cancelled streams discard
  the preview and keep the partial source in the panel.
  Tabs show the first panel during streaming and retain all panels for later selection.
- Plugin panel: OpenAI-compatible endpoint settings (stored in Figma client storage), streaming chat with
  cancel, four offline example replays that need no API key, paste-and-render of OpenUI Lang source.
- Interactivity: selecting a button, option, checkbox or tab on canvas runs its action
  (`@ToAssistant`, `@OpenUrl`, `@Set`, `@Reset`, `@Run`, custom actions); `$state` and form fields are editable
  from the panel; all nine form validation rules with inline errors; Query/Mutation loading, error and retry.
  Selecting an accordion section's Header layer collapses or expands it, and a carousel's Next slide
  layer shows the following slide.
  Selecting a follow-up suggestion sends its text with the current form values.
  Select an EditableTable cell to edit it in **Canvas state**, then select **Save Changes** or
  **Reset** on the table. A modal opens from its binding and has a **Close dialog** layer.
- Live edits: spec §7 patches merge into the current canvas in place, keeping state and layers.
  An unusable replacement leaves the previous canvas active and keeps the draft and diagnostics in the panel.
- The panel shows parser, runtime, and component builder diagnostics. A builder failure keeps its
  last successful layers while siblings update. The system prompt uses the active library.
- Extension API: register components, actions, library functions, tool providers, and theme tokens on
  `pluginLibrary` before building. Library functions take a parameter schema, a prompt signature, and
  a synchronous implementation that runs in both the panel and plugin sandbox. See [DEVELOPMENT.md](DEVELOPMENT.md).
- Canvas commands: render to a new page, render at selection, clear, detach (plain design layers).
- CI: typecheck, tests and build on GitHub Actions against the pinned upstream fixtures.
- [GAP_REVIEW.md](GAP_REVIEW.md) maps each requirement to the official renderers and to its tests.

### In progress
- Verification inside Figma Desktop, including layout and live provider behavior.
- Figma Community publishing (not yet submitted), demo video.

## Paste or chat

Paste OpenUI Lang into the source field and choose **Render**.

```
root = Stack([title, card])
title = TextContent("Hello from OpenUI", "large-heavy")
card = Card([CardHeader("Figma renderer", "Native, editable layers")])
```

For live chat, enter an OpenAI-compatible base URL (for example `https://api.openai.com/v1`), model and
key in the panel. The endpoint must accept browser requests from Figma's iframe (null origin).

Image slots load PNG, JPEG, and GIF sources after the program commits. Use a base64 image data URL
or an HTTP(S) URL on a host allowed by `manifest.json` that permits the iframe's cross-origin request.
`images.unsplash.com` is included. Layers keep their alt text and show a placeholder while waiting or
if loading fails. See [Figma's image API](https://developers.figma.com/docs/plugins/api/properties/figma-createimage/).

## Verify in Figma Desktop

- Record the Figma Desktop version and import the manifest using the quick start.
- Replay **Acquisition dashboard**. Watch the header appear before playback finishes and the charts
  arrive in place. Check that existing layers stay in place and remain editable in the Layers panel.
- Replay **Workspace preferences** without an API key. Watch the fields appear, then enter
  `Beacon` in **Canvas state**. Select **First Monday of the month** and **Release notes** on
  the canvas. Select **Save preferences** and check that **Last saved** shows
  `Beacon · monthly · Project summary · Release notes`. **Reset** restores the form defaults
  while the saved report stays visible. Closing the plugin clears this local copy.
- Capture the replay and form interaction for the demo video. If testing live chat, record the
  provider and model and check that its response starts drawing during the stream.

## Develop

```sh
npm run fixtures
npm run typecheck
npm test        # single worker
npm run build   # dist/code.js and dist/ui.html
```

`npm run fixtures` fetches `spec/fixtures/1.0` from `thesysdev/openui` at CI's
pinned commit `1d57534909714a1006ad5614444a6bfb3532dc1d` into `.fixtures/1.0`.
The tests also accept a sibling `../openui` checkout or an explicit
`OPENUI_FIXTURES` directory. See [DEVELOPMENT.md](DEVELOPMENT.md) for architecture,
controls, and the extension API.

## License

MIT, see [LICENSE](LICENSE). The bundled default component LibrarySpec comes from OpenUI and keeps its
upstream MIT notice in [src/default-library/LICENSE](src/default-library/LICENSE).
