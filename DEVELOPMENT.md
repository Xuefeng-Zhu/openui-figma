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

The fixture runner reads `../openui/spec/fixtures/1.0` or the directory
specified by `OPENUI_FIXTURES`. The Level 2 adapter replays actions and inputs
through lang-core. Figma selection and editing events are part of Phase 2.
The npm parser prints an "Unexpected unmapped Comp node: Query" warning for
the kind-classification fixture, which passes.

The renderer keeps a native frame for every component occurrence. A frame's
key comes from its parent slot, statement ID, and occurrence in that slot.
Content layers are updated inside the frame. The reconciliation tests cover
reordering, repeated references, late sibling insertion, and explicit removal.

The default component catalog is the 84-signature LibrarySpec of the official OpenUI default library, with its upstream MIT license. Previews use lang-core's stream parser and
omit unresolved array children. When those references resolve, the renderer
inserts the new layers and keeps the existing siblings.

All 84 default component signatures have serialized native layer snapshots.
The renderer uses editable text, auto-layout frames, table grids, vector and
shape chart marks, and image fills backed by an embedded placeholder. It
stores the image source and alt text as plugin data. Light and dark share the
same retained layers.

Six bundled prompt examples and a targeted fenced-stream case produce the
same final tree as batch rendering. The targeted case checks both occurrences
of a forward reference before, during, and after its definition arrives.

## Run in Figma desktop

1. From this directory, run `npm ci` and `npm run build`.
2. In an editable Figma design file, choose **Plugins → Development → Import plugin from manifest** and select `manifest.json`.
3. Open **OpenUI Figma** from the Development menu. Start with an **Offline
   example**, enter a chat prompt, or paste a program under **OpenUI Lang source**.

Each render in the same plugin session updates the retained canvas on the
current page. The canvas commands can also use the current source to render on a new
OpenUI page or at the top-left of the selection. **Clear canvas** removes the
managed frame, and **Detach** strips this plugin’s data recursively so the
native layers can be edited independently. Clear and Detach also recognize
canvases left by previous plugin sessions.

The bundled entry point and iframe pass against the mock API. The development
manifest uses a local ID. Figma desktop import and visual review remain for
Phase 3.

## Phase 2

The panel stores endpoint settings in Figma client storage and sends streaming
chat requests from the iframe. Enter the provider's base URL including any API
prefix (for example, `https://api.openai.com/v1`). The manifest lists supported
network hosts. The endpoint must permit browser requests from Figma's iframe,
which has a null origin. The development manifest allows localhost on common
ports, including 11434 for Ollama and 1234 for LM Studio. If your server uses
another port, add its explicit localhost URL to `devAllowedDomains`.
The iframe batches parser updates at 80 ms and the main thread retains the
canvas as snapshots arrive.

**Offline examples** replays curated traces for an acquisition dashboard, a
launch tracker, workspace preferences, and a field guide. Replay uses the
same parser and snapshot path as a live response and requires no endpoint.

Select one button, option, checkbox, or tab on the canvas to activate it.
Deselect and reselect a control to activate it again. **Canvas state** shows
lang-core state and provides editable form fields. The workspace example
checks the required name in the form and runs the bundled local
`validate_workspace_name` tool before setting its saved state. Register a tool
provider to add tool names for `Query` or `Mutation`. `@ToAssistant` starts a follow-up with the current program as
context and reuses the conversation when the program came from chat.
Tabs retain the hidden content layers for editing in Figma.

Static images use placeholder fills. Chart line and area variants use
straight segments for the natural interpolation option.

## Phase 2b

[The gap review](GAP_REVIEW.md) compares the Figma adapter with Lang Core,
React, Swift, and Kotlin and links each requirement to its tests.

- **Canvas theme** restyles the current program in place. The selected mode
  and any configured token overrides apply to native layers and charts.
- **Apply patch** merges the OpenUI Lang source field into the current
  program. **Edit canvas** sends the current program and the requested edit to
  the chat endpoint and applies the completed response as a patch. Cancelled
  edits leave the live program in place. Patch merges retain state, cached
  results for unchanged queries, and matching layer IDs.
- Form fields show errors in **Canvas state** and beside the native control.
  The panel lists parser diagnostic codes, statement IDs, and hints when
  available. Tool loading and failures appear in the panel and on canvas.
  Use **Retry** in the panel or select the retry layer in Figma. Mutation retry
  reruns the failed mutation with current arguments.
- Native layers have descriptive names and store descriptions in the
  `openuiDescription` plugin data key. Image alt text is also preserved in
  `imageAlt`. Native text uses a 12 px minimum and a 4.5:1 minimum contrast
  ratio against its effective background.

### Host extensions

Register extensions on `pluginLibrary` in [src/plugin-config.ts](src/plugin-config.ts)
before running `npm run build`. The same LibrarySpec drives the parser and chat
prompt. The component builder receives evaluated props, child slots, theme
colors, and helpers for retained native views. An `action` prop with the
`#/$defs/ActionExpression` schema makes the frame returned by `render`
selectable for that action.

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
  .setToolProvider({ get_score: async () => ({ score: 42 }) }, [{
    name: "get_score",
    description: "Look up the current score.",
    inputSchema: { type: "object" },
    outputSchema: { type: "object", properties: { score: { type: "number" } } },
    annotations: { readOnlyHint: true },
  }])
  .setThemeTokens("dark", { canvas: "#102030", chart: ["#FF55AA", "#55DDAA"] });
```

`setToolProvider` also accepts an MCP client implementing `callTool`. Supply
tool descriptors to document available calls in generated prompts.
`setThemeTokens` accepts six-digit hex colors for `canvas`, `surface`,
`raised`, `muted`, `border`, `text`, `secondary`, `accent`, `onAccent`,
`danger`, `success`, and `warning`, plus a `chart` color list.

### Verification

Run `npm ci`, `npm run typecheck`, `npm test`, and `npm run build`. The GitHub
Actions workflow runs the same checks with the official OpenUI fixture
checkout pinned beside this repository. The local suite passed all 195 tests.
Figma desktop import and hosted CI
execution were outside local verification.
