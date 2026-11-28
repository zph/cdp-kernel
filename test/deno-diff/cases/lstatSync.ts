// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt, decode, encode } from "../util.ts";

export default async ({ dir }) => {
  const f = (...a) => Deno.lstatSync(...a);
  
  await Deno.writeTextFile(`${dir}/f`, "hello");
  await Deno.mkdir(`${dir}/d`);
  await Deno.symlink(`${dir}/f`, `${dir}/ln`);
  const file = await f(`${dir}/f`);
  const dirInfo = await f(`${dir}/d`);
  const link = await f(`${dir}/ln`);
  const shape = (s) => ({
    keys: Object.keys(s),
    isFile: s.isFile, isDirectory: s.isDirectory, isSymlink: s.isSymlink,
    isBlockDevice: s.isBlockDevice, isCharDevice: s.isCharDevice, isFifo: s.isFifo, isSocket: s.isSocket,
    times: [s.mtime instanceof Date, s.atime instanceof Date, s.birthtime instanceof Date, s.ctime instanceof Date],
    types: [typeof s.size, typeof s.dev, typeof s.ino, typeof s.nlink, typeof s.rdev, typeof s.blksize, typeof s.blocks],
    uidgid: [s.uid === process.getuid?.() , s.gid === process.getgid?.() ],
  });
  return {
    file: { ...shape(file), size: file.size, mode: file.mode & 0o777777, nlink: file.nlink },
    dir: { ...shape(dirInfo), mode: dirInfo.mode & 0o170000 },
    link: shape(link),
    missing: await attempt(() => f(`${dir}/zz`)),
    url: (await f(new URL(`file://${dir}/f`))).size,
  };
};
