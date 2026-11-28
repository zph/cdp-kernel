// A local HTTP registry for the Deno-compat tests (design 9.2): remote modules, redirects, a jsr-shaped
// registry, and a switch that makes every request fail (DENOC-002, DENOC-004, DENOC-006).
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export interface FixtureFile {
  body: string | Uint8Array;
  contentType?: string;
  status?: number;
  location?: string;
  /** Accept the request and never answer it (until the server closes). */
  hang?: boolean;
}

export interface FixtureServer {
  origin: string;
  /** Requests received per URL path, failed ones included. */
  requests: Map<string, number>;
  failAll(on: boolean): void;
  set(path: string, file: FixtureFile): void;
  close(): Promise<void>;
}

const LOOPBACK = "127.0.0.1";
const STATUS_OK = 200;
const STATUS_NOT_FOUND = 404;
const STATUS_UNAVAILABLE = 503;
const DEFAULT_CONTENT_TYPE = "text/plain; charset=utf-8";
const JSON_CONTENT_TYPE = "application/json";

export async function startFixtureServer(initial: Record<string, FixtureFile>): Promise<FixtureServer> {
  const files = new Map(Object.entries(initial));
  const requests = new Map<string, number>();
  let failing = false;
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://fixture.invalid").pathname;
    requests.set(path, (requests.get(path) ?? 0) + 1);
    if (failing) {
      res.writeHead(STATUS_UNAVAILABLE).end("fixture server is failing every request");
      return;
    }
    const file = files.get(path);
    if (!file) {
      res.writeHead(STATUS_NOT_FOUND).end(`no fixture for ${path}`);
      return;
    }
    if (file.hang) return;
    const headers: Record<string, string> = { "content-type": file.contentType ?? DEFAULT_CONTENT_TYPE };
    if (file.location !== undefined) headers.location = file.location;
    res.writeHead(file.status ?? STATUS_OK, headers).end(file.body);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, LOOPBACK, resolve);
  });
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://${LOOPBACK}:${port}`,
    requests,
    failAll: (on) => {
      failing = on;
    },
    set: (path, file) => {
      files.set(path, file);
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeAllConnections();
      }),
  };
}

export interface JsrVersion {
  /** Module sources by path, each starting with "/". */
  files: Record<string, string>;
  exports: Record<string, string>;
  yanked?: boolean;
}

export interface JsrFixtureOptions {
  scope: string;
  name: string;
  versions: Record<string, JsrVersion>;
}

export interface JsrFixture {
  files: Record<string, FixtureFile>;
  /** sha256 hex of each `<version>_meta.json` body: what a deno.lock `jsr[pkg@version].integrity` holds. */
  integrity: Record<string, string>;
}

const sha256Hex = (data: string): string => createHash("sha256").update(data).digest("hex");

/** Files for a jsr-shaped registry: `/@scope/name/meta.json`, `/@scope/name/<v>_meta.json` and the modules. */
export function jsrFixture({ scope, name, versions }: JsrFixtureOptions): JsrFixture {
  const base = `/@${scope}/${name}`;
  const files: Record<string, FixtureFile> = {};
  const integrity: Record<string, string> = {};
  const listing: Record<string, { yanked?: boolean }> = {};
  for (const [version, { files: sources, exports, yanked }] of Object.entries(versions)) {
    listing[version] = yanked ? { yanked: true } : {};
    const manifest: Record<string, { size: number; checksum: string }> = {};
    for (const [path, source] of Object.entries(sources)) {
      manifest[path] = { size: Buffer.byteLength(source), checksum: `sha256-${sha256Hex(source)}` };
      files[`${base}/${version}${path}`] = { body: source };
    }
    const metaBody = JSON.stringify({ manifest, moduleGraph1: {}, exports });
    files[`${base}/${version}_meta.json`] = { body: metaBody, contentType: JSON_CONTENT_TYPE };
    integrity[version] = sha256Hex(metaBody);
  }
  const latest = Object.keys(versions).filter((v) => !versions[v].yanked).at(-1);
  files[`${base}/meta.json`] = { body: JSON.stringify({ scope, name, latest, versions: listing }), contentType: JSON_CONTENT_TYPE };
  return { files, integrity };
}
