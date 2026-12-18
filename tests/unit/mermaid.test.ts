import { describe, expect, it } from 'vitest';
import { buildDiagram } from '../../src/diagram/build.ts';
import { lintDiagram } from '../../src/diagram/lint.ts';
import { isMermaid, specFromMermaid } from '../../src/diagram/mermaid.ts';

describe('Mermaid flowcharts', () => {
  it('are told apart from other text', () => {
    expect(isMermaid('flowchart LR\n  a --> b')).toBe(true);
    expect(isMermaid('%% a comment\ngraph TD;\nA-->B')).toBe(true);
    expect(isMermaid('---\ntitle: x\n---\nflowchart TB\na-->b')).toBe(true);
    expect(isMermaid('{"nodes":["a"]}')).toBe(false);
    expect(isMermaid('flow of work\na then b')).toBe(false);
  });

  it('read as a spec: shapes, words, dashes, arrowheads, chains and &', () => {
    const spec = specFromMermaid(`flowchart LR
      A([Start]) --> B{"Is it ok?"}
      B -- yes --> C[(Store)]
      B -.->|no| D[/Input/]
      C <--> E((Done)) --- F
      A & F --> G>Flag]; G ==> H[[Sub]]
      classDef hot fill:#f00
      class A hot`);
    expect(spec.direction).toBe('right');
    expect(spec.nodes).toEqual([
      { id: 'A', text: 'Start', shape: 'pill', role: 'danger' },
      { id: 'B', text: 'Is it ok?', shape: 'diamond' },
      { id: 'C', text: 'Store', shape: 'cylinder' },
      { id: 'D', text: 'Input', shape: 'parallelogram' },
      { id: 'E', text: 'Done', shape: 'ellipse' },
      { id: 'F' },
      { id: 'G', text: 'Flag', shape: 'chevron' },
      { id: 'H', text: 'Sub' },
    ]);
    expect(spec.edges).toEqual([
      { from: 'A', to: 'B' },
      { from: 'B', to: 'C', label: 'yes' },
      { from: 'B', to: 'D', label: 'no', style: 'dashed' },
      { from: 'C', to: 'E', arrow: 'both' },
      { from: 'E', to: 'F', arrow: 'none' },
      { from: 'A', to: 'G' },
      { from: 'F', to: 'G' },
      { from: 'G', to: 'H' },
    ]);
  });

  it('keep subgraphs as groups, and draw cleanly', () => {
    const spec = specFromMermaid(`graph TD
      subgraph api [API layer]
        gw[Gateway] --> svc[Service]
      end
      subgraph data
        db[(DB)]
      end
      user[사용자<br/>브라우저] --> gw
      svc --> db`);
    expect(spec.direction).toBe('down');
    expect(spec.groups).toEqual([{ id: 'api', title: 'API layer' }, { id: 'data', title: 'data' }]);
    expect(spec.nodes.find((n) => typeof n !== 'string' && n.id === 'user')).toEqual({ id: 'user', text: '사용자 브라우저' });
    const b = buildDiagram(spec);
    expect(lintDiagram(b).issues.filter((i) => i.level === 'error')).toEqual([]);
  });

  it('put a node in the subgraph it is listed in, even if it was used before', () => {
    const spec = specFromMermaid(`flowchart LR
      a --> b --> c
      subgraph S [Stage one]
        a
        b
      end`);
    expect(spec.nodes).toEqual([{ id: 'a', group: 'S' }, { id: 'b', group: 'S' }, { id: 'c' }]);
  });

  it('keep a subgraph inside the one it is written in', () => {
    const spec = specFromMermaid(`flowchart TD
      subgraph release [Release]
        cut
        subgraph qa [QA]
          rc --> test
        end
      end`);
    expect(spec.groups).toEqual([{ id: 'release', title: 'Release' }, { id: 'qa', title: 'QA', in: 'release' }]);
  });

  it('take the title from front matter', () => {
    expect(specFromMermaid('---\ntitle: "Deploy flow"\n---\nflowchart LR\n a --> b').title).toBe('Deploy flow');
    expect(specFromMermaid('flowchart LR\n a --> b').title).toBeUndefined();
  });

  it('name the line they cannot read', () => {
    expect(() => specFromMermaid('flowchart TD\n  A --> ')).toThrow(/A -->/);
    expect(() => specFromMermaid('pie\n "a": 1')).toThrow(/pie isn't drawn here/);
    expect(() => specFromMermaid('flow of work\n a then b')).toThrow(/Not a Mermaid flowchart/);
  });

  it('keep an edge from a node back to itself', () => {
    const spec = specFromMermaid('flowchart LR\n  t[Tests] -- flaky --> t');
    expect(spec.edges).toEqual([{ from: 't', to: 't', label: 'flaky' }]);
  });

  it('join an edge to a subgraph to its first node, and one from it to its last', () => {
    const spec = specFromMermaid(`flowchart LR
      a --> S1
      subgraph S1 [Nightly]
        f[Fuzz] --> g[Bench]
      end
      S1 --> z`);
    expect(spec.nodes.map((n) => (typeof n === 'string' ? n : n.id))).not.toContain('S1');
    expect(spec.edges).toContainEqual({ from: 'a', to: 'f' });
    expect(spec.edges).toContainEqual({ from: 'g', to: 'z' });
  });

  it('read a state diagram: [*] as start and end, a composite as a group, a choice as a decision', () => {
    const spec = specFromMermaid(`stateDiagram-v2
      [*] --> Idle
      Idle --> Check : go
      state Check <<choice>>
      Check --> Work : yes
      Check --> Idle : no
      state "Doing work" as Work {
        [*] --> A
        A --> B
        B --> [*]
      }
      Work --> [*]
      Idle : waiting
      note left of A : first step`);
    const byId = new Map(spec.nodes.map((n) => (typeof n === 'string' ? [n, { id: n }] : [n.id, n])));
    expect(spec.direction).toBe('down');
    expect(byId.get('Check')).toMatchObject({ shape: 'diamond', text: '' });
    expect(byId.get('Idle')).toMatchObject({ note: 'waiting' });
    expect(byId.get('A')).toMatchObject({ group: 'Work', note: 'first step' });
    expect(spec.groups).toEqual([{ id: 'Work', title: 'Doing work' }]);
    // (into the composite: on to the state its start leads to; out of it: from the one before its end)
    expect(spec.edges).toContainEqual({ from: 'Check', to: 'A', label: 'yes' });
    expect(spec.edges).toContainEqual({ from: 'B', to: '[*]end' });
    expect([...byId.keys()].filter((k) => k.startsWith('[*]'))).toEqual(['[*]start', '[*]end']);
  });

  it('fold a fork and a join, and enter a composite with regions at each one', () => {
    const spec = specFromMermaid(`stateDiagram-v2
      state split <<fork>>
      Got --> split
      split --> Charge
      split --> Reserve
      state merge <<join>>
      Charge --> merge
      Reserve --> merge
      merge --> Done
      Done --> Ship
      state Ship {
        Label --> Hand
        --
        Notify
      }
      Ship --> Closed`);
    const ids = spec.nodes.map((n) => (typeof n === 'string' ? n : n.id));
    expect(ids).not.toContain('split');
    expect(ids).not.toContain('merge');
    expect(spec.edges).toEqual(expect.arrayContaining([
      { from: 'Got', to: 'Charge' }, { from: 'Got', to: 'Reserve' },
      { from: 'Charge', to: 'Done' }, { from: 'Reserve', to: 'Done' },
      { from: 'Done', to: 'Label' }, { from: 'Done', to: 'Notify' },
      { from: 'Hand', to: 'Closed' }, { from: 'Notify', to: 'Closed' },
    ]));
  });

  it('read the newer A@{ shape } nodes, named edges and links that only place nodes', () => {
    const spec = specFromMermaid(`flowchart LR
      A@{ shape: stadium, label: "Start" } e1@--> B@{ shape: diam, label: "Valid, really?" }
      B --> C@{ shape: cyl }
      A ~~~ C`);
    expect(spec.nodes).toEqual([
      { id: 'A', text: 'Start', shape: 'pill' },
      { id: 'B', text: 'Valid, really?', shape: 'diamond' },
      { id: 'C', shape: 'cylinder' },
    ]);
    expect(spec.edges).toEqual([{ from: 'A', to: 'B' }, { from: 'B', to: 'C' }]);
  });

  it('send an edge to a subgraph to the node its flow starts at, not one pulled in from outside', () => {
    const spec = specFromMermaid(`flowchart LR
      fail[Notify]
      reg --> cd
      subgraph cd
        stg --> ok{Ok?}
        ok -->|no| fail
        ok -->|yes| prod
      end
      cd --> mon`);
    expect(spec.edges).toContainEqual({ from: 'reg', to: 'stg' });
    expect(spec.edges).toContainEqual({ from: 'prod', to: 'mon' });
  });

  it('read a class or a fill as a role, by its name or its colour', () => {
    const spec = specFromMermaid(`flowchart LR
      U[User]:::actor --> A[API] --> E[Reject]
      A --> D[(DB)] --> L[Old]
      classDef actor fill:#fff
      classDef bad fill:#ffcccc,stroke:#c00
      class E bad
      style D fill:#cfe8ff
      style L fill:#999`);
    const roles = Object.fromEntries(spec.nodes.map((n) => (typeof n === 'string' ? [n, undefined] : [n.id, n.role])));
    // (a class by its name, else its fill; a style by its fill; none for a plain one)
    expect(roles).toEqual({ U: 'external', A: undefined, E: 'danger', D: 'primary', L: 'muted' });
  });

  it('read words without markdown emphasis or icons', () => {
    const spec = specFromMermaid('flowchart LR\n  A["`**Bold** and _soft_ words`"] --> B["fa:fa-user Customer"]');
    expect(spec.nodes).toEqual([{ id: 'A', text: 'Bold and soft words' }, { id: 'B', text: 'Customer' }]);
  });

  it('read a state description given with the state keyword', () => {
    const spec = specFromMermaid('stateDiagram-v2\n  state A: waiting here\n  A --> B');
    expect(spec.nodes[0]).toEqual({ id: 'A', note: 'waiting here' });
  });
});

describe('Mermaid ER diagrams', () => {
  const src = `erDiagram
    CUSTOMER ||--o{ ORDER : places
    CUSTOMER }o..o{ COUPON : uses
    ORDER {
        int id PK
        int customer_id FK
        date placed_at
    }`;
  it('reads entities, their attributes and the relationships with how many on each end', () => {
    expect(isMermaid(src)).toBe(true);
    const spec = specFromMermaid(src);
    const nodes = spec.nodes.map((n) => (typeof n === 'string' ? { id: n, note: undefined } : n));
    expect(nodes.map((n) => n.id)).toEqual(['CUSTOMER', 'ORDER', 'COUPON']);
    expect(nodes.find((n) => n.id === 'ORDER')!.note).toBe('id (PK)\ncustomer_id (FK)\nplaced_at');
    expect(spec.edges![0]).toMatchObject({ from: 'CUSTOMER', to: 'ORDER', label: 'places (1 to 0..*)', arrow: 'none' });
    expect(spec.edges![1]).toMatchObject({ label: 'uses (0..* to 0..*)', style: 'dashed' });
    expect(() => buildDiagram(spec)).not.toThrow();
  });
});

describe('Mermaid class diagrams', () => {
  const src = `classDiagram
    class Shape {
        <<interface>>
        +area() float
    }
    Shape <|.. Circle
    Animal <|-- Duck
    Order "1" *-- "1..*" LineItem
    Order ..> Receipt
    Customer --> Order : places
    Circle : +float radius
    namespace Zoo {
        class Keeper
    }`;
  it('reads classes, members and what each relationship means', () => {
    expect(isMermaid(src)).toBe(true);
    const spec = specFromMermaid(src);
    const nodes = spec.nodes.map((n) => (typeof n === 'string' ? { id: n, note: undefined, group: undefined } : n));
    expect(nodes.find((n) => n.id === 'Shape')!.note).toBe('«interface»\n+area() float');
    expect(nodes.find((n) => n.id === 'Circle')!.note).toBe('+float radius');
    expect(nodes.find((n) => n.id === 'Keeper')!.group).toBe('Zoo');
    expect(spec.edges).toEqual([
      { from: 'Shape', to: 'Circle', arrow: 'start', head: 'hollow', label: 'implements', style: 'dashed' },
      { from: 'Animal', to: 'Duck', arrow: 'start', head: 'hollow', label: 'extends' },
      { from: 'Order', to: 'LineItem', label: 'has (1 to 1..*)' },
      { from: 'Order', to: 'Receipt', label: 'uses', style: 'dashed' },
      { from: 'Customer', to: 'Order', label: 'places' },
    ]);
    expect(() => buildDiagram(spec)).not.toThrow();
  });
});

describe('Mermaid mind maps', () => {
  const src = `mindmap
  root((Launch))
    Product
      Pricing
    Marketing
      Blog post
      Blog post`;
  it('reads each topic under the one it is indented under, joined by plain lines', () => {
    expect(isMermaid(src)).toBe(true);
    const spec = specFromMermaid(src);
    const nodes = spec.nodes.map((n) => (typeof n === 'string' ? { id: n, text: undefined, shape: undefined } : n));
    expect(nodes[0]).toMatchObject({ id: 'root', text: 'Launch', shape: 'ellipse' });
    // (the same words twice are two topics)
    expect(nodes.map((n) => n.id)).toEqual(['root', 'Product', 'Pricing', 'Marketing', 'Blog_post', 'topic_2']);
    expect(spec.edges).toEqual([
      { from: 'root', to: 'Product', arrow: 'none' },
      { from: 'Product', to: 'Pricing', arrow: 'none' },
      { from: 'root', to: 'Marketing', arrow: 'none' },
      { from: 'Marketing', to: 'Blog_post', arrow: 'none' },
      { from: 'Marketing', to: 'topic_2', arrow: 'none' },
    ]);
    const b = buildDiagram(spec);
    // (a tree, left to right: a layer for each depth)
    const xs = new Set([...b.ids.nodes.values()].map((id) => Math.round(b.doc.worldBounds(id).x)));
    expect(xs.size).toBe(3);
  });
});

describe('leaving a group where everything in it leads on', () => {
  it('leaves from where it is entered, in a state diagram and in a flowchart', () => {
    const state = specFromMermaid(`stateDiagram-v2
    state Call {
        [*] --> Talking
        Talking --> Muted
        Muted --> Talking
    }
    Call --> Idle : hang up`);
    expect(state.edges).toContainEqual({ from: 'Talking', to: 'Idle', label: 'hang up' });
    const flow = specFromMermaid(`flowchart TD
    subgraph Loop
        a --> b
        b --> a
    end
    Loop --> c`);
    expect(flow.edges).toContainEqual(expect.objectContaining({ from: 'a', to: 'c' }));
  });
});

describe('links marked at both ends', () => {
  it('reads o--o and x--x as arrowheads both ways', () => {
    const spec = specFromMermaid('flowchart LR\n  A o--o B\n  B x--x C\n  C o-- words --o D');
    expect(spec.edges).toEqual([
      { from: 'A', to: 'B', arrow: 'both' },
      { from: 'B', to: 'C', arrow: 'both' },
      { from: 'C', to: 'D', label: 'words', arrow: 'both' },
    ]);
  });
});

describe('more of what Mermaid writes', () => {
  it('reads ER relationships in words', () => {
    const spec = specFromMermaid('erDiagram\n  A only one to zero or more B : owns\n  B one or more optionally to zero or one C');
    expect(spec.edges).toEqual([
      { from: 'A', to: 'B', label: 'owns (1 to 0..*)', arrow: 'none' },
      { from: 'B', to: 'C', label: '1..* to 0..1', style: 'dashed', arrow: 'none' },
    ]);
  });
  it('reads a class with its body on one line, names in backticks, and generic members', () => {
    const spec = specFromMermaid('classDiagram\n  class Shape{ <<interface>> }\n  class Bag { +List~int~ ids; +add(x) }\n  Shape <|-- `Odd Name`');
    const nodes = spec.nodes.map((n) => (typeof n === 'string' ? { id: n, note: undefined } : n));
    expect(nodes.find((n) => n.id === 'Shape')!.note).toBe('«interface»');
    expect(nodes.find((n) => n.id === 'Bag')!.note).toBe('+List<int> ids\n+add(x)');
    expect(spec.edges).toEqual([{ from: 'Shape', to: 'Odd Name', arrow: 'start', head: 'hollow', label: 'extends' }]);
  });
});

describe('Mermaid charts of other kinds', () => {
  it('are recognised, and answered with what is drawn', () => {
    expect(isMermaid('gantt\n  title Plan')).toBe(true);
    expect(() => specFromMermaid('gantt\n  title Plan')).toThrow(/gantt isn't drawn here/);
  });
});

describe('Mermaid sequence diagrams', () => {
  it('read as a sequence: participants, messages, notes and blocks', () => {
    const spec = specFromMermaid(`sequenceDiagram
      autonumber
      actor U as Shopper
      participant DB@{ "type": "database" }
      U->>+W: Order<br/>now
      W-->>-U: Done
      W-)DB: Save
      W->>W: Check
      U<<->>W: Chat
      Note right of W: Busy
      Note over U,W: Both
      rect rgb(0, 0, 0)
      loop Every hour
        W--xDB: Retry
      else
      end
      end
      activate W`);
    expect(spec.kind).toBe('sequence');
    expect(spec.nodes).toEqual([{ id: 'U', text: 'Shopper', shape: 'pill' }, { id: 'DB', shape: 'cylinder' }, 'W']);
    expect(spec.edges).toEqual([
      { from: 'U', to: 'W', label: '1. Order now' },
      { activate: 'W' },
      { from: 'W', to: 'U', label: '2. Done', style: 'dashed' },
      { deactivate: 'W' },
      { from: 'W', to: 'DB', label: '3. Save' },
      { from: 'W', to: 'W', label: '4. Check' },
      { from: 'U', to: 'W', label: '5. Chat', arrow: 'both' },
      { note: 'Busy', over: 'W' },
      { note: 'Both', over: ['U', 'W'] },
      { block: 'loop', label: 'Every hour' },
      { from: 'W', to: 'DB', label: '6. Retry', style: 'dashed' },
      { block: 'else' },
      { block: 'end' },
      { activate: 'W' },
    ]);
  });

  it('name the line they cannot read', () => {
    expect(() => specFromMermaid('sequenceDiagram\n  A =>> B: hi')).toThrow(/A =>> B: hi/);
  });
});
