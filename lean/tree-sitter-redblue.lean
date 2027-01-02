/-!
# Tree-sitter Redblue: syntax tree query model

This file formalises the core query fragment used by the Redblue Tree-sitter
binding.  A syntax tree is represented as a flat list of byte-ranged nodes, as
Tree-sitter exposes it through its cursor/query API.  A query pattern selects
nodes by kind, named/anonymous status, or Boolean combinations thereof.
-/

namespace TreeSitterRedblue

/-- Hard runtime bounds mirrored from modules/TreeSitterRedblue.rbl. -/
def maxByteOffset : Nat := 2147483647
def maxTreeNodes : Nat := 10000
def maxSourceBytes : Nat := 1048576
def maxPatternDepth : Nat := 128
def maxPatternNodes : Nat := 1024
def maxQueryWork : Nat := 12000

/-- A single Tree-sitter syntax node with a byte span and name status. -/
structure Node where
  id : Nat
  kind : String
  named : Bool
  startByte : Nat
  endByte : Nat
  deriving DecidableEq, Repr

/-- A node is valid when its kind is non-empty, its span is ordered, and its
span and id fit the documented numeric bounds.  Control-character/UTF-8
normalization checks are runtime refinements listed below. -/
def Node.valid (n : Node) : Prop :=
  n.startByte ≤ n.endByte ∧ n.endByte ≤ maxByteOffset ∧ n.kind ≠ ""

/-- Node ids are also capped to the same canonical non-negative integer range. -/
def Node.idValid (n : Node) : Prop := n.id ≤ maxByteOffset

/-- A syntax tree is the list of nodes produced by a Tree-sitter parse. -/
structure Tree where
  nodes : List Node
  deriving DecidableEq, Repr

/-- Every node in the tree has an ordered bounded byte span and non-empty kind. -/
def Tree.valid (t : Tree) : Prop := ∀ n, n ∈ t.nodes → n.valid

/-- Every node id fits the canonical integer range. -/
def Tree.idsBounded (t : Tree) : Prop := ∀ n, n ∈ t.nodes → n.idValid

/-- Node ids are unique, so captures identify exactly one source node. -/
def Tree.idsUnique (t : Tree) : Prop :=
  t.nodes.Pairwise (fun a b => a.id ≠ b.id)

/-- Nodes are listed in non-decreasing start-byte document order. -/
def Tree.documentOrdered (t : Tree) : Prop :=
  t.nodes.Pairwise (fun a b => a.startByte ≤ b.startByte)

/-- Every pair of spans is disjoint or properly nested (no partial crossings). -/
def Tree.spansDisjointOrNested (t : Tree) : Prop :=
  t.nodes.Pairwise (fun a b =>
    a.endByte ≤ b.startByte ∨ b.endByte ≤ a.startByte ∨
      (a.startByte ≤ b.startByte ∧ b.endByte ≤ a.endByte) ∨
      (b.startByte ≤ a.startByte ∧ a.endByte ≤ b.endByte))

/-- The abstract flat model records duplicate nonzero sibling spans as invalid.
Runtime validation refines this with ancestry/depth: a single equal-span nested
parent/child pair and repeated zero-width MISSING/ERROR recovery nodes are
accepted, while longer equal-span chains (including depth-less duplicates) and
same-depth duplicate siblings remain rejected. -/
def Tree.spansUnique (t : Tree) : Prop :=
  t.nodes.Pairwise (fun a b =>
    (a.startByte = b.startByte ∧ a.endByte = b.endByte) →
      a.startByte = a.endByte)

/-- The node-count budget enforced before validation/copying. -/
def Tree.nodeBudget (t : Tree) : Prop := t.nodes.length ≤ maxTreeNodes

/-- All spans stay within the byte length of the backing source document. -/
def Tree.boundedBy (t : Tree) (sourceLength : Nat) : Prop :=
  ∀ n, n ∈ t.nodes → n.endByte ≤ sourceLength

/-- The strengthened abstract tree invariant corresponding to the structural and
numeric checks in the hardened runtime validator. -/
def Tree.wellFormed (t : Tree) : Prop :=
  t.valid ∧ t.idsBounded ∧ t.idsUnique ∧ t.documentOrdered ∧
    t.spansDisjointOrNested ∧ t.spansUnique ∧ t.nodeBudget

/-- Source-aware tree invariant: the source length is capped and every span
fits inside it. -/
def Tree.wellFormedWithSource (t : Tree) (sourceLength : Nat) : Prop :=
  t.wellFormed ∧ sourceLength ≤ maxSourceBytes ∧ t.boundedBy sourceLength

-- Runtime refinements documented explicitly (not modeled by this abstract
-- Lean model, though enforced by modules/TreeSitterRedblue.rbl):
--   * UTF-8 scalar boundaries for byte-list/text sources (offsets may not
--     split multi-byte code points).
--   * Rejection of Unicode C0/C1/DEL control characters and Unicode format/
--     bidi controls in node/pattern kinds, with a bounded scalar-length cap;
--     caller supplies NFC normalization, matching is exact scalars.  Kind
--     decoding also enforces canonical UTF-8 (no overlong forms, surrogates
--     or values above U+10FFFF) and type-checks continuation positions.
--   * Tree-sitter recovery compatibility: a single equal-span nested
--     parent/child pair and repeated zero-width MISSING/ERROR nodes are
--     accepted; longer equal-span chains, separated duplicates and explicit
--     same-depth duplicate siblings are rejected.
--   * Source metadata alias consistency (source/source_bytes/source_text/
--     source_length must agree on length and bytes; unsupported ad-hoc
--     aliases such as document are rejected even when their value is omitted/
--     nothing).  Text source bytes are bounded in chunks before allocation.
--   * Canonical finite integer checks on runtime numbers (defensive guards
--     even though the core runtime refuses to construct NaN/Infinity) and
--     rejection of non-integral/fractional forms.  The current core runtime
--     canonicalizes integral float literals (`1.0`/`-0.0` collapse to `1`/`0`),
--     documented as a runtime limitation in the out-of-scope ledger.
--   * Cycle/self-reference snapshot behavior is deterministic because Redblue
--     assignment snapshots values; malformed snapshots and shared-record
--     pattern DAGs exceeding the expanded node budget are rejected.
--   * Trees without byte-bearing source metadata cap every span at
--     maxSourceBytes and report bounded=false/boundaries=false through
--     tree_valid_result; byte-bearing source-aware trees report bounded=true
--     and boundaries=true and validate UTF-8 boundaries.  Numeric
--     source/source_length metadata bounds length only and cannot claim
--     UTF-8 boundary proof: interior span endpoints are rejected, while only
--     the provable document endpoints 0 and source_length pass.
--   * Aggregate query work budget shared across all nodes of one query, so
--     pattern size times tree size cannot cause unbounded evaluation; the
--     per-node allowance is derived from the validated pattern node count
--     (capped) and worst-case work is prechecked, while budget exhaustion
--     rejects catchably (all_spans_valid fails closed to false).
--   * Text inputs (kinds and text sources) require an exact bytes.from_text /
--     bytes.text round-trip so host repair/drop of lone surrogates fails
--     closed instead of becoming valid U+FFFD bytes; kind validation probes
--     the canonical numeric-text policy once per kind and caches repeated
--     runs per tree.
--   * Parser integration is via flat node-record fixtures/adapters because
--     the core runtime does not yet expose a native Tree-sitter parser binding.

/-- Query patterns supported by the Redblue syntax-tree query binding. -/
inductive Pattern where
  | any
  | named (kind : String)
  | anonymous (kind : String)
  | both (left right : Pattern)
  | either (left right : Pattern)
  deriving DecidableEq, Repr

/-- Pattern depth and expanded node count mirror the runtime budget checks. -/
def Pattern.depth : Pattern → Nat
  | .any => 0
  | .named _ => 0
  | .anonymous _ => 0
  | .both l r => 1 + max l.depth r.depth
  | .either l r => 1 + max l.depth r.depth

def Pattern.size : Pattern → Nat
  | .any => 1
  | .named _ => 1
  | .anonymous _ => 1
  | .both l r => 1 + l.size + r.size
  | .either l r => 1 + l.size + r.size

def Pattern.bounded (p : Pattern) : Prop :=
  p.depth ≤ maxPatternDepth ∧ p.size ≤ maxPatternNodes

/-- Decide whether a node satisfies a query pattern. -/
def Pattern.matches : Pattern → Node → Bool
  | .any, _ => true
  | .named k, n => n.named && (n.kind == k)
  | .anonymous k, n => !n.named && (n.kind == k)
  | .both p q, n => p.matches n && q.matches n
  | .either p q, n => p.matches n || q.matches n

/-- Run a query over every node in document order. -/
def query (p : Pattern) (t : Tree) : List Node :=
  t.nodes.filter (fun n => p.matches n)

/-- Capture ids produced by a query in document order. -/
def captures (p : Pattern) (t : Tree) : List Nat :=
  (query p t).map Node.id

/-- Membership characterisation of a query result. -/
theorem mem_query_iff (p : Pattern) (t : Tree) (n : Node) :
    n ∈ query p t ↔ n ∈ t.nodes ∧ p.matches n = true := by
  simp [query, List.mem_filter]

/-- The wildcard query returns every syntax node unchanged. -/
theorem query_any (t : Tree) : query .any t = t.nodes := by
  simp [query, Pattern.matches]

/-- Conjunction queries distribute over sequential filtering. -/
theorem mem_query_both_iff (p q : Pattern) (t : Tree) (n : Node) :
    n ∈ query (.both p q) t ↔ n ∈ query p t ∧ q.matches n = true := by
  simp [query, List.mem_filter, Pattern.matches, Bool.and_eq_true, and_assoc]

/-- Disjunction queries accept nodes matched by either branch. -/
theorem mem_query_either_iff (p q : Pattern) (t : Tree) (n : Node) :
    n ∈ query (.either p q) t ↔
      n ∈ t.nodes ∧ (p.matches n = true ∨ q.matches n = true) := by
  simp [query, List.mem_filter, Pattern.matches, Bool.or_eq_true]

/-- A named-kind query only ever returns named nodes of that exact kind. -/
theorem query_named_sound {k : String} {t : Tree} {n : Node}
    (h : n ∈ query (.named k) t) :
    n.named = true ∧ n.kind = k := by
  have hm := ((mem_query_iff (.named k) t n).mp h).2
  have hb : n.named = true ∧ (n.kind == k) = true := by
    simpa [Pattern.matches, Bool.and_eq_true] using hm
  exact ⟨hb.1, by simpa using hb.2⟩

/-- An anonymous-kind query only ever returns anonymous nodes of that exact kind. -/
theorem query_anonymous_sound {k : String} {t : Tree} {n : Node}
    (h : n ∈ query (.anonymous k) t) :
    n.named = false ∧ n.kind = k := by
  have hm := ((mem_query_iff (.anonymous k) t n).mp h).2
  have hb : (!n.named) = true ∧ (n.kind == k) = true := by
    simpa [Pattern.matches, Bool.and_eq_true] using hm
  exact ⟨by simpa using hb.1, by simpa using hb.2⟩

/-- Query results are always a sub-list (by membership) of the syntax tree. -/
theorem query_nodes_subset (p : Pattern) (t : Tree) (n : Node)
    (h : n ∈ query p t) : n ∈ t.nodes :=
  ((mem_query_iff p t n).mp h).1

/-- Every node returned by a query over a valid tree has an ordered byte span. -/
theorem query_preserves_span_validity (p : Pattern) (t : Tree)
    (ht : t.valid) (n : Node) (hn : n ∈ query p t) : n.valid :=
  ht n (query_nodes_subset p t n hn)

/-- Capture ids are exactly the ids of the matched nodes. -/
theorem mem_captures_iff (p : Pattern) (t : Tree) (i : Nat) :
    i ∈ captures p t ↔ ∃ n, n ∈ query p t ∧ n.id = i := by
  simp [captures, List.mem_map]

/-- The number of captures equals the number of matched nodes. -/
theorem captures_length (p : Pattern) (t : Tree) :
    (captures p t).length = (query p t).length := by
  simp [captures]

/-- Captures cannot invent node ids outside the source tree. -/
theorem captures_are_tree_nodes (p : Pattern) (t : Tree) (i : Nat)
    (h : i ∈ captures p t) : ∃ n, n ∈ t.nodes ∧ n.id = i := by
  rcases (mem_captures_iff p t i).mp h with ⟨n, hn, rfl⟩
  exact ⟨n, query_nodes_subset p t n hn, rfl⟩

/-- Querying a valid tree with a conjunction preserves validity. -/
theorem query_both_valid (p q : Pattern) (t : Tree)
    (ht : t.valid) (n : Node) (hn : n ∈ query (.both p q) t) : n.valid :=
  query_preserves_span_validity (.both p q) t ht n hn

/-- A well-formed tree satisfies every strengthened structural component. -/
theorem wellFormed_components (t : Tree) (h : t.wellFormed) :
    t.valid ∧ t.idsBounded ∧ t.idsUnique ∧ t.documentOrdered ∧
      t.spansDisjointOrNested ∧ t.spansUnique ∧ t.nodeBudget := h

/-- A source-aware well-formed tree is bounded by its capped source length. -/
theorem wellFormedWithSource_bounded (t : Tree) (sourceLength : Nat)
    (h : t.wellFormedWithSource sourceLength) :
    t.boundedBy sourceLength ∧ sourceLength ≤ maxSourceBytes :=
  ⟨h.2.2, h.2.1⟩

end TreeSitterRedblue
