# OpenUI Figma development notes

## Phase 1

The project uses strict TypeScript, single-worker Vitest, and an ES2017 esbuild
bundle. The npm release of `@openuidev/lang-core` is pinned to 1.3.0.

`FigmaMock` implements the renderer's typed subset of the Plugin API. Nodes
track page ownership, child order, plugin data, and creation and removal
counts. Text edits require the font to finish loading first.

| OpenUI 1.0 suite | Result |
| --- | ---: |
| Level 1 program fixtures | 59/59 |
| Level 2 headless runtime interactions | 12/12 |

Run `npm run fixtures` to fetch the CI-pinned upstream fixtures into
`.fixtures/1.0`. The runner also accepts a sibling
`../openui/spec/fixtures/1.0` checkout or an explicit `OPENUI_FIXTURES`
override. The Level 2 adapter replays actions and inputs
through lang-core. Figma selection and editing events are part of Phase 2.
The npm parser prints an "Unexpected unmapped Comp node: Query" warning for
the kind-classification fixture, which passes.

The renderer keeps a native frame for every component occurrence. A frame's
key comes from its parent slot, statement ID, and occurrence in that slot.
Scalar children in arrays use their containing slot, typed value, and
occurrence, so inserting a resolved component preserves the text layers.
Nested arrays are traversed recursively, and null produces no layer.
Content layers are updated inside the frame. The reconciliation tests cover
reordering, repeated references, late sibling insertion, and explicit removal.

The default component catalog is the 84-signature LibrarySpec from
the official OpenUI default library, with its upstream MIT license. Previews use lang-core's stream parser and
omit unresolved array children. When those references resolve, the renderer
inserts the new layers and keeps the existing siblings.

All 84 default component signatures have serialized native layer snapshots.
The renderer uses editable text, auto-layout frames, table grids, vector and
shape chart marks, and image fills backed by a placeholder until loaded. Light
and dark share the same retained layers.

Six bundled prompt examples and a targeted fenced-stream case produce the
same final tree as batch rendering. The targeted case checks both occurrences
of a forward reference before, during, and after its definition arrives.

## Run in Figma desktop

1. With Node.js 22, run `npm ci` and `npm run build` from this directory.
2. In an editable Figma design file, choose **Plugins → Development → Import plugin from manifest** and select `manifest.json`.
3. Open **OpenUI Figma** from the Development menu. Choose **Offline examples →
   Acquisition dashboard**, enter a chat prompt, or paste OpenUI Lang source.

Each completed render in the same plugin session updates the retained canvas on the
current page. After a restart, the first ordinary render starts 32 px to the right
of the rightmost OpenUI canvas so previous manual edits remain intact.
The canvas commands can also use the current source to render on a new
OpenUI page or at the top-left of the selection. **Clear canvas** removes the
managed frame, and **Detach** strips this plugin’s data recursively so the
native layers can be edited independently. Clear and Detach also recognize
canvases left by previous plugin sessions.

Figma Desktop checks the raw sandbox bundle for dynamic imports, even inside
comments. The build removes ordinary comments and checks the emitted code.
The iframe sends a fresh random channel ID with its initial settings request.
The sandbox echoes that ID on replies because Desktop can relay them from a
window other than the immediate parent. Only replies for the current panel
are processed. The channel ID is never stored with endpoint settings.

## Phase 2

The panel stores endpoint settings in Figma client storage and sends streaming
chat requests from the iframe. Enter the provider's base URL including any API
prefix (for example, `https://api.openai.com/v1`). The manifest lists supported
network hosts. The endpoint must permit browser requests from Figma's iframe,
which has a null origin. The development manifest allows localhost on common
ports, including 11434 for Ollama and 1234 for LM Studio. If your server uses
another port, add its explicit localhost URL to `devAllowedDomains`.
The iframe batches parser updates at 80 ms. The main thread paints one
snapshot at a time and keeps the latest pending preview. Replacement previews
build in a temporary native frame alongside the committed canvas. A completed
stream reconciles the final program and enables its interactions. On failure or
cancellation, the panel keeps the partial source and the preview is removed.

**Offline examples** replays curated traces for an acquisition dashboard, a
launch tracker, workspace preferences, and a field guide. Replay uses the
same parser and snapshot path as a live response and requires no endpoint.

Select one button, option, checkbox, or tab on the canvas to activate it.
Deselect and reselect a control to activate it again. **Canvas state** shows
lang-core state and provides editable form fields. The workspace example
validates the name and writes the name, cadence and report options to
`save_workspace_preferences`. The action then reruns `get_workspace_preferences`
to display the submitted values on the canvas. Both tools share an in-memory
copy for the lifetime of the plugin's tool provider. Register a tool
provider to add tool names for `Query` or `Mutation`. `@ToAssistant` starts a follow-up with the current program as
context and reuses the conversation when the program came from chat.
Follow-up suggestions send their displayed text and the enclosing form's
current values. Tabs show the first panel during preview and keep hidden
panels as editable layers.

Submit validation applies to the button's enclosing form. Actions outside a
form still receive page-level field values. Table cells can contain interactive
components. Select an EditableTable cell to open its typed editor in **Canvas
state**. **Save Changes** publishes the changed rows in the named field and
starts an assistant follow-up. **Reset** restores the last saved rows or the
initial rows if the table has never been saved. A bound modal defaults to closed
when its open value is unset. **Close dialog** writes false to that field.
A visible bound callout dismisses itself after three seconds.

After commit the iframe decodes base64 data URLs and fetches HTTP(S) sources
from manifest-allowed hosts. Remote servers must permit cross-origin access
from the iframe. The plugin passes PNG, JPEG, or GIF bytes to
`figma.createImage`, caches each source for the session, and keeps the
placeholder while loading or after an error. The same layer carries the fill,
a short image ID, and bounded alt text. Keeping the source in memory lets even a
large data URL use a small plugin data entry. Line and area charts use monotone
cubic paths for natural interpolation on runs of three or more points. Two
points form a straight segment and an isolated point renders as a dot.

## Phase 2b

[The gap review](GAP_REVIEW.md) compares the Figma adapter with Lang Core,
React, Swift, and Kotlin and links each requirement to its tests.

- **Canvas theme** restyles the current program in place. The selected mode
  and any configured token overrides apply to native layers and charts.
- **Apply patch** merges the OpenUI Lang source field into the current
  program. **Edit canvas** sends the current program and the requested edit to
  the chat endpoint and applies the completed response as a patch. Cancelled
  edits leave the live program in place. Patch merges retain state, cached
  results for unchanged queries, and matching layer IDs. The plugin evaluates
  the merged program before committing it. An unusable replacement leaves the
  current program active and keeps the draft and its diagnostics in the panel.
  A renderable query-driven entry can wait for data. Explicit deletion of the
  final entry removes the managed canvas and keeps the merged session patchable.
- Form fields show errors in **Canvas state** and beside the native control.
  The panel lists diagnostic codes, statement IDs, and hints when available.
  Missing-root, enum, and runtime expression diagnostics wait for stream completion.
  When a builder throws, its last successful layers remain while the siblings
  update. The `render-error` diagnostic includes the component and statement
  ID. Tool loading and failures appear in the panel and on canvas.
  Use **Retry** in the panel or select the retry layer in Figma. Mutation retry
  reruns the failed mutation with current arguments.
- Native layers have descriptive names and store descriptions in the
  `openuiDescription` plugin data key. Image alt text is also preserved in
  `imageAlt`. Native text uses a 12 px minimum and a 4.5:1 minimum contrast
  ratio against its effective background.

### Host extensions

Register extensions on `pluginLibrary` inside the `configurePluginLibrary` callback in [src/plugin-config.ts](src/plugin-config.ts)
before running `npm run build`. If registration fails, Figma and the panel report the setup error. Correct the registration and rebuild. The same LibrarySpec drives the parser and chat
prompt. Both bundles load the registration file, so keep registration code
independent of host globals and call host APIs inside their handlers. The
component builder receives evaluated props, child slots, theme
colors, and helpers for retained native views. An `action` prop with the
`#/$defs/ActionExpression` schema makes the frame returned by `render`
selectable for that action. Component registrations can declare `reactiveProps`
as a list of bindable property names. Built-in bindings use explicit property
metadata, and older custom signature declarations still work.

```ts
pluginLibrary
  .registerComponent("Stamp", {
    signature: "Stamp(title: string)",
    description: "A short release label.",
    schema: {
      type: "object",
      properties: { title: { type: "string" } },
      required: ["title"],
    },
    builder: ({ caption, render, palette }) =>
      render(caption("title", { bold: true }), { fill: palette.raised, padding: 8 }),
  })
  .registerAction("RecordScore", {
    signature: "RecordScore(score: number)",
    description: "Record a score in the host.",
    params: {
      type: "object",
      properties: { score: { type: "number" } },
      required: ["score"],
    },
    handle: ({ params }) => console.log(params.score),
  })
  .registerFunction("Upper", {
    signature: "Upper(value: string) → string",
    description: "Convert text to uppercase.",
    params: {
      type: "object",
      properties: { value: { type: "string" } },
      required: ["value"],
    },
    returns: { type: "string" },
    fn: ({ value }) => String(value).toUpperCase(),
  })
  .setToolProvider({ get_score: async () => ({ score: 42 }) }, [{
    name: "get_score",
    description: "Look up the current score.",
    inputSchema: { type: "object" },
    outputSchema: { type: "object", properties: { score: { type: "number" } } },
    annotations: { readOnlyHint: true },
  }])
  .setThemeTokens("dark", { canvas: "#102030", chart: ["#FF55AA", "#55DDAA"] });
```

Call the example function as `@Upper("ready")`. Its implementation runs
synchronously in preview and live evaluation. Keep it pure because the
evaluator may call it more than once. Functions receive named parameters in
the schema's positional order. Parameter and return schemas drive runtime
validation.
Runtime expression diagnostics appear after the stream completes, when
arguments have settled.

`setToolProvider` also accepts an MCP client implementing `callTool`. Supply
tool descriptors to document available calls in generated prompts.
`setThemeTokens` accepts six-digit hex colors for `canvas`, `surface`,
`raised`, `muted`, `border`, `text`, `secondary`, `accent`, `onAccent`,
`danger`, `success`, and `warning`, plus a `chart` color list.

### Verification

Typecheck, the full test suite and the build for both manifest entry points
pass locally. The regression tests cover patch allocation recovery, clean
validation after reset, assistant form names, deduplicated diagnostics,
retained streamed text, and native layout and text properties. The suite
includes the **59 Level 1 program fixtures**, the **12 Level 2 interaction
fixtures**, plugin tests driven through the sandbox message handlers
(`tests/plugin-*.test.ts`, grouped by forms, canvas, streaming, tools and
patches around `tests/plugin-harness.ts`), and all four offline replays. Vitest prints the current counts. Run it with
`npx vitest run --pool=forks --no-file-parallelism`. The GitHub Actions workflow
uses the same flags with the pinned upstream checkout beside this repository.
See [GAP_REVIEW.md](GAP_REVIEW.md) for fixed, official-shared and open
findings. The Desktop startup fixes above respond to Desktop behavior, but no
Desktop version or session is recorded in this repository. Desktop layout, the
demo recording, live-provider behavior, real-host image loading, and hosted CI
execution remain unverified.
