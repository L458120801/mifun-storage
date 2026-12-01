import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

const html = readFileSync(new URL("../web/index.html", import.meta.url), "utf8");
const script = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].at(-1)![1]!;

function createPreviewContext(cachedResponse: object, networkResponse: object, mobile = false) {
  const elements = new Map<string, Record<string, unknown>>();
  let decodeDetachedImage: () => Promise<void> = async () => {};
  class DetachedImage {
    src = "";

    decode() {
      return decodeDetachedImage();
    }
  }
  const setDetachedImageDecode = (decode: () => Promise<void>) => {
    decodeDetachedImage = decode;
  };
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
    id: "image-preview-content",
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
    removeAttribute: vi.fn(),
  };
  elements.set("image-preview-content", image);
  const fetchContentResponse = vi.fn(async () => cachedResponse);
  const requireContentResponse = vi.fn(async () => networkResponse);
  const context = createContext({
    window: {
      location: { pathname: "/" },
      matchMedia: () => ({ matches: mobile }),
      addEventListener: vi.fn(),
    },
    document: {
      documentElement: { dataset: { theme: "dark" } },
      getElementById: element,
      querySelector: vi.fn(() => ({ style: {} })),
      addEventListener: vi.fn(),
    },
    Image: DetachedImage,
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
    previewFile = { id: 'image-1', hasThumbnail: false, contentToken: 'content-1' };
  `, context);
  return {
    context,
    elements,
    image,
    setDetachedImageDecode,
    fetchContentResponse,
    requireContentResponse,
  };
}

function prepareMobileSwipe(
  preview: ReturnType<typeof createPreviewContext>,
  hasNeighbor = true,
) {
  runInContext("document.getElementById('image-preview-track')", preview.context);
  const track = preview.elements.get("image-preview-track") as {
    children: Array<{ dataset: { direction: string; fileId: string } }>;
  };
  const pages = ["previous", "current", "next"].map(direction => ({
    dataset: { direction, fileId: direction === "next" && hasNeighbor ? "image-2" : "" },
  }));
  track.children = pages;
  const neighbor = { id: "image-2", hasThumbnail: false };
  const findAdjacent = vi.fn(async () => null);
  const settle = vi.fn(async () => {});
  const startNeighborLoad = vi.fn();
  Object.assign(preview.context, {
    mockSwipeNeighbor: neighbor,
    mockFindAdjacentPreviewImage: findAdjacent,
    mockSettleMobilePreviewTrack: settle,
    mockStartMobilePreviewNeighborLoad: startNeighborLoad,
  });
  runInContext(`
    files = ${hasNeighbor ? "[mockSwipeNeighbor]" : "[]"};
    findAdjacentPreviewImage = mockFindAdjacentPreviewImage;
    settleMobilePreviewTrack = mockSettleMobilePreviewTrack;
    startMobilePreviewNeighborLoad = mockStartMobilePreviewNeighborLoad;
  `, preview.context);
  return { neighbor, findAdjacent, settle, startNeighborLoad };
}

describe("压缩预览进度", () => {
  it("移动端横向拖动按手指位移移动轨道，并给空边界加阻尼", () => {
    const preview = createPreviewContext({ ok: false }, {}, true);
    runInContext("document.getElementById('image-preview-track')", preview.context);
    const track = preview.elements.get("image-preview-track")!;
    const pages = ["previous", "current", "next"].map(direction => ({
      dataset: { direction, fileId: direction === "next" ? "image-2" : "" },
    }));
    track.children = pages;

    runInContext(`
      previewImageBaseRect = { left: 0, top: 0, width: 360, height: 640 };
      previewSwipeOffsetX = -120;
      mobilePreviewGesture = { state: 'swipe' };
      renderImagePreviewTransform();
    `, preview.context);

    expect((track.style as Record<string, string>).transform)
      .toBe("translate3d(-496px, 0, 0)");
    expect(preview.image.style.transform).toBe("translate3d(0px, 0px, 0) scale(1)");

    pages[0]!.dataset.fileId = "";
    runInContext(`
      previewSwipeOffsetX = 200;
      renderImagePreviewTransform();
    `, preview.context);

    expect((track.style as Record<string, string>).transform)
      .toBe("translate3d(-306px, 0, 0)");
  });

  it("横向拖动达到屏宽 20% 时翻页，低于阈值时回弹", async () => {
    const belowThreshold = createPreviewContext({ ok: false }, {}, true);
    const below = prepareMobileSwipe(belowThreshold);
    await runInContext("finishMobilePreviewSwipe(-71, 0)", belowThreshold.context);
    expect(below.settle).toHaveBeenCalledWith(0, null, expect.any(Number), "image-1");
    expect(below.startNeighborLoad).not.toHaveBeenCalled();

    const atThreshold = createPreviewContext({ ok: false }, {}, true);
    const at = prepareMobileSwipe(atThreshold);
    await runInContext("finishMobilePreviewSwipe(-72, 0)", atThreshold.context);
    expect(at.settle).toHaveBeenCalledWith(1, at.neighbor, expect.any(Number), "image-1");
    expect(at.startNeighborLoad).toHaveBeenCalledWith("next", at.neighbor);
  });

  it("滑动速度严格超过 400px/s 时触发对应方向翻页", async () => {
    const fastSwipe = createPreviewContext({ ok: false }, {}, true);
    const fast = prepareMobileSwipe(fastSwipe);
    await runInContext("finishMobilePreviewSwipe(-20, -401)", fastSwipe.context);
    expect(fast.settle).toHaveBeenCalledWith(1, fast.neighbor, expect.any(Number), "image-1");

    const atVelocityThreshold = createPreviewContext({ ok: false }, {}, true);
    const threshold = prepareMobileSwipe(atVelocityThreshold);
    await runInContext("finishMobilePreviewSwipe(-20, -400)", atVelocityThreshold.context);
    expect(threshold.settle).toHaveBeenCalledWith(0, null, expect.any(Number), "image-1");
  });

  it("达到翻页阈值但边缘没有邻图时回弹当前页", async () => {
    const preview = createPreviewContext({ ok: false }, {}, true);
    const swipe = prepareMobileSwipe(preview, false);

    await runInContext("finishMobilePreviewSwipe(-72, 0)", preview.context);

    expect(swipe.findAdjacent).toHaveBeenCalledWith(1, expect.any(Number));
    expect(swipe.settle).toHaveBeenCalledWith(0, null, expect.any(Number), "image-1");
    expect(swipe.startNeighborLoad).not.toHaveBeenCalled();
  });

  it("移动端捏合和双击的缩放上限为 5×", () => {
    const pinch = createPreviewContext({ ok: false }, {}, true);
    runInContext("document.getElementById('image-preview-track')", pinch.context);
    const track = pinch.elements.get("image-preview-track") as { children: object[] };
    track.children = [
      { dataset: { direction: "previous", fileId: "" } },
      { dataset: { direction: "current", fileId: "image-1" } },
      { dataset: { direction: "next", fileId: "" } },
    ];
    runInContext(`
      previewImageBaseRect = { left: 0, top: 0, width: 100, height: 100 };
      mobilePreviewGesture = {
        state: 'pinch', startScale: 1, startDistance: 10, anchor: { x: 0, y: 0 }
      };
      mobilePreviewPointers.set(1, { x: 0, y: 0 });
      mobilePreviewPointers.set(2, { x: 100, y: 0 });
      startMobilePreviewPinchMove();
    `, pinch.context);
    expect(runInContext("previewZoomScale", pinch.context)).toBe(5);

    const doubleTap = createPreviewContext({ ok: false }, {}, true);
    const animateTo = vi.fn();
    Object.assign(doubleTap.context, { mockAnimateMobilePreviewTo: animateTo });
    runInContext(`
      previewImageBaseRect = { left: 0, top: 0, width: 50, height: 50 };
      mobilePreviewGesture = { state: 'double-tap' };
      mobilePreviewPointers.set(1, { x: 20, y: 20 });
      animateMobilePreviewTo = mockAnimateMobilePreviewTo;
      handleMobileImagePreviewPointerEnd({
        pointerId: 1, clientX: 20, clientY: 20, type: 'pointerup'
      });
    `, doubleTap.context);
    expect(animateTo).toHaveBeenCalledWith(5, expect.any(Number), expect.any(Number));
  });

  it("跨目录找到的相邻图片会在翻页吸附前开始预加载", async () => {
    const preview = createPreviewContext({ ok: false }, {}, true);
    runInContext("document.getElementById('image-preview-track')", preview.context);
    const track = preview.elements.get("image-preview-track")!;
    const pages = ["previous", "current", "next"].map(direction => ({
      dataset: { direction, fileId: "" },
      querySelector: () => preview.image,
    }));
    track.children = pages;
    const detachedFile = { id: "image-2", hasThumbnail: false };
    const calls: string[] = [];
    const mockFindAdjacentPreviewImage = vi.fn(async () => detachedFile);
    const mockLoadScreenPreview = vi.fn(() => calls.push("load"));
    const mockSettleMobilePreviewTrack = vi.fn(async () => calls.push("settle"));
    Object.assign(preview.context, {
      mockFindAdjacentPreviewImage,
      mockLoadScreenPreview,
      mockSettleMobilePreviewTrack,
    });
    runInContext(`
      findAdjacentPreviewImage = mockFindAdjacentPreviewImage;
      loadScreenPreview = mockLoadScreenPreview;
      settleMobilePreviewTrack = mockSettleMobilePreviewTrack;
    `, preview.context);

    await runInContext("finishMobilePreviewSwipe(-200, 0)", preview.context);

    expect(pages[2]!.dataset.fileId).toBe(detachedFile.id);
    expect(mockFindAdjacentPreviewImage).toHaveBeenCalledWith(1, expect.any(Number));
    expect(mockLoadScreenPreview).toHaveBeenCalledWith(detachedFile, true, preview.image, true);
    expect(calls).toEqual(["load", "settle"]);
  });

  it("关闭并重新打开同一图片后忽略尚未完成的旧翻页手势", async () => {
    let resolveAdjacent = (_file: object) => {};
    const adjacentPromise = new Promise<object>(resolve => {
      resolveAdjacent = resolve;
    });
    const preview = createPreviewContext({ ok: false }, {}, true);
    runInContext("document.getElementById('image-preview-track')", preview.context);
    const track = preview.elements.get("image-preview-track")!;
    const pages = ["previous", "current", "next"].map(direction => ({
      dataset: { direction, fileId: "" },
      querySelector: () => preview.image,
    }));
    track.children = pages;
    const mockFindAdjacentPreviewImage = vi.fn(() => adjacentPromise);
    const mockStartMobilePreviewNeighborLoad = vi.fn();
    const mockSettleMobilePreviewTrack = vi.fn(async () => {});
    Object.assign(preview.context, {
      mockFindAdjacentPreviewImage,
      mockStartMobilePreviewNeighborLoad,
      mockSettleMobilePreviewTrack,
    });
    runInContext(`
      findAdjacentPreviewImage = mockFindAdjacentPreviewImage;
      startMobilePreviewNeighborLoad = mockStartMobilePreviewNeighborLoad;
      settleMobilePreviewTrack = mockSettleMobilePreviewTrack;
    `, preview.context);

    const swipe = runInContext("finishMobilePreviewSwipe(-200, 0)", preview.context) as Promise<void>;
    expect(mockFindAdjacentPreviewImage).toHaveBeenCalledOnce();
    runInContext(`
      previewNavigationRequestId++;
      previewClosing = false;
      mobilePreviewPageAnimating = false;
    `, preview.context);
    resolveAdjacent({ id: "image-2", hasThumbnail: false });
    await swipe;

    expect(mockStartMobilePreviewNeighborLoad).not.toHaveBeenCalled();
    expect(mockSettleMobilePreviewTrack).not.toHaveBeenCalled();
    expect(pages[2]!.dataset.fileId).toBe("");
    expect(runInContext("mobilePreviewPageAnimating", preview.context)).toBe(false);
  });

  it("页面复用使加载请求 ID 过期后会重新发起压缩预览加载", async () => {
    let resolveFirstProbe = (_response: object) => {};
    const firstProbe = new Promise<object>(resolve => {
      resolveFirstProbe = resolve;
    });
    const cachedPreview = {
      ok: true,
      headers: {
        get: (name: string) => ({
          "x-image-width": "2400",
          "x-image-height": "3600",
        })[name as "x-image-width" | "x-image-height"],
      },
      blob: async () => new Blob([new Uint8Array(4)], { type: "image/webp" }),
    };
    const preview = createPreviewContext({ ok: false }, {});
    preview.fetchContentResponse
      .mockImplementationOnce(async () => firstProbe)
      .mockResolvedValueOnce(cachedPreview);

    const oldLoad = runInContext("loadScreenPreview(previewFile)", preview.context) as Promise<boolean>;
    preview.image.dataset.previewRequestId = "recycled-page-request";
    const currentLoad = runInContext("loadScreenPreview(previewFile)", preview.context) as Promise<boolean>;
    resolveFirstProbe({ ok: false });

    await expect(oldLoad).resolves.toBe(false);
    await expect(currentLoad).resolves.toBe(true);
    expect(preview.fetchContentResponse).toHaveBeenCalledTimes(2);
    expect(preview.image.src).toBe("blob:screen-preview");
  });

  it("回收相邻页时清除图片留下的缩放和平移样式", () => {
    const preview = createPreviewContext({ ok: false }, {}, true);
    Object.assign(preview.image.style, {
      left: "20px",
      top: "40px",
      width: "360px",
      height: "640px",
      transform: "translate3d(40px, 20px, 0) scale(2)",
      transformOrigin: "top left",
      opacity: "0",
    });

    runInContext(`
      fillMobilePreviewPage({
        dataset: {},
        querySelector: () => document.getElementById('image-preview-content')
      }, null);
    `, preview.context);

    expect(preview.image.style).toMatchObject({
      left: "",
      top: "",
      width: "",
      height: "",
      transform: "",
      transformOrigin: "",
      opacity: "",
    });
    expect(preview.image.classList.remove).toHaveBeenCalledWith("is-zoomed", "is-dragging");
  });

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
    preview.image.src = "blob:thumbnail";
    preview.setDetachedImageDecode(() => {
      markDecodeStarted();
      return decoded;
    });

    const loading = runInContext("loadScreenPreview(previewFile)", preview.context) as Promise<boolean>;
    await decodeStarted;

    const progress = preview.elements.get("image-preview-screen-progress")!;
    const arc = preview.elements.get("image-preview-screen-progress-arc")!;
    expect(preview.image.src).toBe("blob:thumbnail");
    expect((progress.attributes as Map<string, string>).get("aria-valuenow")).toBe("99");
    expect((arc.style as Record<string, string>).strokeDashoffset).not.toBe("0");

    resolveDecode();
    await expect(loading).resolves.toBe(true);

    expect(preview.image.src).toBe("blob:screen-preview");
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
    runInContext("previewFile.hasThumbnail = true", preview.context);

    await expect(
      runInContext("loadScreenPreview(previewFile)", preview.context) as Promise<boolean>
    ).resolves.toBe(true);

    expect(preview.fetchContentResponse).toHaveBeenCalledOnce();
    expect(preview.requireContentResponse).not.toHaveBeenCalled();
    expect(preview.image.decode).not.toHaveBeenCalled();
    expect(preview.image.src).toBe("blob:screen-preview");
    expect(preview.elements.has("image-preview-screen-progress")).toBe(false);
    expect(html).not.toContain("btn-image-preview-original");
    expect(script).not.toContain("function viewOriginalImage");
  });

  it("缓存未命中时先展示缩略图，压缩预览解码完成后再替换", async () => {
    let resolveThumbnailDecode = () => {};
    let markThumbnailDecodeStarted = () => {};
    const thumbnailDecoded = new Promise<void>(resolve => {
      resolveThumbnailDecode = resolve;
    });
    const thumbnailDecodeStarted = new Promise<void>(resolve => {
      markThumbnailDecodeStarted = resolve;
    });
    let resolvePreviewDecode = () => {};
    let markPreviewDecodeStarted = () => {};
    const previewDecoded = new Promise<void>(resolve => {
      resolvePreviewDecode = resolve;
    });
    const previewDecodeStarted = new Promise<void>(resolve => {
      markPreviewDecodeStarted = resolve;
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
    runInContext("previewFile.hasThumbnail = true", preview.context);
    preview.image.decode = vi.fn(() => {
      markThumbnailDecodeStarted();
      return thumbnailDecoded;
    });
    preview.setDetachedImageDecode(() => {
      markPreviewDecodeStarted();
      return previewDecoded;
    });

    const loading = runInContext(
      "loadScreenPreview(previewFile, true)",
      preview.context,
    ) as Promise<boolean>;
    await thumbnailDecodeStarted;

    expect(preview.image.src).toContain("/thumbnail");
    expect(preview.requireContentResponse).not.toHaveBeenCalled();

    resolveThumbnailDecode();
    await previewDecodeStarted;

    expect(preview.image.src).toContain("/thumbnail");
    expect(preview.requireContentResponse).toHaveBeenCalledOnce();
    expect((preview.elements.get("image-preview-screen-progress")!.classList as {
      remove: ReturnType<typeof vi.fn>;
    }).remove).toHaveBeenCalledWith("invisible");

    resolvePreviewDecode();
    await expect(loading).resolves.toBe(true);
    expect(preview.image.src).toBe("blob:screen-preview");
  });

  it("移动端手势隐藏下载按钮时仍保持进度环所在工具栏可见", () => {
    const preview = createPreviewContext({ ok: false }, {}, true);
    runInContext("setScreenPreviewProgress(0); setMobilePreviewToolbarVisible(false)", preview.context);

    expect((preview.elements.get("image-preview-toolbar")!.style as Record<string, string>))
      .toMatchObject({ opacity: "1", visibility: "visible" });
    expect((preview.elements.get("btn-image-preview-download")!.style as Record<string, string>))
      .toMatchObject({ opacity: "0", visibility: "hidden" });
    expect((preview.elements.get("image-preview-screen-progress")!.classList as {
      remove: ReturnType<typeof vi.fn>;
    }).remove).toHaveBeenCalledWith("invisible");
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
