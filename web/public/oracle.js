// oracle.js — every function call becomes a question.
//
// makeCore(config) returns an object with exactly the kernel's function names,
// but each one is `request(name, inputs)`: the arguments are sent to an
// oracle, and the oracle's answer, whatever it is, comes back as the result.
// Only the answer's *shape* is checked; its truth never is.

import { FUNCTIONS, RECYCLED, SHAPES, fits } from "./spec.js";
import * as kernel from "./kernel.js";
import { JUDGES, judge } from "./judge.js";

export class OracleError extends Error {}

// ---- oracles: (name, inputs) -> Promise<wire value> ------------------------

// Claude, via the site's own /api/fn/<name> endpoint (the key lives on the server).
// The answer streams back as Server-Sent Events; `onEvent({type, data})` hears the
// performance while it happens (thinking, text, fallback). A remembered answer
// or a refusal comes back as plain JSON instead.
export const claudeOracle = (base = "/api/fn/") => async (name, inputs, { onEvent } = {}) => {
  let res;
  try {
    res = await fetch(base + encodeURIComponent(name), {
      method: "POST",
      headers: { "content-type": "application/json", accept: "text/event-stream" },
      body: JSON.stringify(inputs),
    });
  } catch (e) {
    throw new OracleError(`could not reach the oracle: ${e.message}`);
  }
  if (res.ok && (res.headers.get("content-type") ?? "").startsWith("text/event-stream") && res.body) {
    return readPerformance(res.body, onEvent);
  }
  const body = await res.json().catch(() => null);
  if (!res.ok || body === null || !("result" in body)) {
    throw new OracleError(body?.error ?? `the oracle answered HTTP ${res.status}`);
  }
  return { wire: body.result, cachedBy: body.cached ? "the gallery" : null };
};

async function readPerformance(stream, onEvent) {
  const reader = stream.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      let cut;
      while ((cut = buffer.indexOf("\n\n")) !== -1) {
        const frame = buffer.slice(0, cut);
        buffer = buffer.slice(cut + 2);
        const type = frame.match(/^event: (.*)$/m)?.[1];
        const raw = frame.match(/^data: (.*)$/m)?.[1];
        if (!type || raw === undefined) continue;
        const data = JSON.parse(raw);
        if (type === "done") return { wire: data.result, cachedBy: data.cached ? "the gallery" : null };
        if (type === "error") throw new OracleError(data.error ?? "the oracle failed");
        onEvent?.({ type, data });
      }
    }
  } catch (e) {
    throw e instanceof OracleError ? e : new OracleError(`the performance was interrupted: ${e.message}`);
  } finally {
    reader.releaseLock?.();
  }
  throw new OracleError("the performance ended without an answer");
}

const asArgs = (name, inputs) => FUNCTIONS[name].params.map(([p]) => inputs[p]);
const referenceWire = (name, inputs) =>
  SHAPES[FUNCTIONS[name].returns].encode(kernel[name](...asArgs(name, inputs)));

// Arithmetic itself, wearing the costume. For checking the plumbing.
export const referenceOracle = () => async (name, inputs) => ({ wire: referenceWire(name, inputs) });

// Arithmetic with a few seeded mistakes: an offline preview of the aesthetic.
export const drunkOracle = (errorRate = 0.15, seed = 1) => async (name, inputs) => {
  const wire = referenceWire(name, inputs);
  const rand = hashRand(`${seed}:${name}:${JSON.stringify(inputs)}`);
  await new Promise((r) => setTimeout(r, 120 + rand() * 300)); // a moment of deliberation
  return { wire: rand() < errorRate ? blur(wire, rand) : wire };
};

function hashRand(text) {
  let h = 2166136261;
  for (const ch of text) h = Math.imul(h ^ ch.codePointAt(0), 16777619);
  return () => {
    h = Math.imul(h ^ (h >>> 15), 2246822507) ^ Math.imul(h ^ (h >>> 13), 3266489909);
    return ((h ^= h >>> 16) >>> 0) / 4294967296;
  };
}

function blur(value, rand) {
  if (typeof value === "boolean") return !value;
  if (typeof value === "number") return value > 0 && value < 9 ? value + (rand() < 0.5 ? -1 : 1) : value >= 9 ? 8 : 1;
  if (typeof value === "string") {
    const words = value.split(" ");
    return words.slice(0, -1).concat(["…probably."]).join(" ");
  }
  if (Array.isArray(value) && value.length) {
    const i = Math.floor(rand() * value.length);
    return value.map((v, j) => (j === i ? blur(v, rand) : v));
  }
  if (value && typeof value === "object") {
    const keys = Object.keys(value).filter((k) => !["status", "kind", "found", "solvable"].includes(k));
    const k = keys[Math.floor(rand() * keys.length)];
    return k === undefined ? value : { ...value, [k]: blur(value[k], rand) };
  }
  return value;
}

// ---- the performed core ------------------------------------------------------

const canonical = (v) => JSON.stringify(v);

// Structural check that a wire value fits a JSON schema (the server's structured
// outputs already guarantee this for Claude; offline oracles and a misbehaving
// network do not).
export function conforms(value, schema) {
  if (schema.enum && !schema.enum.includes(value)) return false;
  switch (schema.type) {
    case "integer": return Number.isInteger(value);
    case "boolean": return typeof value === "boolean";
    case "string": return typeof value === "string";
    case "array": return Array.isArray(value) && value.every((v) => conforms(v, schema.items));
    case "object":
      return value !== null && typeof value === "object" && !Array.isArray(value) &&
        schema.required.every((k) => k in value) &&
        Object.entries(schema.properties).every(([k, s]) => conforms(value[k], s));
    default: return false;
  }
}

/**
 * config: { oracle, audit: boolean, memoize: boolean | (name) => boolean,
 *          onStart(pending), onProgress(pending, {type, data}), onCall(record) }
 * Returns { core, transcript } where core has every kernel function name.
 */
export function makeCore(config) {
  const memo = new Map();
  const transcript = [];

  async function request(name, inputs) {
    const shape = SHAPES[FUNCTIONS[name].returns];
    const key = name + canonical(inputs);
    const started = performance.now();
    const remembers = typeof config.memoize === "function" ? config.memoize(name) : config.memoize !== false;
    const cached = remembers && memo.has(key);
    const pending = { name, inputs };
    if (!cached) config.onStart?.(pending);

    let wire, cachedBy = null;
    try {
      if (cached) {
        wire = memo.get(key);
      } else {
        ({ wire, cachedBy = null } = await config.oracle(name, inputs, {
          onEvent: (event) => config.onProgress?.(pending, event),
        }));
        if (!conforms(wire, shape.schema)) throw new OracleError(`${name}: answer does not fit its type`);
        const recycled = RECYCLED[FUNCTIONS[name].returns];
        if (recycled && !fits(...recycled(wire))) throw new OracleError(`${name}: answer is too large to play on with`);
        if (remembers) memo.set(key, wire);
      }
    } catch (e) {
      const record = { name, inputs, error: e.message, seconds: (performance.now() - started) / 1000, pending };
      transcript.push(record);
      config.onCall?.(record);
      throw e instanceof OracleError ? e : new OracleError(e.message);
    }

    const result = shape.decode(wire);
    const record = {
      name, inputs, result, wire, pending,
      seconds: (performance.now() - started) / 1000,
      cached: cached ? "memo" : cachedBy,
      agrees: null, reference: undefined,
    };
    if (config.audit && JUDGES[name]) {
      // A function told to roll its own dice is graded by its rules, not against
      // arithmetic's dice (see judge.js).
      record.faults = judge(name, inputs, wire);
      record.agrees = record.faults.length === 0;
    } else if (config.audit) {
      try {
        record.reference = kernel[name](...asArgs(name, inputs));
        record.agrees = canonical(shape.encode(record.reference)) === canonical(wire);
      } catch (e) {
        // earlier hallucinations can hand arithmetic inputs it cannot digest
        record.reference = `‹arithmetic cannot evaluate this: ${e.message}›`;
      }
    }
    transcript.push(record);
    config.onCall?.(record);
    return result;
  }

  const core = Object.fromEntries(
    Object.entries(FUNCTIONS).map(([name, f]) => [
      name,
      (...args) => request(name, Object.fromEntries(f.params.map(([p], i) => [p, args[i] ?? f.defaults?.[p]]))),
    ]),
  );
  return { core, transcript };
}
