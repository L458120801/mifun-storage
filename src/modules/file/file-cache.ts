import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import {
  mkdir,
  readdir,
  rename,
  rm,
  stat,
  utimes,
} from "node:fs/promises";
import { join } from "node:path";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export class FileCache {
  private readonly sourceJobs = new Map<string, Promise<string>>();
  private readonly derivedJobs = new Map<string, Promise<void>>();
  private readonly activeStagingDirectories = new Set<string>();
  private readonly activeDerivedDirectories = new Map<string, number>();
  private cleanupTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly directory: string,
    private readonly ttlMs: number,
    private readonly maxBytes: number,
  ) {}

  async initialize(): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await this.cleanup();
    this.cleanupTimer = setInterval(() => void this.cleanup(), 5 * 60 * 1000);
    this.cleanupTimer.unref();
  }

  close(): void {
    if (this.cleanupTimer) clearInterval(this.cleanupTimer);
  }

  async getOriginalPath(
    key: string,
    source: () => Promise<Readable>,
    maxSourceBytes: number,
  ): Promise<string> {
    const cacheKey = createHash("sha256").update(key).digest("hex");
    const entryDirectory = join(this.directory, cacheKey);
    const originalPath = join(entryDirectory, "original");
    if (await this.isFresh(entryDirectory)) {
      try {
        await stat(originalPath);
        await this.touch(entryDirectory);
        return originalPath;
      } catch {
        await rm(entryDirectory, { recursive: true, force: true });
      }
    }

    let job = this.sourceJobs.get(cacheKey);
    if (!job) {
      job = this.writeOriginal(
        cacheKey,
        entryDirectory,
        source,
        maxSourceBytes,
      );
      this.sourceJobs.set(cacheKey, job);
    }
    try {
      await job;
    } finally {
      if (this.sourceJobs.get(cacheKey) === job) this.sourceJobs.delete(cacheKey);
    }
    await this.cleanup(cacheKey);
    return originalPath;
  }

  async getDerivedPath(
    key: string,
    name: string,
    generate: (destination: string) => Promise<void>,
  ): Promise<string> {
    const cacheKey = createHash("sha256").update(key).digest("hex");
    const entryDirectory = join(this.directory, cacheKey);
    const destination = join(entryDirectory, name);
    if (!(await this.isFresh(entryDirectory))) {
      await mkdir(entryDirectory, { recursive: true, mode: 0o700 });
    }
    await this.touch(entryDirectory);
    try {
      await stat(destination);
      return destination;
    } catch {
      // A missing derived asset is generated on demand.
    }

    const jobKey = `${cacheKey}:${name}`;
    let job = this.derivedJobs.get(jobKey);
    if (!job) {
      job = this.writeDerived(cacheKey, entryDirectory, destination, generate);
      this.derivedJobs.set(jobKey, job);
    }
    try {
      await job;
    } finally {
      if (this.derivedJobs.get(jobKey) === job) this.derivedJobs.delete(jobKey);
    }
    await this.cleanup(cacheKey);
    return destination;
  }

  private async writeOriginal(
    cacheKey: string,
    entryDirectory: string,
    source: () => Promise<Readable>,
    maxSourceBytes: number,
  ): Promise<string> {
    const stagingName = `.${cacheKey}.${randomUUID()}.partial`;
    const stagingDirectory = join(this.directory, stagingName);
    this.activeStagingDirectories.add(stagingName);
    try {
      await rm(entryDirectory, { recursive: true, force: true });
      await mkdir(stagingDirectory, { mode: 0o700 });
      const temporaryPath = join(stagingDirectory, "original.partial");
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
      await rename(temporaryPath, join(stagingDirectory, "original"));
      await rename(stagingDirectory, entryDirectory);
      return join(entryDirectory, "original");
    } catch (error) {
      await rm(stagingDirectory, { recursive: true, force: true });
      throw error;
    } finally {
      this.activeStagingDirectories.delete(stagingName);
    }
  }

  private async writeDerived(
    cacheKey: string,
    entryDirectory: string,
    destination: string,
    generate: (destination: string) => Promise<void>,
  ): Promise<void> {
    const temporaryPath = `${destination}.${randomUUID()}.partial`;
    this.activeDerivedDirectories.set(
      cacheKey,
      (this.activeDerivedDirectories.get(cacheKey) ?? 0) + 1,
    );
    try {
      await mkdir(entryDirectory, { recursive: true, mode: 0o700 });
      await generate(temporaryPath);
      await rename(temporaryPath, destination);
      const now = new Date();
      await utimes(entryDirectory, now, now);
    } catch (error) {
      await rm(temporaryPath, { force: true });
      throw error;
    } finally {
      const activeCount = this.activeDerivedDirectories.get(cacheKey)! - 1;
      if (activeCount) this.activeDerivedDirectories.set(cacheKey, activeCount);
      else this.activeDerivedDirectories.delete(cacheKey);
    }
  }

  private async isFresh(entryDirectory: string): Promise<boolean> {
    try {
      const entry = await stat(entryDirectory);
      if (!entry.isDirectory()) return false;
      if (this.ttlMs === 0 || Date.now() - entry.mtimeMs <= this.ttlMs) return true;
      await rm(entryDirectory, { recursive: true, force: true });
      return false;
    } catch {
      return false;
    }
  }

  private async touch(entryDirectory: string): Promise<void> {
    if (!(await this.isFresh(entryDirectory))) return;
    const now = new Date();
    await utimes(entryDirectory, now, now);
  }

  private async cleanup(protectedKey?: string): Promise<void> {
    const entries = await readdir(this.directory, { withFileTypes: true });
    const cacheEntries: Array<{ name: string; lastUsed: number; size: number }> = [];
    const now = Date.now();
    for (const entry of entries) {
      const path = join(this.directory, entry.name);
      if (!entry.isDirectory()) {
        await rm(path, { recursive: true, force: true });
        continue;
      }
      if (entry.name.startsWith(".")) {
        if (!this.activeStagingDirectories.has(entry.name)) {
          await rm(path, { recursive: true, force: true });
        }
        continue;
      }
      if (this.activeDerivedDirectories.has(entry.name)) continue;
      const info = await stat(path);
      if (this.ttlMs > 0 && now - info.mtimeMs > this.ttlMs) {
        await rm(path, { recursive: true, force: true });
        continue;
      }
      const files = await readdir(path, { withFileTypes: true });
      const size = (await Promise.all(
        files.filter(file => file.isFile()).map(file => stat(join(path, file.name))),
      )).reduce((sum, file) => sum + file.size, 0);
      cacheEntries.push({ name: entry.name, lastUsed: info.mtimeMs, size });
    }

    let totalBytes = cacheEntries.reduce((sum, entry) => sum + entry.size, 0);
    cacheEntries.sort((left, right) => left.lastUsed - right.lastUsed);
    for (const entry of cacheEntries) {
      if (totalBytes <= this.maxBytes) break;
      if (entry.name === protectedKey) continue;
      await rm(join(this.directory, entry.name), { recursive: true, force: true });
      totalBytes -= entry.size;
    }
  }
}
