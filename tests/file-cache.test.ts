import { mkdtemp, mkdir, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FileCache } from "../src/modules/file/file-cache.js";

describe("FileCache", () => {
  let directory: string;
  let cache: FileCache;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "mifun-file-cache-"));
    cache = new FileCache(directory, 60_000, 1024);
    await cache.initialize();
  });

  afterEach(async () => {
    cache.close();
    await rm(directory, { recursive: true, force: true });
  });

  it("清理其他缓存时保留仍在写入的暂存目录", async () => {
    const activeStream = new PassThrough();
    let resolveSourceStarted = () => {};
    const sourceStarted = new Promise<void>(resolve => {
      resolveSourceStarted = resolve;
    });
    const activeWrite = cache.getOriginalPath(
      "active",
      async () => {
        resolveSourceStarted();
        return activeStream;
      },
      1024,
    );
    await sourceStarted;
    await new Promise(resolve => setImmediate(resolve));

    await cache.getOriginalPath(
      "completed",
      async () => Readable.from([Buffer.from("completed")]),
      1024,
    );

    expect((await readdir(directory)).some(name => name.endsWith(".partial"))).toBe(true);
    activeStream.end(Buffer.from("active"));
    expect(await readFile(await activeWrite, "utf8")).toBe("active");
  });

  it("启动时清除进程遗留的暂存目录", async () => {
    const staleDirectory = join(directory, ".orphan.partial");
    await mkdir(staleDirectory);
    await writeFile(join(staleDirectory, "original.partial"), "stale");
    cache.close();

    const restartedCache = new FileCache(directory, 60_000, 1024);
    await restartedCache.initialize();

    expect(await readdir(directory)).toEqual([]);
    restartedCache.close();
  });

  it("TTL 为 0 时不按时间过期，但仍按容量淘汰最久未使用项", async () => {
    cache.close();
    cache = new FileCache(directory, 0, 5);
    await cache.initialize();
    let sourceCalls = 0;
    const oldPath = await cache.getOriginalPath(
      "old",
      async () => {
        sourceCalls++;
        return Readable.from([Buffer.from("old!")]);
      },
      1024,
    );
    await utimes(dirname(oldPath), new Date(0), new Date(0));

    const reusedPath = await cache.getOriginalPath(
      "old",
      async () => {
        sourceCalls++;
        return Readable.from([Buffer.from("miss")]);
      },
      1024,
    );

    expect(await readFile(reusedPath, "utf8")).toBe("old!");
    expect(sourceCalls).toBe(1);

    await utimes(dirname(oldPath), new Date(0), new Date(0));
    const recentPath = await cache.getOriginalPath(
      "recent",
      async () => Readable.from([Buffer.from("12345")]),
      1024,
    );

    await expect(readFile(oldPath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(recentPath, "utf8")).toBe("12345");
  });
});
