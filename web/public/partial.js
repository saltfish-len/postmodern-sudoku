// partial.js — read a JSON answer while it is still being written.
//
// parsePartial('{"result":{"puzzle":[[5,3,0],[6,') returns
// {result: {puzzle: [[5,3,0],[6]]}}: the prefix, closed off at the last point
// where it still makes sense. Only for showing work in progress; the finished
// answer is always parsed strictly.

function closers(text) {
  const stack = [];
  let inString = false;
  let escaped = false;
  for (const ch of text) {
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === "{") stack.push("}");
    else if (ch === "[") stack.push("]");
    else if (ch === "}" || ch === "]") stack.pop();
  }
  return { inString, escaped, tail: stack.reverse().join("") };
}

function close(text) {
  let t = text;
  let { inString, escaped } = closers(t);
  if (inString) {
    if (escaped) t = t.slice(0, -1); // a lone backslash
    t = t.replace(/\\u[0-9a-fA-F]{0,3}$/, ""); // half a \u escape
    t += '"';
  }
  return t + closers(t).tail;
}

// Ways to cut an unfinished tail back to something closable, mildest first.
const TRIMS = [
  (t) => t,
  (t) => t.replace(/[,:]\s*$/, ""),
  (t) => t.replace(/(true|false|null|-)$/, (m) => (m === "-" ? "" : m)).replace(/[a-z]+$/, ""),
  (t) => t.replace(/,?\s*"(?:[^"\\]|\\.)*"?\s*:?\s*$/, ""), // a half-written key
  (t) => t.replace(/,?\s*"(?:[^"\\]|\\.)*"\s*:\s*[^,{[\]}]*$/, ""), // a key with a half value
];

export function parsePartial(text) {
  if (typeof text !== "string" || !text.trim()) return undefined;
  for (const trim of TRIMS) {
    const candidate = trim(text.trimEnd());
    if (!candidate) continue;
    try {
      return JSON.parse(close(candidate));
    } catch {
      // try a harsher cut
    }
  }
  return undefined;
}
