import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import {
  mkdir,
  readdir,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { PrismaClient as SqlitePrismaClient } from "../../../generated/sqlite/index.js";

const TOUCH_FLUSH_INTERVAL_MS = 2 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 5 * 60 * 1000;
const CLEANUP_BATCH_SIZE = 500;

interface CacheEntryState {
  key: string;
  relativePath: string;
  sizeBytes: number;
  lastUsedAt: number;
  expiresAt: number | null;
  permanent: boolean;
  revision: number;
}

interface CacheLocation {
  key: string;
  relativePath: string;
  directory: string;
  permanent: boolean;
}

interface CacheTouch {
  lastUsedAt: number;
  expiresAt: number | null;
  revision: number;
}

export interface CachePathLease {
  path: string;
  release: () => void;
}

export class FileCache {
  private readonly index: SqlitePrismaClient;
  private readonly entries = new Map<string, CacheEntryState>();
  private readonly dirtyTouches = new Map<string, CacheTouch>();
  private readonly entryLocks = new Map<string, Promise<void>>();
  private readonly activeUses = new Map<string, number>();
  private readonly activeUseWaiters = new Map<string, Array<() => void>>();
  private touchFlushTimer: NodeJS.Timeout | null = null;
  private cleanupTimer: NodeJS.Timeout | null = null;
  private flushPromise: Promise<void> | null = null;
  private cleanupPromise: Promise<void> | null = null;
  private cleanupRequested = false;
  private closePromise: Promise<void> | null = null;
  private totalBytes = 0;
  private closed = false;

  constructor(
    private readonly directory: string,
    private readonly ttlMs: number,
    private readonly maxBytes: number,
  ) {
    this.index = new SqlitePrismaClient({
      datasources: { db: { url: `file:${resolve(directory, "index.sqlite")}` } },
    });
  }

  async initialize(): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await this.index.$connect();
    await this.index.$queryRawUnsafe("PRAGMA journal_mode = WAL");
    await this.index.$queryRawUnsafe("PRAGMA busy_timeout = 5000");
    await this.index.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "cache_entries" (
        "key" TEXT NOT NULL PRIMARY KEY,
        "relative_path" TEXT NOT NULL,
        "size_bytes" BIGINT NOT NULL DEFAULT 0,
        "last_used_at" DATETIME NOT NULL,
        "expires_at" DATETIME,
        "permanent" BOOLEAN NOT NULL DEFAULT 0,
        "revision" INTEGER NOT NULL DEFAULT 0
      )
    `);
    await this.index.$executeRawUnsafe(`
      CREATE INDEX IF NOT EXISTS "idx_cache_entries_expires_at"
      ON "cache_entries"("expires_at")
    `);
    await this.index.$executeRawUnsafe(`
      CREATE INDEX IF NOT EXISTS "idx_cache_entries_last_used_at"
      ON "cache_entries"("last_used_at")
    `);
    await this.index.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "cache_writes" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "entry_key" TEXT NOT NULL,
        "relative_path" TEXT NOT NULL,
        "temporary_path" TEXT NOT NULL,
        "destination_path" TEXT NOT NULL
      )
    `);
    await this.index.$executeRawUnsafe(`
      CREATE INDEX IF NOT EXISTS "idx_cache_writes_entry_key"
      ON "cache_writes"("entry_key")
    `);
    await this.recoverIncompleteWrites();

    const rows = await this.index.cacheEntry.findMany();
    for (const row of rows) {
      const entry: CacheEntryState = {
        key: row.key,
        relativePath: row.relativePath,
        sizeBytes: Number(row.sizeBytes),
        lastUsedAt: row.lastUsedAt.getTime(),
        expiresAt: row.expiresAt?.getTime() ?? null,
        permanent: row.permanent,
        revision: row.revision,
      };
      this.entries.set(entry.key, entry);
      this.totalBytes += entry.sizeBytes;
    }

    this.touchFlushTimer = setInterval(() => {
      void this.flushTouches().catch(error => console.error("缓存索引写入失败", error));
    }, TOUCH_FLUSH_INTERVAL_MS);
    this.cleanupTimer = setInterval(() => {
      void this.cleanup().catch(error => console.error("缓存清理失败", error));
    }, CLEANUP_INTERVAL_MS);
    this.touchFlushTimer.unref();
    this.cleanupTimer.unref();
    void this.cleanup().catch(error => console.error("缓存清理失败", error));
  }

  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    if (this.touchFlushTimer) clearInterval(this.touchFlushTimer);
    if (this.cleanupTimer) clearInterval(this.cleanupTimer);
    this.closePromise = (async () => {
      await Promise.all([...this.entryLocks.values()]);
      await this.flushTouches();
      await this.cleanupPromise;
      await this.index.$disconnect();
    })();
    return this.closePromise;
  }

  async getOriginalPath(
    key: string,
    source: () => Promise<Readable>,
    maxSourceBytes: number,
  ): Promise<CachePathLease> {
    const location = this.cacheLocation(key, false);
    const originalPath = join(location.directory, "original");
    return this.withEntryLock(location.key, async () => {
      let entry = this.entries.get(location.key);
      if (entry && !this.isFresh(entry)) {
        await this.waitUntilUnused(location.key);
        await this.removeEntry(entry);
        entry = undefined;
      }
      if (entry) {
        try {
          await stat(originalPath);
          this.touch(entry);
          return this.leasePath(location.key, originalPath);
        } catch {
          entry = await this.reconcileEntrySize(entry);
        }
      }

      await this.writeAsset(location, "original", async temporaryPath => {
        let bytesWritten = 0;
        const sizeLimit = new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            bytesWritten += chunk.length;
            if (bytesWritten > maxSourceBytes) {
              callback(new Error("文件超过允许的缓存大小"));
              return;
            }
            callback(null, chunk);
          },
        });
        await pipeline(
          await source(),
          sizeLimit,
          createWriteStream(temporaryPath, { flags: "wx", mode: 0o600 }),
        );
      });
      this.scheduleCleanup();
      return this.leasePath(location.key, originalPath);
    });
  }

  async getDerivedPath(
    key: string,
    name: string,
    generate: (destination: string) => Promise<void>,
    { permanent = false }: { permanent?: boolean } = {},
  ): Promise<CachePathLease> {
    const location = this.cacheLocation(key, permanent);
    const destination = join(location.directory, name);
    return this.withEntryLock(location.key, async () => {
      let entry = this.entries.get(location.key);
      if (entry && !this.isFresh(entry)) {
        await this.waitUntilUnused(location.key);
        await this.removeEntry(entry);
        entry = undefined;
      }
      if (entry) {
        try {
          await stat(destination);
          this.touch(entry);
          return this.leasePath(location.key, destination);
        } catch {
          entry = await this.reconcileEntrySize(entry);
        }
      }

      await this.writeAsset(location, name, generate);
      this.scheduleCleanup();
      return this.leasePath(location.key, destination);
    });
  }

  private cacheLocation(key: string, permanent: boolean): CacheLocation {
    const cacheKey = createHash("sha256").update(key).digest("hex");
    const bucket = permanent ? "thumbnails" : "objects";
    const relativePath = join(bucket, cacheKey.slice(0, 2), cacheKey);
    return {
      key: `${bucket}:${cacheKey}`,
      relativePath,
      directory: join(this.directory, relativePath),
      permanent,
    };
  }

  private async writeAsset(
    location: CacheLocation,
    name: string,
    generate: (temporaryPath: string) => Promise<void>,
  ): Promise<void> {
    const writeId = randomUUID();
    const temporaryRelativePath = join(
      location.relativePath,
      `.${name}.${writeId}.partial`,
    );
    const destinationRelativePath = join(location.relativePath, name);
    const temporaryPath = join(this.directory, temporaryRelativePath);
    const destinationPath = join(this.directory, destinationRelativePath);
    await this.index.cacheWrite.create({
      data: {
        id: writeId,
        entryKey: location.key,
        relativePath: location.relativePath,
        temporaryPath: temporaryRelativePath,
        destinationPath: destinationRelativePath,
      },
    });

    try {
      await mkdir(location.directory, { recursive: true, mode: 0o700 });
      await generate(temporaryPath);
      await rename(temporaryPath, destinationPath);
      const sizeBytes = (await stat(destinationPath)).size;
      const now = Date.now();
      const expiresAt = location.permanent || this.ttlMs === 0
        ? null
        : new Date(now + this.ttlMs);
      const existing = this.entries.get(location.key);
      const revision = (existing?.revision ?? -1) + 1;
      await this.index.$transaction([
        this.index.cacheEntry.upsert({
          where: { key: location.key },
          create: {
            key: location.key,
            relativePath: location.relativePath,
            sizeBytes: BigInt(sizeBytes),
            lastUsedAt: new Date(now),
            expiresAt,
            permanent: location.permanent,
            revision,
          },
          update: {
            sizeBytes: { increment: BigInt(sizeBytes) },
            lastUsedAt: new Date(now),
            expiresAt,
            revision,
          },
        }),
        this.index.cacheWrite.delete({ where: { id: writeId } }),
      ]);
      this.entries.set(location.key, {
        key: location.key,
        relativePath: location.relativePath,
        sizeBytes: (existing?.sizeBytes ?? 0) + sizeBytes,
        lastUsedAt: now,
        expiresAt: expiresAt?.getTime() ?? null,
        permanent: location.permanent,
        revision,
      });
      this.totalBytes += sizeBytes;
      this.dirtyTouches.delete(location.key);
    } catch (error) {
      await rm(temporaryPath, { force: true });
      await rm(destinationPath, { force: true });
      await this.index.cacheWrite.deleteMany({ where: { id: writeId } });
      throw error;
    }
  }

  private async recoverIncompleteWrites(): Promise<void> {
    for (const write of await this.index.cacheWrite.findMany()) {
      await rm(join(this.directory, write.relativePath), {
        recursive: true,
        force: true,
      });
      await this.index.cacheEntry.deleteMany({ where: { key: write.entryKey } });
      await this.index.cacheWrite.deleteMany({ where: { entryKey: write.entryKey } });
    }
  }

  private async reconcileEntrySize(entry: CacheEntryState): Promise<CacheEntryState> {
    const directory = join(this.directory, entry.relativePath);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const files = await readdir(directory, { withFileTypes: true });
    const sizeBytes = (await Promise.all(
      files.filter(file => file.isFile()).map(file => stat(join(directory, file.name))),
    )).reduce((sum, file) => sum + file.size, 0);
    if (sizeBytes === entry.sizeBytes) return entry;
    await this.index.cacheEntry.update({
      where: { key: entry.key },
      data: { sizeBytes: BigInt(sizeBytes) },
    });
    this.totalBytes += sizeBytes - entry.sizeBytes;
    const updated = { ...entry, sizeBytes };
    this.entries.set(entry.key, updated);
    return updated;
  }

  private isFresh(entry: CacheEntryState): boolean {
    return entry.expiresAt === null || entry.expiresAt > Date.now();
  }

  private leasePath(key: string, path: string): CachePathLease {
    this.activeUses.set(key, (this.activeUses.get(key) ?? 0) + 1);
    let released = false;
    return {
      path,
      release: () => {
        if (released) return;
        released = true;
        const activeUses = this.activeUses.get(key)!;
        if (activeUses === 1) {
          this.activeUses.delete(key);
          for (const resolve of this.activeUseWaiters.get(key) ?? []) resolve();
          this.activeUseWaiters.delete(key);
        } else {
          this.activeUses.set(key, activeUses - 1);
        }
        this.scheduleCleanup();
      },
    };
  }

  private async waitUntilUnused(key: string): Promise<void> {
    if (!this.activeUses.has(key)) return;
    await new Promise<void>(resolve => {
      this.activeUseWaiters.set(key, [
        ...(this.activeUseWaiters.get(key) ?? []),
        resolve,
      ]);
    });
  }

  private touch(entry: CacheEntryState): void {
    if (entry.permanent) return;
    const lastUsedAt = Date.now();
    const expiresAt = this.ttlMs === 0 ? null : lastUsedAt + this.ttlMs;
    const revision = entry.revision + 1;
    const updated = { ...entry, lastUsedAt, expiresAt, revision };
    this.entries.set(entry.key, updated);
    this.dirtyTouches.set(entry.key, { lastUsedAt, expiresAt, revision });
    this.scheduleCleanup();
  }

  private async flushTouches(): Promise<void> {
    if (this.flushPromise) return this.flushPromise;
    this.flushPromise = this.writeTouches().finally(() => {
      this.flushPromise = null;
    });
    return this.flushPromise;
  }

  private async writeTouches(): Promise<void> {
    const touches = [...this.dirtyTouches];
    for (let start = 0; start < touches.length; start += CLEANUP_BATCH_SIZE) {
      const batch = touches.slice(start, start + CLEANUP_BATCH_SIZE);
      await this.index.$transaction(batch.map(([key, touch]) =>
        this.index.cacheEntry.updateMany({
          where: { key, revision: { lt: touch.revision } },
          data: {
            lastUsedAt: new Date(touch.lastUsedAt),
            expiresAt: touch.expiresAt === null
              ? null
              : new Date(touch.expiresAt),
            revision: touch.revision,
          },
        })
      ));
      for (const [key, touch] of batch) {
        const latest = this.dirtyTouches.get(key);
        if (!latest || latest.revision <= touch.revision) {
          this.dirtyTouches.delete(key);
        }
      }
    }
  }

  private scheduleCleanup(): void {
    if (this.totalBytes <= this.maxBytes) return;
    void this.cleanup().catch(error => console.error("缓存清理失败", error));
  }

  private async cleanup(): Promise<void> {
    if (this.closed) return this.cleanupPromise ?? Promise.resolve();
    if (this.cleanupPromise) {
      this.cleanupRequested = true;
      return this.cleanupPromise;
    }
    this.cleanupPromise = (async () => {
      do {
        this.cleanupRequested = false;
        await this.runCleanup();
      } while (this.cleanupRequested);
    })().finally(() => {
      this.cleanupPromise = null;
      if (this.cleanupRequested && !this.closed) {
        void this.cleanup().catch(error => console.error("缓存清理失败", error));
      }
    });
    return this.cleanupPromise;
  }

  private async runCleanup(): Promise<void> {
    await this.flushTouches();
    const now = Date.now();
    let expiredCursor: { expiresAt: Date; key: string } | undefined;
    while (true) {
      const expired = await this.index.cacheEntry.findMany({
        where: {
          permanent: false,
          expiresAt: { lte: new Date(now) },
          ...(expiredCursor ? {
            AND: [{
              OR: [
                { expiresAt: { gt: expiredCursor.expiresAt } },
                { expiresAt: expiredCursor.expiresAt, key: { gt: expiredCursor.key } },
              ],
            }],
          } : {}),
        },
        orderBy: [{ expiresAt: "asc" }, { key: "asc" }],
        take: CLEANUP_BATCH_SIZE,
        select: { key: true, expiresAt: true },
      });
      if (expired.length === 0) break;
      const last = expired.at(-1)!;
      expiredCursor = { expiresAt: last.expiresAt!, key: last.key };
      for (const { key } of expired) {
        await this.withEntryLock(key, async () => {
          const entry = this.entries.get(key);
          if (
            !entry ||
            entry.permanent ||
            entry.expiresAt === null ||
            entry.expiresAt > Date.now()
          ) return;
          if (this.activeUses.has(key)) return;
          await this.removeEntry(entry);
        });
      }
    }

    let lruCursor: { lastUsedAt: Date; key: string } | undefined;
    while (this.totalBytes > this.maxBytes) {
      const oldest = await this.index.cacheEntry.findMany({
        where: lruCursor ? {
          OR: [
            { lastUsedAt: { gt: lruCursor.lastUsedAt } },
            { lastUsedAt: lruCursor.lastUsedAt, key: { gt: lruCursor.key } },
          ],
        } : undefined,
        orderBy: [{ lastUsedAt: "asc" }, { key: "asc" }],
        take: CLEANUP_BATCH_SIZE,
        select: { key: true, lastUsedAt: true, revision: true },
      });
      if (oldest.length === 0) break;
      const last = oldest.at(-1)!;
      lruCursor = { lastUsedAt: last.lastUsedAt, key: last.key };
      for (const candidate of oldest) {
        if (this.totalBytes <= this.maxBytes) break;
        await this.withEntryLock(candidate.key, async () => {
          const entry = this.entries.get(candidate.key);
          if (
            !entry ||
            entry.revision !== candidate.revision ||
            entry.lastUsedAt !== candidate.lastUsedAt.getTime()
          ) return;
          if (this.activeUses.has(candidate.key)) return;
          if (this.totalBytes <= this.maxBytes) return;
          await this.removeEntry(entry);
        });
      }
    }
  }

  private async removeEntry(entry: CacheEntryState): Promise<void> {
    await rm(join(this.directory, entry.relativePath), {
      recursive: true,
      force: true,
    });
    await this.index.cacheEntry.deleteMany({ where: { key: entry.key } });
    this.entries.delete(entry.key);
    this.dirtyTouches.delete(entry.key);
    this.totalBytes -= entry.sizeBytes;
  }

  private async withEntryLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.entryLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>(resolve => {
      release = resolve;
    });
    this.entryLocks.set(key, current);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (this.entryLocks.get(key) === current) this.entryLocks.delete(key);
    }
  }
}
