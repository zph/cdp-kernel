export function serve() {
  return Deno.serve(() => new Response("x"));
}
