// Boolean title search: parses queries like  (GIS OR geospatial) AND analyst NOT senior
// Rules: AND / OR / NOT must be UPPERCASE; words next to each other are treated as AND;
// "quoted phrases" match exactly; commas mean OR; parentheses group. Matching is case-insensitive.

// --- Split the query into words, phrases, parentheses and operators ---
function tokenize(query) {
  const raw = query.replace(/,/g, " OR ").match(/"[^"]*"|\(|\)|[^\s()]+/g) || [];
  return raw.map((t) => {
    if (t === "(" || t === ")") return { type: t };
    if (t === "AND" || t === "OR" || t === "NOT") return { type: t };
    if (t.startsWith("-") && t.length > 1) return { type: "NEGTERM", value: t.slice(1).replace(/"/g, "").toLowerCase() };
    return { type: "TERM", value: t.replace(/"/g, "").toLowerCase() };
  }).filter((t) => t.type !== "TERM" || t.value);
}

// --- Recursive-descent parser: OR binds loosest, then AND, then NOT ---
function parseBoolean(query) {
  const tokens = tokenize(query);
  let i = 0;
  const peek = () => tokens[i];

  function parseOr() {
    let node = parseAnd();
    while (peek() && peek().type === "OR") { i++; node = { op: "or", a: node, b: parseAnd() }; }
    return node;
  }
  function parseAnd() {
    let node = parseNot();
    // Explicit AND, or two terms side by side (implicit AND)
    while (peek() && (peek().type === "AND" || ["TERM", "NEGTERM", "NOT", "("].includes(peek().type))) {
      if (peek().type === "AND") i++;
      node = { op: "and", a: node, b: parseNot() };
    }
    return node;
  }
  function parseNot() {
    const t = peek();
    if (!t) throw new Error("Query ends too early");
    if (t.type === "NOT") { i++; return { op: "not", a: parseNot() }; }
    if (t.type === "NEGTERM") { i++; return { op: "not", a: { op: "term", value: t.value } }; }
    if (t.type === "(") {
      i++;
      const inner = parseOr();
      if (!peek() || peek().type !== ")") throw new Error("Missing closing parenthesis");
      i++;
      return inner;
    }
    if (t.type === "TERM") { i++; return { op: "term", value: t.value }; }
    throw new Error(`Unexpected "${t.type}"`);
  }

  if (!tokens.length) return null;            // empty query matches everything
  const tree = parseOr();
  if (i < tokens.length) throw new Error(`Unexpected "${tokens[i].type === "TERM" ? tokens[i].value : tokens[i].type}"`);
  return tree;
}

// --- Evaluate a parsed query against one title ---
function matchBoolean(tree, text) {
  if (!tree) return true;
  const t = text.toLowerCase();
  switch (tree.op) {
    case "term": return t.includes(tree.value);
    case "not": return !matchBoolean(tree.a, t);
    case "and": return matchBoolean(tree.a, t) && matchBoolean(tree.b, t);
    case "or": return matchBoolean(tree.a, t) || matchBoolean(tree.b, t);
  }
  return true;
}

if (typeof module !== "undefined") module.exports = { parseBoolean, matchBoolean };
