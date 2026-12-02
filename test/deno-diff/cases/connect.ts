// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt, decode, encode } from "../util.ts";

export default async ({ dir }) => {
  
  const net = await import("node:net");
  const server = net.createServer((sock) => { sock.on("data", (d) => sock.end("echo:" + d)); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const conn = await Deno.connect({ hostname: "127.0.0.1", port });
  await conn.write(encode("ping"));
  const chunks = [];
  const buf = new Uint8Array(64);
  for (;;) {
    const n = await conn.read(buf);
    if (n === null) break;
    chunks.push(decode(buf.subarray(0, n)));
  }
  const result = {
    echoed: chunks.join(""),
    remote: { ...conn.remoteAddr, port: conn.remoteAddr.port === port },
    local: { transport: conn.localAddr.transport, hostname: conn.localAddr.hostname, portType: typeof conn.localAddr.port },
    methods: ["close", "read", "write", "setNoDelay", "setKeepAlive"].map((m) => typeof conn[m]),
    streams: [conn.readable instanceof ReadableStream, conn.writable instanceof WritableStream],
    noDelay: conn.setNoDelay(true),
    keepAlive: conn.setKeepAlive(true),
  };
  conn.close();
  server.close();
  result.refused = await attempt(() => Deno.connect({ hostname: "127.0.0.1", port: 1 }));
  return result;
};
