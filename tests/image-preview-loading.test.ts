import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

const html = readFileSync(new URL("../web/index.html", import.meta.url), "utf8");
const script = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].at(-1)![1]!;

function createPreviewContext(cachedResponse: object, networkResponse: object) {
  const elements = new Map<string, Record<string, unknown>>();
  const element = (id: string) => {
    if (!elements.has(id)) {
      const attributes = new Map<string, string>();
      elements.set(id, {
        style: {},
        attributes,
        classList: {
          add: vi.fn(),
          remove: vi.fn(),
          toggle: vi.fn(),
          contains: vi.fn(() => false),
        },
        setAttribute: (name: string, value: string) => attributes.set(name, value),
        clientWidth: 360,
        clientHeight: 640,
        width: 0,
        height: 0,
        innerText: "",
        disabled: false,
      });
    }
    return elements.get(id)!;
  };
  const image = {
    src: "",
    dataset: {} as Record<string, string>,
    style: {} as Record<string, string>,
    classList: {
      add: vi.fn(),
      remove: vi.fn(),
      toggle: vi.fn(),
      contains: vi.fn(() => false),
    },
    decode: vi.fn(async () => {}),
  };
  elements.set("image-preview-content", image);
  const fetchContentResponse = vi.fn(async () => cachedResponse);
  const requireContentResponse = vi.fn(async () => networkResponse);
  const context = createContext({
    window: {
      location: { pathname: "/" },
      matchMedia: () => ({ matches: false }),
      addEventListener: vi.fn(),
    },
    document: {
      documentElement: { dataset: { theme: "dark" } },
      getElementById: element,
      addEventListener: vi.fn(),
    },
    URL: {
      createObjectURL: vi.fn(() => "blob:screen-preview"),
      revokeObjectURL: vi.fn(),
    },
    URLSearchParams,
    Blob,
    performance: { getEntriesByType: () => [] },
    localStorage: { getItem: () => null, setItem: vi.fn() },
    setTimeout: vi.fn(() => 1),
    clearTimeout: vi.fn(),
    fetchContentResponse,
    requireContentResponse,
    mockFetchContentResponse: fetchContentResponse,
    mockRequireContentResponse: requireContentResponse,
  });
  runInContext(script, context);
  runInContext(`
    fetchContentResponse = mockFetchContentResponse;
    requireContentResponse = mockRequireContentResponse;
    previewFileId = 'image-1';
    previewFile = { id: 'image-1', hasThumbnail: false };
  `, context);
  return { context, elements, image, fetchContentResponse, requireContentResponse };
}

describe("压缩预览进度", () => {
  it("按接收字节更新进度，并在图片解码完成后显示绿色完成态", async () => {
    let resolveDecode = () => {};
    let markDecodeStarted = () => {};
    const decodeStarted = new Promise<void>(resolve => {
      markDecodeStarted = resolve;
    });
    const decoded = new Promise<void>(resolve => {
      resolveDecode = resolve;
    });
    const networkResponse = {
      headers: {
        get: (name: string) => ({
          "content-length": "4",
          "content-type": "image/webp",
          "x-image-width": "2400",
          "x-image-height": "3600",
        })[name as "content-length" | "content-type" | "x-image-width" | "x-image-height"],
      },
      body: {
        getReader: () => {
          let readCount = 0;
          return {
            read: vi.fn(async () => {
              readCount++;
              if (readCount === 1) return { done: false, value: new Uint8Array(1) };
              if (readCount === 2) return { done: false, value: new Uint8Array(3) };
              return { done: true, value: undefined };
            }),
          };
        },
      },
    };
    const cachedResponse = { ok: false };
    const preview = createPreviewContext(cachedResponse, networkResponse);
    preview.image.decode = vi.fn(() => {
      markDecodeStarted();
      return decoded;
    });

    const loading = runInContext("loadScreenPreview(previewFile)", preview.context) as Promise<boolean>;
    await decodeStarted;

    const progress = preview.elements.get("image-preview-screen-progress")!;
    const arc = preview.elements.get("image-preview-screen-progress-arc")!;
    expect((progress.attributes as Map<string, string>).get("aria-valuenow")).toBe("99");
    expect((arc.style as Record<string, string>).strokeDashoffset).not.toBe("0");

    resolveDecode();
    await expect(loading).resolves.toBe(true);

    expect((progress.attributes as Map<string, string>).get("aria-valuenow")).toBe("100");
    expect((arc.attributes as Map<string, string>).get("stroke")).toBe("#10B981");
    expect((preview.elements.get("image-preview-screen-progress-check")!.classList as {
      toggle: ReturnType<typeof vi.fn>;
    }).toggle).toHaveBeenCalledWith("hidden", false);
    expect(runInContext("setTimeout", preview.context)).toHaveBeenCalledWith(
      expect.any(Function),
      2000,
    );
  });

  it("缓存命中时不显示进度环，且不再提供原图查看入口", async () => {
    const cachedResponse = {
      ok: true,
      headers: {
        get: (name: string) => ({
          "x-image-width": "2400",
          "x-image-height": "3600",
        })[name as "x-image-width" | "x-image-height"],
      },
      blob: async () => new Blob([new Uint8Array(4)], { type: "image/webp" }),
    };
    const preview = createPreviewContext(cachedResponse, {});

    await expect(
      runInContext("loadScreenPreview(previewFile)", preview.context) as Promise<boolean>
    ).resolves.toBe(true);

    expect(preview.fetchContentResponse).toHaveBeenCalledOnce();
    expect(preview.requireContentResponse).not.toHaveBeenCalled();
    expect(preview.elements.has("image-preview-screen-progress")).toBe(false);
    expect(html).not.toContain("btn-image-preview-original");
    expect(script).not.toContain("function viewOriginalImage");
  });

  it("缓存探测抛错时继续网络请求，并在等待响应期间显示进度环", async () => {
    let resolveNetworkResponse = (_response: object) => {};
    const pendingNetworkResponse = new Promise<object>(resolve => {
      resolveNetworkResponse = resolve;
    });
    let markNetworkStarted = () => {};
    const networkStarted = new Promise<void>(resolve => {
      markNetworkStarted = resolve;
    });
    const networkResponse = {
      headers: {
        get: (name: string) => ({
          "content-length": "4",
          "x-image-width": "2400",
          "x-image-height": "3600",
        })[name as "content-length" | "x-image-width" | "x-image-height"],
      },
      body: {
        getReader: () => {
          let readCount = 0;
          return {
            read: vi.fn(async () => {
              readCount++;
              return readCount === 1
                ? { done: false, value: new Uint8Array(4) }
                : { done: true, value: undefined };
            }),
          };
        },
      },
    };
    const preview = createPreviewContext({}, {});
    preview.fetchContentResponse.mockRejectedValueOnce(new Error("cache probe failed"));
    preview.requireContentResponse.mockImplementationOnce(() => {
      markNetworkStarted();
      return pendingNetworkResponse;
    });

    const loading = runInContext("loadScreenPreview(previewFile)", preview.context) as Promise<boolean>;
    await networkStarted;

    const progress = preview.elements.get("image-preview-screen-progress")!;
    expect((progress.classList as { remove: ReturnType<typeof vi.fn> }).remove)
      .toHaveBeenCalledWith("invisible");
    expect((progress.attributes as Map<string, string>).get("aria-valuenow")).toBe("0");

    resolveNetworkResponse(networkResponse);
    await expect(loading).resolves.toBe(true);
    expect(preview.requireContentResponse).toHaveBeenCalledOnce();
  });

  it("普通网络请求失败时收起进度环并显示错误", async () => {
    const preview = createPreviewContext({ ok: false }, {});
    preview.requireContentResponse.mockRejectedValueOnce(new Error("HTTP 500"));

    await expect(
      runInContext("loadScreenPreview(previewFile)", preview.context) as Promise<boolean>
    ).resolves.toBe(false);

    const progress = preview.elements.get("image-preview-screen-progress")!;
    expect((progress.classList as { remove: ReturnType<typeof vi.fn> }).remove)
      .toHaveBeenCalledWith("invisible");
    expect((progress.classList as { add: ReturnType<typeof vi.fn> }).add)
      .toHaveBeenCalledWith("invisible");
    expect((preview.elements.get("image-preview-error")!.classList as {
      remove: ReturnType<typeof vi.fn>;
    }).remove).toHaveBeenCalledWith("hidden");
    expect(preview.elements.get("image-preview-error-message")!.innerText)
      .toBe("无法加载图片预览：HTTP 500");
  });

  it("切换图片后旧的缓存探测不会覆盖当前进度", async () => {
    let resolveFirstProbe = (_response: object) => {};
    const firstProbe = new Promise<object>(resolve => {
      resolveFirstProbe = resolve;
    });
    const networkResponse = {
      headers: {
        get: (name: string) => ({
          "content-length": "4",
          "x-image-width": "2400",
          "x-image-height": "3600",
        })[name as "content-length" | "x-image-width" | "x-image-height"],
      },
      body: {
        getReader: () => {
          let readCount = 0;
          return {
            read: vi.fn(async () => {
              readCount++;
              return readCount === 1
                ? { done: false, value: new Uint8Array(4) }
                : { done: true, value: undefined };
            }),
          };
        },
      },
    };
    const preview = createPreviewContext({ ok: false }, networkResponse);
    preview.fetchContentResponse.mockImplementationOnce(async () => firstProbe);

    const firstLoad = runInContext(
      "loadScreenPreview(previewFile)",
      preview.context,
    ) as Promise<boolean>;
    runInContext(`
      previewFileId = 'image-2';
      previewFile = { id: 'image-2', hasThumbnail: false };
    `, preview.context);
    const secondLoad = runInContext(
      "loadScreenPreview(previewFile)",
      preview.context,
    ) as Promise<boolean>;
    await expect(secondLoad).resolves.toBe(true);
    resolveFirstProbe({ ok: false });

    await expect(firstLoad).resolves.toBe(false);
    expect(preview.requireContentResponse).toHaveBeenCalledOnce();
    expect((preview.elements.get("image-preview-screen-progress")!.attributes as Map<string, string>)
      .get("aria-valuenow")).toBe("100");
  });
});
