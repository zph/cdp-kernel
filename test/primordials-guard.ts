// The BUNK-035 guard used by test/primordials.test.ts: finds references, inside
// functions, to globals a cell can overwrite. A name counts as resolved only
// when a scope enclosing the reference declares it (imports, var/let/const,
// functions, classes, parameters, catch parameters). `globalThis.X` inside a
// function counts as a bare use of X. Code at a module's top level runs once
// at load, before any cell, so it may use globals; so may a line marked
// LOAD_TIME_MARK.
import { readFileSync } from "node:fs";
import { parse } from "acorn";
import { fullAncestor } from "acorn-walk";

/** The globals runtime/primordials.mjs captures (design 4.4, P1a review M2). */
export const CAPTURED = new Set([
  "Object", "Reflect", "Map", "Set", "WeakMap", "Array", "String", "Number", "Error", "SyntaxError", "Symbol",
  "JSON", "Promise", "TextDecoder", "TextEncoder", "Uint8Array", "Int32Array", "SharedArrayBuffer", "Atomics",
  "Buffer", "process", "eval", "Math", "Date", "Function", "RegExp",
  "URL", "btoa", "atob", "setImmediate", "setTimeout", "clearTimeout", "setInterval", "clearInterval", "crypto",
  "AbortController", "queueMicrotask", "structuredClone", "performance",
]);

export const LOAD_TIME_MARK = "primordials: load-time";

type AnyNode = {
  type: string;
  start: number;
  name?: string;
  id?: AnyNode | null;
  kind?: string;
  computed?: boolean;
  object?: AnyNode;
  property?: AnyNode;
  param?: AnyNode | null;
  local?: { name: string };
  specifiers?: AnyNode[];
};

const FUNCTIONS = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);
const BLOCKS = new Set(["BlockStatement", "ForStatement", "ForInStatement", "ForOfStatement", "SwitchStatement", "StaticBlock"]);
const CLASSES = new Set(["ClassDeclaration", "ClassExpression"]);

/** The scope node a declaration belongs to, given the declared identifier's ancestors (innermost last). */
function owner(ancestors: AnyNode[]): AnyNode {
  const self = ancestors[ancestors.length - 1];
  for (let i = ancestors.length - 2; i >= 0; i--) {
    const node = ancestors[i];
    if (FUNCTIONS.has(node.type) || CLASSES.has(node.type)) {
      // A declaration's own name belongs to the enclosing scope; an expression's to itself.
      if (node.id === self && (node.type === "FunctionDeclaration" || node.type === "ClassDeclaration")) continue;
      return node;
    }
    if (node.type === "CatchClause") return node;
    if (node.type === "VariableDeclaration") {
      if (node.kind === "var") {
        for (let j = i - 1; j >= 0; j--) if (FUNCTIONS.has(ancestors[j].type)) return ancestors[j];
        return ancestors[0];
      }
      for (let j = i - 1; j >= 0; j--) if (BLOCKS.has(ancestors[j].type) || FUNCTIONS.has(ancestors[j].type)) return ancestors[j];
      return ancestors[0];
    }
    if (BLOCKS.has(node.type) && i < ancestors.length - 2) return node; // a function declaration's name in a block
  }
  return ancestors[0];
}

/** `file:line Name` for each unguarded use in `source`. */
export function bareGlobals(source: string, label: string): string[] {
  const lines = source.split("\n");
  const lineOf = (offset: number) => source.slice(0, offset).split("\n").length;
  const ast = parse(source, { ecmaVersion: "latest", sourceType: "module" }) as unknown as AnyNode;
  const declared = new Map<AnyNode, Set<string>>();
  const declare = (scope: AnyNode, name: string) => {
    let names = declared.get(scope);
    if (!names) declared.set(scope, (names = new Set()));
    names.add(name);
  };
  const uses: { name: string; start: number; ancestors: AnyNode[]; qualified: boolean }[] = [];
  const visit = (node: AnyNode, _state: unknown, ancestors: AnyNode[], type: string) => {
    if (node.type === "ImportDeclaration") for (const s of node.specifiers ?? []) declare(ast, s.local!.name);
    if (node.type === "MemberExpression" && !node.computed && node.object?.type === "Identifier" &&
      node.object.name === "globalThis" && CAPTURED.has(node.property!.name!)) {
      uses.push({ name: node.property!.name!, start: node.start, ancestors: [...ancestors], qualified: true });
    }
    if (node.type !== "Identifier") return;
    if (type === "VariablePattern") declare(owner(ancestors), node.name!);
    else if (type === "Identifier" && CAPTURED.has(node.name!)) uses.push({ name: node.name!, start: node.start, ancestors: [...ancestors], qualified: false });
  };
  fullAncestor(ast as never, visit as never);
  return uses
    .filter((u) => u.ancestors.some((a) => FUNCTIONS.has(a.type)))
    .filter((u) => u.qualified || !u.ancestors.some((a) => declared.get(a)?.has(u.name)))
    .filter((u) => !lines[lineOf(u.start) - 1].includes(LOAD_TIME_MARK))
    .map((u) => `${label}:${lineOf(u.start)} ${u.name}`);
}

export function bareGlobalsInFile(url: URL, label: string): string[] {
  return bareGlobals(readFileSync(url, "utf8"), label);
}
