import { sub } from "./sub.ts";
import { other } from "@lib/other.ts";
import { join } from "std/path/mod.ts";
import { parse } from "jsr:@std/yaml@1.0.5";
import leftPad from "npm:left-pad@1.3.0";
import { basename } from "node:path";
import $ from "dax";

export async function greet(name: string): Promise<string> {
  const dir: string = await Deno.makeTempDir();
  await Deno.writeTextFile(join(dir, "n.txt"), name);
  const out = await $`echo ${basename(dir)}`.text();
  return leftPad(sub + other() + String(parse("a: 1")) + out, 1);
}
