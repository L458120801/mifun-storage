import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PrismaClient as SqlitePrismaClient } from "../generated/sqlite/index.js";
import { FileCache } from "../src/modules/file/file-cache.js";

function cacheLocation(directory: string, key: string, permanent = false) {
  const hash = createHash("sha256").update(key).digest("hex");
  const bucket = permanent ? "thumbnails" : "objects";
  const relativePath = join(bucket, hash.slice(0, 2), hash);
  return {
    hash,
    key: `${bucket}:${hash}`,
    relativePath,
    directory: join(directory, relativePath),
  };
}

async function openIndex(directory: string) {
  const index = new SqlitePrismaClient({
    datasources: { db: { url: `file:${join(directory, "index.sqlite")}` } },
  });
  await index.$connect();
  return index;
}

function runCleanup(cache: FileCache): Promise<void> {
  return (cache as unknown as { cleanup(): Promise<void> }).cleanup();
}

describe("FileCache", () => {
  let directory: string;
  let cache: FileCache;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "mifun-file-cache-"));
    cache = new FileCache(directory, 60_000, 1024);
    await cache.initialize();
  });

  afterEach(async () => {
    await cache.close();
    await rm(directory, { recursive: true, force: true });
  });

  it("同一缓存键的并发读取只生成一次，并按哈希前缀分桶", async () => {
    const key = "telegram-file:shared";
    const location = cacheLocation(directory, key);
    const stream = new PassThrough();
    let sourceCalls = 0;
    let markSourceStarted = () => {};
    const sourceStarted = new Promise<void>(resolve => {
      markSourceStarted = resolve;
    });
    const first = cache.getOriginalPath(
      key,
      async () => {
        sourceCalls++;
        markSourceStarted();
        return stream;
      },
      1024,
    );
    await sourceStarted;
    const second = cache.getOriginalPath(
      key,
      async () => {
        sourceCalls++;
        return Readable.from([Buffer.from("duplicate")]);
      },
      1024,
    );

    stream.end(Buffer.from("shared"));
    const [firstPath, secondPath] = await Promise.all([first, second]);

    expect(firstPath.path).toBe(join(location.directory, "original"));
    expect(secondPath.path).toBe(firstPath.path);
    expect(sourceCalls).toBe(1);
    expect(await readFile(firstPath.path, "utf8")).toBe("shared");
    firstPath.release();
    secondPath.release();
  });

  it("清理等待同键写入完成，不删除正在生成的缓存文件", async () => {
    const key = "telegram-file:active-write";
    const location = cacheLocation(directory, key);
    let resolveGeneration = () => {};
    let markGenerationStarted = () => {};
    const generationGate = new Promise<void>(resolve => {
      resolveGeneration = resolve;
    });
    const generationStarted = new Promise<void>(resolve => {
      markGenerationStarted = resolve;
    });
    const write = cache.getOriginalPath(
      key,
      async () => {
        markGenerationStarted();
        await generationGate;
        return Readable.from([Buffer.from("active")]);
      },
      1024,
    );
    await generationStarted;

    const cleanup = runCleanup(cache);
    await new Promise(resolve => setImmediate(resolve));
    resolveGeneration();
    const path = await write;
    await cleanup;

    expect(path.path).toBe(join(location.directory, "original"));
    expect(await readFile(path.path, "utf8")).toBe("active");
    path.release();
  });

  it("清理跳过仍被读取的缓存项", async () => {
    await cache.close();
    cache = new FileCache(directory, 0, 5);
    await cache.initialize();
    const pinned = await cache.getOriginalPath(
      "telegram-file:pinned",
      async () => Readable.from([Buffer.from("1234")]),
      1024,
    );
    const activeRead = await cache.getOriginalPath(
      "telegram-file:active-read",
      async () => Readable.from([Buffer.from("56789")]),
      1024,
    );
    await runCleanup(cache);

    expect(await readFile(pinned.path, "utf8")).toBe("1234");
    expect(await readFile(activeRead.path, "utf8")).toBe("56789");
    pinned.release();
    activeRead.release();
  });

  it("启动时删除索引登记的未完成写入", async () => {
    await cache.close();
    const key = "telegram-file:interrupted";
    const location = cacheLocation(directory, key);
    const temporaryPath = join(location.relativePath, ".screen-preview.partial");
    const destinationPath = join(location.relativePath, "screen-preview-v1.webp");
    await mkdir(location.directory, { recursive: true });
    await writeFile(join(location.directory, "original"), "old-original");
    await writeFile(join(directory, temporaryPath), "partial-preview");
    const index = await openIndex(directory);
    await index.cacheEntry.create({
      data: {
        key: location.key,
        relativePath: location.relativePath,
        sizeBytes: 24n,
        lastUsedAt: new Date(),
        expiresAt: new Date(Date.now() + 60_000),
        permanent: false,
      },
    });
    await index.cacheWrite.create({
      data: {
        id: randomUUID(),
        entryKey: location.key,
        relativePath: location.relativePath,
        temporaryPath,
        destinationPath,
      },
    });
    await index.$disconnect();

    cache = new FileCache(directory, 60_000, 1024);
    await cache.initialize();
    const sourceCalls = { count: 0 };
    const path = await cache.getOriginalPath(
      key,
      async () => {
        sourceCalls.count++;
        return Readable.from([Buffer.from("new-original")]);
      },
      1024,
    );

    expect(await readFile(path.path, "utf8")).toBe("new-original");
    expect(sourceCalls.count).toBe(1);
    await expect(readdir(location.directory)).resolves.toContain("original");
    await expect(readFile(join(location.directory, "screen-preview-v1.webp")))
      .rejects.toMatchObject({ code: "ENOENT" });
    path.release();
  });

  it("缓存命中先更新内存，关闭时批量持久化访问时间", async () => {
    const key = "telegram-file:touch-flush";
    const location = cacheLocation(directory, key);
    const path = await cache.getOriginalPath(
      key,
      async () => Readable.from([Buffer.from("payload")]),
      1024,
    );
    const index = await openIndex(directory);
    const before = await index.cacheEntry.findUniqueOrThrow({
      where: { key: location.key },
    });
    await new Promise(resolve => setTimeout(resolve, 5));

    const hitPath = await cache.getOriginalPath(
      key,
      async () => Readable.from([Buffer.from("unexpected")]),
      1024,
    );
    expect(hitPath.path).toBe(path.path);
    const beforeFlush = await index.cacheEntry.findUniqueOrThrow({
      where: { key: location.key },
    });
    expect(beforeFlush.lastUsedAt.getTime()).toBe(before.lastUsedAt.getTime());

    hitPath.release();
    path.release();
    await cache.close();
    const afterFlush = await index.cacheEntry.findUniqueOrThrow({
      where: { key: location.key },
    });
    expect(afterFlush.lastUsedAt.getTime()).toBeGreaterThan(before.lastUsedAt.getTime());
    await index.$disconnect();
  });

  it("永久缩略图命中不刷新淘汰时间，并参与共享容量 LRU", async () => {
    await cache.close();
    cache = new FileCache(directory, 0, 5);
    await cache.initialize();
    const key = "telegram-thumbnail:permanent";
    const location = cacheLocation(directory, key, true);
    let generations = 0;
    const generate = async (destination: string) => {
      generations++;
      await writeFile(destination, "old!");
    };
    const thumbnailPath = await cache.getDerivedPath(
      key,
      "thumbnail-v1.jpg",
      generate,
      { permanent: true },
    );
    thumbnailPath.release();
    const index = await openIndex(directory);
    await index.cacheEntry.update({
      where: { key: location.key },
      data: { lastUsedAt: new Date(0) },
    });
    await index.$disconnect();

    await cache.close();
    cache = new FileCache(directory, 0, 5);
    await cache.initialize();
    const beforeIndex = await openIndex(directory);
    const beforeHit = await beforeIndex.cacheEntry.findUniqueOrThrow({
      where: { key: location.key },
    });
    await beforeIndex.$disconnect();
    const hitThumbnail = await cache.getDerivedPath(
      key,
      "thumbnail-v1.jpg",
      generate,
      { permanent: true },
    );
    expect(hitThumbnail.path).toBe(thumbnailPath.path);
    hitThumbnail.release();
    const afterIndex = await openIndex(directory);
    const afterHit = await afterIndex.cacheEntry.findUniqueOrThrow({
      where: { key: location.key },
    });
    await afterIndex.$disconnect();
    expect(afterHit.lastUsedAt.getTime()).toBe(beforeHit.lastUsedAt.getTime());

    const recentPath = await cache.getOriginalPath(
      "telegram-file:recent",
      async () => Readable.from([Buffer.from("12345")]),
      1024,
    );
    recentPath.release();
    await runCleanup(cache);

    expect(generations).toBe(1);
    await expect(readFile(thumbnailPath.path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(recentPath.path, "utf8")).toBe("12345");
  });

  it("TTL 为 0 时永久保留时间资格，但仍记录容量淘汰顺序", async () => {
    await cache.close();
    cache = new FileCache(directory, 0, 1024);
    await cache.initialize();
    const key = "telegram-file:no-time-expiry";
    const location = cacheLocation(directory, key);
    let sourceCalls = 0;
    const originalPath = await cache.getOriginalPath(
      key,
      async () => {
        sourceCalls++;
        return Readable.from([Buffer.from("old!")]);
      },
      1024,
    );
    const originalPathValue = originalPath.path;
    const index = await openIndex(directory);
    const entry = await index.cacheEntry.findUniqueOrThrow({
      where: { key: location.key },
    });
    expect(entry.expiresAt).toBeNull();
    await index.cacheEntry.update({
      where: { key: location.key },
      data: { lastUsedAt: new Date(0) },
    });
    await index.$disconnect();

    originalPath.release();
    await cache.close();
    cache = new FileCache(directory, 0, 5);
    await cache.initialize();
    const reusedPath = await cache.getOriginalPath(
      key,
      async () => {
        sourceCalls++;
        return Readable.from([Buffer.from("miss")]);
      },
      1024,
    );
    const recentPath = await cache.getOriginalPath(
      "telegram-file:recent-after-old",
      async () => Readable.from([Buffer.from("12345")]),
      1024,
    );
    reusedPath.release();
    recentPath.release();
    await runCleanup(cache);

    expect(reusedPath.path).toBe(originalPathValue);
    expect(sourceCalls).toBe(1);
    await expect(readFile(originalPathValue)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(recentPath.path, "utf8")).toBe("12345");
  });
});
