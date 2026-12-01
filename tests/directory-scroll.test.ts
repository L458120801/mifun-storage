import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";

const html = readFileSync(new URL("../web/index.html", import.meta.url), "utf8");
const script = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].at(-1)![1]!;

type PageResponse = {
  data: Array<{ id: string }>;
  pagination: { offset: number; total: number; hasMore: boolean };
};

type FileElement = {
  dataset: { fileIndex: string };
  getBoundingClientRect: () => { top: number; bottom: number };
};

function createPage(api = vi.fn()) {
  let elements: FileElement[] = [];
  const animationFrames: Array<() => void> = [];
  const container = {
    scrollTop: 0,
    scrollHeight: 100_000,
    clientWidth: 1000,
    clientHeight: 300,
    getBoundingClientRect: () => ({ top: 100, bottom: 400 }),
    querySelectorAll: () => elements,
    querySelector: () => null,
  };
  const context = createContext({
    window: {
      location: { pathname: "/" },
      matchMedia: () => ({ matches: false }),
      addEventListener: vi.fn(),
    },
    document: {
      documentElement: { dataset: { theme: "light" } },
      getElementById: (id: string) => id === "content-area" ? container : null,
    },
    URLSearchParams,
    performance: { getEntriesByType: () => [] },
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (callback: () => void) => {
      animationFrames.push(callback);
      return animationFrames.length;
    },
    api,
  });
  runInContext(script, context);
  runInContext(`
    currentStorageLocationId = '1';
    currentView = 'grid';
    gridPreviewScale = 1;
    activeTag = null;
    searchQuery = '';
    navigationHistory = [{ id: null, name: 'root' }];
    historyIndex = 0;
    const state = currentDirectoryState();
    state.totalItems = 2000;
    state.centerPage = 10;
    state.windowFirstPage = 8;
    state.windowLastPage = 12;
    state.anchorIndex = 500;
    for (let page = 8; page <= 12; page++) {
      state.pages.set(page, Array.from({ length: PAGE_SIZE }, (_, index) => ({
        id: page + ':' + index,
        _directoryIndex: page * PAGE_SIZE + index
      })));
    }
    files = flattenDirectoryPages(state);
    apiRequest = api;
    normalizeFile = item => item;
    ensurePrivateContentLinks = async () => {};
    clearSelection = () => {};
    setStatus = () => {};
    setCurrentFolderName = () => {};
    renderLoadingState = () => {};
    renderErrorState = () => {};
    renderSidebar = () => {};
    renderBreadcrumbs = () => {};
    renderContent = () => {};
    updateNavigationButtons = () => {};
    showToast = () => {};
  `, context);

  return {
    context,
    container,
    setElements(next: FileElement[]) {
      elements = next;
    },
    flushAnimationFrames() {
      while (animationFrames.length) {
        animationFrames.splice(0).forEach(callback => callback());
      }
    },
  };
}

function pageResponse(offset: number): PageResponse {
  return {
    data: Array.from({ length: 50 }, (_, index) => ({ id: String(offset + index) })),
    pagination: { offset, total: 2000, hasMore: true },
  };
}

afterEach(() => vi.useRealTimers());

describe("目录虚拟分页滚动", () => {
  it("只将与视口相交的文件行作为锚点", () => {
    const page = createPage();
    page.setElements([
      { dataset: { fileIndex: "450" }, getBoundingClientRect: () => ({ top: 500, bottom: 540 }) },
      { dataset: { fileIndex: "501" }, getBoundingClientRect: () => ({ top: 120, bottom: 160 }) },
      { dataset: { fileIndex: "502" }, getBoundingClientRect: () => ({ top: 405, bottom: 430 }) },
    ]);

    expect(runInContext("visibleDirectoryAnchor().index", page.context)).toBe(501);
    expect(runInContext("visibleDirectoryAnchor().offset", page.context)).toBe(20);
  });

  it("顶部占位区和底部占位区都按滚动位置估算目标页", () => {
    const page = createPage();
    page.setElements([
      { dataset: { fileIndex: "400" }, getBoundingClientRect: () => ({ top: 500, bottom: 540 }) },
    ]);
    page.container.scrollTop = 50 * 124;
    runInContext("saveCurrentDirectoryPosition()", page.context);
    expect(runInContext("currentDirectoryState().centerPage", page.context)).toBe(4);

    page.setElements([
      { dataset: { fileIndex: "650" }, getBoundingClientRect: () => ({ top: -40, bottom: 0 }) },
    ]);
    page.container.scrollTop = 250 * 124;
    runInContext("saveCurrentDirectoryPosition()", page.context);
    expect(runInContext("currentDirectoryState().centerPage", page.context)).toBe(20);
  });

  it("加载期间继续拖动时，在当前请求完成后加载最终位置窗口", async () => {
    vi.useFakeTimers();
    let resolveInitialPage!: (response: PageResponse) => void;
    const api = vi.fn((url: string): Promise<PageResponse> => {
      const offset = Number(new URLSearchParams(url.slice(1)).get("offset"));
      if (offset === 650) {
        return new Promise(resolve => { resolveInitialPage = resolve; });
      }
      return Promise.resolve(pageResponse(offset));
    });
    const page = createPage(api);
    page.setElements([
      { dataset: { fileIndex: "400" }, getBoundingClientRect: () => ({ top: 500, bottom: 540 }) },
    ]);

    const loading = runInContext(
      "loadDirectoryWindow(11, { restore: true })",
      page.context,
    ) as Promise<boolean>;
    page.container.scrollTop = 50 * 124;
    runInContext("handleInfiniteScroll()", page.context);

    expect(runInContext("currentDirectoryState().centerPage", page.context)).toBe(4);
    expect(api).toHaveBeenCalledOnce();

    resolveInitialPage(pageResponse(650));
    await loading;
    page.flushAnimationFrames();
    await vi.advanceTimersByTimeAsync(120);

    expect(api.mock.calls.map(([url]) => Number(new URLSearchParams(url.slice(1)).get("offset"))))
      .toContain(200);
  });
});
