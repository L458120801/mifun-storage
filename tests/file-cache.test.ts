import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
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

  it("永久缩略图不迁移旧缓存，并发生成后忽略 TTL 且命中不更新时间", async () => {
    const key = "telegram-thumbnail:legacy";
    const cacheKey = createHash("sha256").update(key).digest("hex");
    const legacyDirectory = join(directory, cacheKey);
    await mkdir(legacyDirectory);
    await writeFile(join(legacyDirectory, "thumbnail-v1.jpg"), "cached-thumbnail");
    const legacyTime = new Date(Date.now() - 30_000);
    await utimes(legacyDirectory, legacyTime, legacyTime);
    let generations = 0;
    const generate = async (destination: string) => {
      generations++;
      await writeFile(destination, "downloaded-thumbnail");
    };
    const [thumbnailPath, concurrentPath] = await Promise.all([
      cache.getDerivedPath(key, "thumbnail-v1.jpg", generate, { permanent: true }),
      cache.getDerivedPath(key, "thumbnail-v1.jpg", generate, { permanent: true }),
    ]);
    const thumbnailDirectory = dirname(thumbnailPath);
    expect(concurrentPath).toBe(thumbnailPath);
    expect(thumbnailPath).toBe(join(directory, "thumbnails", cacheKey, "thumbnail-v1.jpg"));
    expect(await readFile(thumbnailPath, "utf8")).toBe("downloaded-thumbnail");
    expect(await readFile(join(legacyDirectory, "thumbnail-v1.jpg"), "utf8"))
      .toBe("cached-thumbnail");
    expect(generations).toBe(1);
    await utimes(thumbnailDirectory, new Date(0), new Date(0));
    const beforeHit = await stat(thumbnailDirectory);

    cache.close();
    cache = new FileCache(directory, 60_000, 1024);
    await cache.initialize();

    const reusedPath = await cache.getDerivedPath(key, "thumbnail-v1.jpg", generate, {
      permanent: true,
    });

    expect(reusedPath).toBe(thumbnailPath);
    expect(await readFile(reusedPath, "utf8")).toBe("downloaded-thumbnail");
    expect(generations).toBe(1);
    expect((await stat(thumbnailDirectory)).mtimeMs).toBe(beforeHit.mtimeMs);
  });

  it("永久缩略图命中不更新容量淘汰时间，仍计入共享上限", async () => {
    cache.close();
    cache = new FileCache(directory, 0, 5);
    await cache.initialize();
    let thumbnailGenerations = 0;
    const key = "telegram-thumbnail:old";
    const thumbnailPath = await cache.getDerivedPath(
      key,
      "thumbnail-v1.jpg",
      async destination => {
        thumbnailGenerations++;
        await writeFile(destination, "old!");
      },
      { permanent: true },
    );
    await utimes(dirname(thumbnailPath), new Date(0), new Date(0));

    await cache.getDerivedPath(
      key,
      "thumbnail-v1.jpg",
      async destination => {
        thumbnailGenerations++;
        await writeFile(destination, "miss");
      },
      { permanent: true },
    );

    const recentPath = await cache.getOriginalPath(
      "recent",
      async () => Readable.from([Buffer.from("12345")]),
      1024,
    );

    expect(thumbnailGenerations).toBe(1);
    await expect(readFile(thumbnailPath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(recentPath, "utf8")).toBe("12345");
  });

  it("普通派生缓存命中仍更新时间", async () => {
    const previewPath = await cache.getDerivedPath(
      "screen-preview",
      "screen-preview-v1.webp",
      async destination => writeFile(destination, "preview"),
    );
    const oldTime = new Date(Date.now() - 30_000);
    await utimes(dirname(previewPath), oldTime, oldTime);
    const beforeHit = await stat(dirname(previewPath));

    await cache.getDerivedPath(
      "screen-preview",
      "screen-preview-v1.webp",
      async destination => writeFile(destination, "unexpected"),
    );

    expect((await stat(dirname(previewPath))).mtimeMs).toBeGreaterThan(beforeHit.mtimeMs);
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
