# Diagram specs

A diagram spec describes a diagram by what it says: the boxes, what leads to what, which boxes
belong together and what each one is for. `npm run diagram` turns it into a localframe file, laid
out and styled, plus a picture and a list of problems. Nobody writing a spec (a person or an AI)
places, sizes or colours anything by hand.

This page is written to be handed to an AI agent as its instructions.

## The loop

```bash
npm run diagram -- my-diagram.json
```

For `my-diagram.json` this writes, next to it (or in `--out <dir>`):

| file | what it is |
| --- | --- |
| `my-diagram.localframe.json` | the diagram: Import file in localframe opens it, fully editable |
| `my-diagram.png`, `.svg` | a picture of it (PNG needs Playwright's Chromium; `--no-png` skips it) |
| `my-diagram.lint.json` | the problems found, each with what to change in the spec |

It prints the problems too, and exits 1 on a spec it can't read or a diagram with errors.

**Work like this**: write the spec, run it, look at the PNG, read the lint, change the spec, run it
again. Stop when there are no warnings left that you can fix and the picture says what it should.
Never edit the `.localframe.json` to fix layout: change the spec.

## Without a terminal: a link, or a paste

An AI in a chat (with no tools to run) can still hand over a finished diagram:

- **A link.** `https://baeseungwon1010.github.io/localframe/#/diagram/` followed by the spec as
  JSON, percent-encoded (what `encodeURIComponent` does). Opening it draws the diagram, shows it
  and offers to save it. The spec stays in the link: the part after `#` never reaches a server.
  Chat apps may cut links over about 8000 characters, so keep the spec short.
- **A paste.** Copy the spec's JSON, open localframe and press Ctrl+V (⌘V) on the file list, or
  use Import file on a `.json` file holding it. It opens as a board.
- **Mermaid.** A Mermaid flowchart (`flowchart TD` / `graph LR`) pasted the same way, imported as
  a `.mmd` file or given to `npm run diagram`, is read as the spec it says: nodes and their shapes,
  edge words, dashes, arrowheads, subgraphs as groups. Styling is dropped, but a node's class or
  fill says its role: a class named like `error` or a red fill is `danger`, a blue one `primary`. A spec says more (roles,
  notes), so write one when you can; use this for charts that already exist.
  Some marks have no match and are drawn plainly: `--o` and `--x` ends (and `o--o`, `x--x`) as arrowheads, `==>` as
  a normal line, `{{hexagon}}` and `[[subroutine]]` as boxes. A node listed inside a subgraph
  belongs to it, wherever it was first used, and a subgraph inside another is a group inside that one.
  An edge to a subgraph goes to its first node, and one from it leaves its last. The newer
  `A@{ shape: diam, label: "Ok?" }` form reads too (shapes without a match are boxes), and
  `A ~~~ B` draws no edge.
  A state diagram (`stateDiagram-v2`) reads too: states and transitions with their words, `[*]` as
  Start and End, a composite state as a group, `<<choice>>` as a bare branch point, descriptions and notes
  as a state's note.
  An ER diagram (`erDiagram`) reads too: each entity a box with its attributes (keys marked), one a line, as
  its note, each relationship a line with its name and how many on each end (`places (1 to 0..*)`),
  dashed where it isn't identifying.
  A class diagram (`classDiagram`) reads too: each class a box with its stereotype and members, one a
  line, as its note, each relationship a line saying what it is (`extends`, `implements`, `has`, `uses`, or
  its own label) with how many on each end, a parent marked by a hollow arrowhead, and a namespace
  as a group. A sequence diagram (`sequenceDiagram`) reads as a sequence: its participants and
  actors, messages (`->>` a call, `-->>` a reply, `-x` and `-)` drawn as arrows), notes, and
  blocks (`loop`, `alt`/`else`, `opt`, `par`/`and`, `critical`, `break`), and activations (`->>+`,
  `-->>-`, `activate`); `autonumber` numbers the messages, and `box`es are dropped. A mind map (`mindmap`)
  reads as a tree from left to right: each topic joined by a plain line to the one it's indented under.

- **Back from a board.** In the editor, *Copy as diagram spec* (right-click, or the command
  palette) copies the selection, or the whole page, as a spec: its boxes, connectors, groups and
  heading, edits included. Hand it to an AI with what to change, and paste the answer on the file
  list: it's drawn again, laid out afresh.

Without the picture and the lint, check the spec against the rules below before handing it over.

## The spec

```json
{
  "title": "Checkout",
  "subtitle": "What happens after Pay is pressed",
  "direction": "right",
  "groups": [{ "id": "pay", "title": "Payment provider", "nodes": ["card", "charge"] }],
  "nodes": [
    "cart: Cart",
    { "id": "card", "text": "Card details", "note": "Number, expiry, CVC" },
    "charge: Charge the card",
    { "id": "ok", "text": "Paid", "role": "ok" },
    { "id": "fail", "text": "Declined", "role": "danger" }
  ],
  "edges": [
    "cart -> card: Pay",
    "card -> charge",
    "charge -> ok: approved",
    "charge -> fail: declined",
    "fail --> card: try again"
  ]
}
```

### Top level

| key | | |
| --- | --- | --- |
| `title` | optional | shown large, top left |
| `subtitle` | optional | one line under the title: what the diagram is about |
| `kind` | `flow` (default) or `sequence` | boxes laid out by what leads to what, or messages in order (see [Sequences](#sequences)) |
| `direction` | `right` (default) or `down` | which way the flow runs |
| `nodes` | required, 1 to 200 | the boxes |
| `edges` | optional | what leads to what |
| `groups` | optional | boxes that belong together, drawn in a frame with a title |

### Nodes

A node is a string or an object.

- `"id"`: a box whose text is its id.
- `"id: Text"`: a box with an id and its own text.
- `{ "id", "text", "note", "shape", "role", "group" }`, all but `id` optional:
  - `text`: the words in the box (short: a name or a step). A `diamond` with `"text": ""` is a
    bare branch point, drawn small.
  - `note`: one or two smaller lines under the text, for detail. A line break (`\n`) is kept: a
    list (an entity's fields, a class's methods) reads best one item a line.
  - `shape`: `box` (default), `pill`, `ellipse`, `diamond` (a decision), `cylinder` (a store or
    database), `document`, `chevron` (a step in a sequence), `parallelogram` (input or output),
    `bubble` (something said: tied by a plain line, `say -- box`, to one box, its tail points
    there), `note` (a sticky note).
  - `role`: what the box is, which picks its colour:

    | role | use it for | colour |
    | --- | --- | --- |
    | `default` | most boxes | white |
    | `primary` | the one box the diagram is about | blue |
    | `ok` | a good outcome | green |
    | `warning` | a doubtful outcome, a check | yellow |
    | `danger` | a bad outcome, a block | red |
    | `external` | something outside the system (a service, a third party) | violet |
    | `muted` | optional or minor | grey, dashed |
  - `group`: the id of the group it belongs to (or list it in the group's `nodes`).

### Edges

A string or an object.

- `"a -> b"`: an arrow from a to b. `"a -> b: label"` puts words on it.
- `"a --> b"`: dashed (a return, a retry, something optional).
- `"a <-> b"`: both ways, for a request and its answer. Label it `"request / answer"`; this is
  clearer than two arrows.
- `"a -- b"`: a plain line. It says two boxes are related, not that one comes after the other, so
  it doesn't move them along the flow: use it for links between boxes of the same step (people who
  pair, services that talk sideways). Where every edge is one (an ER diagram, a mind map) they're
  followed as written, from `from` to `to`.
- `"a <- b: extends"`: the arrowhead on a, though a still comes first (a parent class above the
  class that extends it). `<--` is the same, dashed.
- `"a -> a: retry"`: back to the same box, drawn as a small loop round its corner.
- `{ "from", "to", "label", "style": "solid" | "dashed", "arrow": "end" | "start" | "both" | "none" }`.
  `"start"` puts the arrowhead at `from`: the boxes are still laid out from `from` to `to` (a
  parent class above the classes that extend it, say). `"head": "hollow"` draws the arrowheads as
  outlines, as UML marks what a class extends or implements.

### Groups

`{ "id", "title", "nodes": [...], "role", "in" }`. A frame around the boxes, with its title inside
the top. The role tints the frame (`muted`, grey, if left out). `in` names a group this one is
drawn inside (a subnet in a VPC, a QA stage in a release): the outer frame goes round the inner
one and its own boxes. A group can hold only groups, with no boxes of its own.

Groups one after another in the flow (sources, then ingest, then storage) each take steps of their
own; a dashed edge from a later group back to an earlier one (to a dead-letter store, say) is drawn
as a way back, and so is one edge back where three or more go forward (a queue feeding a service
that sends to it). Groups that take turns (a customer, a shop and a warehouse handing work back and
forth) are drawn as swimlanes: one lane each, across the flow, when every box is in a group and
none is inside another.

### Sequences

`"kind": "sequence"` draws who says what to whom, in order: the nodes are the participants, side by
side along the top in the order listed, each with a dashed lifeline down the page, and the edges
are the messages, one below the other in the order written. `a -> b: words` is a call, `b --> a:
words` a reply (dashed), and `a -> a: words` something a does itself, drawn as a loop beside its
lifeline. Two more kinds of line go among the edges:

- `"note a: words"` puts a note over a's lifeline at that point; `"note a, c: words"` spans from a
  to c. (Or `{ "note": "words", "over": ["a", "c"] }`.)
- `"loop: every minute"` opens a block round the messages after it, up to `"end"`. A block is
  `loop`, `alt` (one of several ways), `opt` (only if), `par` (at the same time), `critical` or
  `break`; inside an `alt`, `"else: declined"` starts the next way (`and` in a `par`, `option` in
  a `critical`). Blocks go inside blocks. (Or `{ "block": "loop", "label": "every minute" }`.)
- `"activate b"` marks b busy from there (straight after a message to b, from that message), a bar
  on its lifeline, up to `"deactivate b"` (straight after a message from b, at that message).

```json
{
  "kind": "sequence",
  "title": "Sign in",
  "nodes": ["user: User", "web: Web app", "api: Auth API"],
  "edges": [
    "user -> web: Email and password",
    "web -> api: POST /login",
    "api -> api: Check the hash",
    "alt: Right password",
    "api --> web: Session token",
    "else: Wrong password",
    "api --> web: 401",
    "note api: Locks after 5 tries",
    "end"
  ]
}
```

A sequence has no groups, and `direction` doesn't apply. Keep the labels short: they sit on the
arrows, and a long one pushes the lifelines apart.

## What makes a good diagram

The builder takes care of layout and looks. What it can't fix is what the spec says:

- **A flow or a sequence.** What leads to what (steps, parts and how they connect) is a flow. Who
  says what to whom and in which order (calls between services, a login handshake) is a sequence:
  there the order of the messages is the point, and a flow would lose it.
- **One idea per diagram.** If it needs more than about 15 boxes, or the lint says the text gets
  tiny, make two diagrams (an overview and a detail) instead of one crowded one.
- **Short box text, details in the note.** A box's text names the thing in a few words
  (under 40 characters); the note says the rest (under 90).
- **List nodes in the order the flow visits them.** The layout follows edges, but ties go by the
  order given; this keeps edges from crossing.
- **Colour for meaning only.** Most boxes stay `default`. Give a role to the few boxes it singles
  out: outcomes, warnings, the main subject. If everything is coloured, nothing stands out.
- **Label edges when the arrow alone is ambiguous** (what is passed, which answer), not every one.
- **One edge for a request and its reply** (`<->` with `"ask / answer"`), and dashed edges for the
  way back. Never two edges in the same direction between the same two boxes: they are drawn on
  the same path and one hides the other (lint `same-path`).
- **Boxes outside every group** (a third party, a client) are fine: list them in flow order and the
  builder keeps them out of the frames.
- **Groups for real boundaries**: stages of a pipeline, inside versus outside a system, teams.
  A group's boxes should be next to each other in the flow, or their frames overlap.
- **A long chain reads better going down** (`"direction": "down"`) than as one very wide row.

## Lint codes

| code | level | means | do |
| --- | --- | --- | --- |
| `overlap` | error | two boxes overlap | report it: it's a builder bug |
| `overflow` | error | a box's words don't fit | shorten the text |
| `tiny-text` | warn | fitted to 1600px wide, the smallest text drops under 12px | split the diagram, or shorten labels; go `down` only for a long chain (a wide architecture gets worse) |
| `long-text` | warn | box text over 40 characters | move detail to the note |
| `long-note` | warn | note over 90 characters | shorten, or make it its own box |
| `long-edge-label` | warn | words on an edge wrap onto two lines (about 24 characters) | name what passes, in a few words |
| `edge-through-box` | warn | an edge runs through another box | reorder nodes, or add a step |
| `edge-along-box` | warn | a long run of an edge stops just short of another box, heading at it, so it looks like it goes there | reorder the nodes, or report it |
| `edge-along-frame` | warn | a run of an edge lies along a group's dashed side, so it reads as part of the frame | reorder the nodes or groups, or report it |
| `crossings` | info/warn | edges cross | list nodes in flow order, group related ones |
| `group-overlap` | warn | two group frames overlap | keep each group's boxes in their own run of steps; for groups that take turns, put every box in a group (none nested) to get swimlanes |
| `box-in-group` | warn | a box is drawn inside a group it isn't in | add it to the group, or report it: the builder should keep it out |
| `edge-over-words` | warn | an edge runs through another edge's words | reorder the nodes, or report it: the builder places words clear of other edges |
| `shared-run` | warn | two edges between different boxes run along one line for a stretch | reorder the nodes, or report it: the builder gives each its own lane |
| `edge-over-title` | warn | an edge runs over a group's title | reorder the nodes or groups, or report it: the builder routes round titles |
| `same-path` | warn | two edges are drawn on top of each other | make them one edge (`<->`, `"there / back"`) |
| `crowded-layer` | warn | more than 7 boxes side by side | group them, or split |
| `too-much-colour` | info | most boxes have a role colour | keep roles for the few that matter |
| `too-big` | warn | over 40 boxes | split it |
