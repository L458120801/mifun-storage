import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

const html = readFileSync(new URL("../web/index.html", import.meta.url), "utf8");
const script = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].at(-1)![1]!;

type TestElement = {
  value: string;
  innerText: string;
  innerHTML: string;
  style: Record<string, string>;
  disabled: boolean;
  title: string;
  hidden: boolean;
  dataset: Record<string, string>;
  valueAsNumber: number;
  clientWidth: number;
  scrollTop: number;
  classList: {
    add: ReturnType<typeof vi.fn>;
    remove: ReturnType<typeof vi.fn>;
    toggle: ReturnType<typeof vi.fn>;
    contains: (token: string) => boolean;
  };
  setAttribute: ReturnType<typeof vi.fn>;
  getAttribute: (name: string) => string | null;
  stepUp: ReturnType<typeof vi.fn>;
  stepDown: ReturnType<typeof vi.fn>;
  focus: ReturnType<typeof vi.fn>;
  blur: ReturnType<typeof vi.fn>;
  select: ReturnType<typeof vi.fn>;
  getBoundingClientRect: () => { left: number; right: number; top: number; bottom: number };
  contains: () => boolean;
};

function createPage(
  apiRequest = vi.fn(),
  savedScale?: string,
  viewportWidth = 1280,
  savedView?: string,
  savedDirectory?: { storageLocationId: string; folderId: string | null },
  navigationType = "reload"
) {
  const elements = new Map<string, TestElement>();
  const storage = new Map<string, string>();
  const session = new Map<string, string>();
  const historyEntries: Array<Record<string, unknown> | null> = [null];
  let historyIndex = 0;
  let context: ReturnType<typeof createContext>;
  if (savedScale !== undefined) storage.set("tgfs-grid-preview-scale", savedScale);
  if (savedView !== undefined) storage.set("tgfs-current-view", savedView);
  if (savedDirectory !== undefined) session.set("tgfs-current-directory", JSON.stringify(savedDirectory));
  const localStorage = {
    getItem: (key: string) => storage.get(key) || null,
    setItem: (key: string, value: string) => storage.set(key, value)
  };
  const sessionStorage = {
    getItem: (key: string) => session.get(key) || null,
    setItem: (key: string, value: string) => session.set(key, value),
    removeItem: (key: string) => session.delete(key)
  };
  const element = (id: string) => {
    if (!elements.has(id)) {
      const attributes = new Map<string, string>();
      const classes = new Set<string>();
      elements.set(id, {
        value: "",
        innerText: "",
        innerHTML: "",
        style: {},
        disabled: false,
        title: "",
        hidden: false,
        dataset: {},
        valueAsNumber: 1,
        clientWidth: 1000,
        scrollTop: 0,
        classList: {
          add: vi.fn((...tokens: string[]) => tokens.forEach(token => classes.add(token))),
          remove: vi.fn((...tokens: string[]) => tokens.forEach(token => classes.delete(token))),
          toggle: vi.fn((token: string, force?: boolean) => {
            if (force ?? !classes.has(token)) classes.add(token);
            else classes.delete(token);
            return classes.has(token);
          }),
          contains: vi.fn((token: string) => classes.has(token))
        },
        setAttribute: vi.fn((name: string, value: string) => attributes.set(name, value)),
        getAttribute: name => attributes.get(name) || null,
        stepUp: vi.fn(),
        stepDown: vi.fn(),
        focus: vi.fn(),
        blur: vi.fn(),
        select: vi.fn(),
        getBoundingClientRect: () => ({ left: 0, right: 500, top: 0, bottom: 40 }),
        contains: () => false
      });
    }
    return elements.get(id)!;
  };
  const history = {
    get state() {
      return historyEntries[historyIndex];
    },
    pushState: vi.fn((state: Record<string, unknown>) => {
      historyEntries.splice(historyIndex + 1);
      historyEntries.push(state);
      historyIndex++;
    }),
    back: vi.fn(() => {
      if (historyIndex === 0) return;
      historyIndex--;
      runInContext("handleMobileBackLayerPopstate({ state: history.state })", context);
    }),
    forward: vi.fn(() => {
      if (historyIndex >= historyEntries.length - 1) return;
      historyIndex++;
      runInContext("handleMobileBackLayerPopstate({ state: history.state })", context);
    })
  };
  context = createContext({
    window: {
      location: { pathname: "/" },
      matchMedia: (query: string) => ({
        matches: query === "(max-width: 639px)"
          ? viewportWidth <= 639
          : query === "(min-width: 1024px)"
            ? viewportWidth >= 1024
            : query === "(min-width: 640px)"
              ? viewportWidth >= 640
              : false
      }),
      addEventListener: vi.fn()
    },
    document: {
      documentElement: { dataset: { theme: "dark" } },
      getElementById: element,
      addEventListener: vi.fn()
    },
    URLSearchParams,
    performance: { getEntriesByType: () => [{ type: navigationType }] },
    localStorage,
    sessionStorage,
    history,
    requestAnimationFrame: (callback: () => void) => callback(),
    setTimeout,
    clearTimeout,
    mockApiRequest: apiRequest
  });
  runInContext(script, context);
  runInContext("apiRequest = mockApiRequest", context);
  return { context, element, storage, session, history };
}

describe("资源管理器导航栏", () => {
  it("手机返回键先关闭最上层，再关闭底层界面", () => {
    const page = createPage(vi.fn(), undefined, 375);
    runInContext(`
      previewLayerOpen = true;
      previewSheetOpen = true;
      openMobileBackLayer('image-preview',
        () => { previewLayerOpen = false; },
        () => previewLayerOpen);
      openMobileBackLayer('image-preview-action-sheet',
        () => { previewSheetOpen = false; },
        () => previewSheetOpen);
    `, page.context);

    page.history.back();
    expect(runInContext("previewSheetOpen", page.context)).toBe(false);
    expect(runInContext("previewLayerOpen", page.context)).toBe(true);
    expect(page.history.state).toMatchObject({ __mifunMobileBackGuard: true });

    page.history.back();
    expect(runInContext("previewLayerOpen", page.context)).toBe(false);
    expect(page.history.state).toBeNull();
  });

  it("管理员登录弹窗消费手机返回键，不离开当前页面", () => {
    const page = createPage(vi.fn(), undefined, 375);
    runInContext("openAdminDialog()", page.context);
    expect(page.history.pushState).toHaveBeenCalledOnce();

    page.history.back();

    expect(page.element("admin-dialog").classList.contains("hidden")).toBe(true);
    expect(page.history.state).toBeNull();
  });

  it("桌面打开的管理员弹窗切到手机后补上返回拦截", () => {
    const page = createPage();
    runInContext("openAdminDialog()", page.context);
    expect(page.history.pushState).not.toHaveBeenCalled();

    runInContext(`
      hasViewPreference = true;
      mobileViewQuery.matches = true;
      handleResponsiveViewChange({ matches: true });
    `, page.context);
    expect(page.history.pushState).toHaveBeenCalledOnce();

    page.history.back();

    expect(page.element("admin-dialog").classList.contains("hidden")).toBe(true);
    expect(page.history.state).toBeNull();
  });

  it("桌面已打开的多层界面切到手机后仍按后进先关", () => {
    const page = createPage();
    runInContext(`
      firstLayerOpen = true;
      secondLayerOpen = true;
      openMobileBackLayer('context-menu',
        () => { firstLayerOpen = false; },
        () => firstLayerOpen);
      openMobileBackLayer('public-link-dialog',
        () => { secondLayerOpen = false; },
        () => secondLayerOpen);
      hasViewPreference = true;
      mobileViewQuery.matches = true;
      handleResponsiveViewChange({ matches: true });
    `, page.context);
    expect(page.history.pushState).toHaveBeenCalledOnce();

    page.history.back();
    expect(runInContext("secondLayerOpen", page.context)).toBe(false);
    expect(runInContext("firstLayerOpen", page.context)).toBe(true);
    expect(page.history.pushState).toHaveBeenCalledTimes(2);

    page.history.back();
    expect(runInContext("firstLayerOpen", page.context)).toBe(false);
    expect(page.history.state).toBeNull();
  });

  it("桌面打开并关闭弹窗不新增浏览器历史状态", () => {
    const page = createPage();
    runInContext("openAdminDialog(); closeAdminDialog()", page.context);

    expect(page.history.pushState).not.toHaveBeenCalled();
    expect(page.history.back).not.toHaveBeenCalled();
  });

  it("关闭最后一个弹窗后保留空闲返回边界，前进恢复时不关闭弹层", () => {
    const page = createPage(vi.fn(), undefined, 375);
    runInContext("openAdminDialog(); closeAdminDialog()", page.context);
    expect(page.element("admin-dialog").classList.contains("hidden")).toBe(true);
    expect(page.history.state).toMatchObject({ __mifunMobileBackGuard: true });
    expect(page.history.back).not.toHaveBeenCalled();

    page.history.back();
    expect(page.history.state).toBeNull();
    expect(runInContext("mobileBackGuardActive", page.context)).toBe(false);

    page.history.forward();
    expect(page.history.state).toMatchObject({ __mifunMobileBackGuard: true });
    expect(runInContext("mobileBackGuardActive", page.context)).toBe(true);
    expect(page.element("admin-dialog").classList.contains("hidden")).toBe(true);
    expect(runInContext("mobileBackLayers.length", page.context)).toBe(0);
  });

  it("关闭最后一个弹窗后立即重新打开，返回只关闭新弹窗", () => {
    const page = createPage(vi.fn(), undefined, 375);
    runInContext("openAdminDialog(); closeAdminDialog(); openAdminDialog()", page.context);

    expect(page.history.pushState).toHaveBeenCalledOnce();
    expect(page.history.back).not.toHaveBeenCalled();
    expect(page.element("admin-dialog").classList.contains("hidden")).toBe(false);

    page.history.back();

    expect(page.element("admin-dialog").classList.contains("hidden")).toBe(true);
    expect(page.history.state).toBeNull();
  });

  it("正在验证管理员身份时保留弹窗并继续拦截返回", () => {
    const page = createPage(vi.fn(), undefined, 375);
    runInContext("openAdminDialog(); adminAuthenticating = true", page.context);

    page.history.back();

    expect(page.element("admin-dialog").classList.contains("hidden")).toBe(false);
    expect(page.history.pushState).toHaveBeenCalledTimes(2);
    runInContext("adminAuthenticating = false", page.context);
    page.history.back();
    expect(page.element("admin-dialog").classList.contains("hidden")).toBe(true);
  });

  it("移除博客图标并将 GitHub 图标指向指定仓库", () => {
    expect(html).not.toContain('title="访问 kuraa.cc 博客"');
    expect(html).toContain('href="https://github.com/L458120801/mifun-storage"');
    expect(html).not.toContain('href="https://github.com/AndySkaura/mifun-storage"');
  });

  it("主窗口填满可用视口，桌面留白而手机保持全屏", () => {
    expect(html).not.toContain('id="site-title"');
    expect(html).toMatch(/#app-window\s*\{[\s\S]*?flex:\s*1 1 auto;[\s\S]*?width:\s*100%;[\s\S]*?max-width:\s*none;[\s\S]*?max-height:\s*none;[\s\S]*?aspect-ratio:\s*auto;/);
    expect(html).not.toContain("aspect-ratio: 16 / 10;");
    expect(html).not.toContain("width: min(80vw, 128dvh);");
    expect(html).toContain("p-3 sm:p-6");
    expect(html).toMatch(/@media \(max-width: 639px\)[\s\S]*?padding:\s*0 !important;/);
  });

  it("固定网格/列表按钮尺寸，并将导航控件放在独立导航栏", () => {
    expect(html).toMatch(/#view-switcher > button[\s\S]*?flex: 0 0 56px[\s\S]*?width: 56px[\s\S]*?height: 32px/);
    const toolbar = html.slice(html.indexOf('<div id="app-toolbar"'), html.indexOf("<!-- 面包屑导航 -->"));
    expect(toolbar).not.toContain('id="btn-back"');
    expect(toolbar).not.toContain('id="search-input"');
    expect(html).toContain('id="navigation-buttons"');
    expect(html).toContain('id="address-shell"');
    expect(html).toContain('id="search-box"');
  });

  it("保存用户选定的网格/列表模式并优先于手机自动布局", () => {
    const page = createPage(vi.fn(), undefined, 375, "list");
    expect(runInContext("currentView", page.context)).toBe("list");
    expect(runInContext("hasViewPreference", page.context)).toBe(true);

    runInContext(`
      renderContent = () => {};
      switchView('grid', true);
      handleResponsiveViewChange({ matches: true });
    `, page.context);
    expect(runInContext("currentView", page.context)).toBe("grid");
    expect(page.storage.get("tgfs-current-view")).toBe("grid");

    const firstVisit = createPage(vi.fn(), undefined, 375);
    expect(runInContext("currentView", firstVisit.context)).toBe("list");
    expect(runInContext("hasViewPreference", firstVisit.context)).toBe(false);
    expect(html).toContain("onclick=\"switchView('grid', true)\"");
    expect(html).toContain("onclick=\"switchView('list', true)\"");
  });

  it("在当前标签页会话中保存文件夹路由供刷新恢复", async () => {
    const page = createPage();
    runInContext(`
      currentStorageLocationId = '1';
      navigationHistory = [{ id: null, name: 'TGFS', storageLocationId: '1',
        path: [{ id: null, name: 'TGFS' }] }];
      historyIndex = 0;
      saveCurrentViewPosition = () => {};
      clearSearchState = () => {};
      renderSidebar = () => {};
      renderBreadcrumbs = () => {};
      loadFiles = async () => {};
    `, page.context);

    await runInContext(`navigateToFolderPath([
      { id: null, name: 'TGFS' }, { id: '10', name: '软件 (D:)' }
    ], '1')`, page.context);

    expect(JSON.parse(page.session.get("tgfs-current-directory")!)).toEqual({
      storageLocationId: "1",
      folderId: "10"
    });
    expect(createPage().session.has("tgfs-current-directory")).toBe(false);
  });

  it("刷新后按文件夹 ID 重建面包屑并恢复当前文件夹", async () => {
    const apiRequest = vi.fn(async (url: string) => ({
      data: url === "/20"
        ? { id: "20", name: "火狐下载", parentId: "10", storageLocationId: "1", type: "folder" }
        : { id: "10", name: "软件 (D:)", parentId: null, storageLocationId: "1", type: "folder" }
    }));
    const page = createPage(apiRequest, undefined, 1280, undefined, {
      storageLocationId: "1",
      folderId: "20"
    });
    runInContext(`
      currentStorageLocationId = '1';
      storageLocations = [{ id: '1', name: 'TGFS' }];
      navigationHistory = [{ id: null, name: 'TGFS', storageLocationId: '1',
        path: [{ id: null, name: 'TGFS' }] }];
      historyIndex = 0;
      ensureStorageUnlocked = async () => true;
    `, page.context);

    await runInContext("restoreSavedDirectory()", page.context);

    expect(runInContext("currentFolder().id", page.context)).toBe("20");
    expect(runInContext("currentFolderPath().map(item => item.name)", page.context)).toEqual([
      "TGFS",
      "软件 (D:)",
      "火狐下载"
    ]);
    expect(apiRequest).toHaveBeenCalledTimes(2);
  });

  it("普通新页面载入时不沿用会话中复制来的目录路径", async () => {
    const page = createPage(vi.fn(), undefined, 1280, undefined, {
      storageLocationId: "1",
      folderId: "20"
    }, "navigate");
    runInContext(`
      currentStorageLocationId = '1';
      storageLocations = [{ id: '1', name: 'TGFS' }];
      navigationHistory = [{ id: null, name: 'TGFS', storageLocationId: '1',
        path: [{ id: null, name: 'TGFS' }] }];
      historyIndex = 0;
    `, page.context);

    await runInContext("restoreSavedDirectory()", page.context);

    expect(runInContext("currentFolder().id", page.context)).toBeNull();
    expect(JSON.parse(page.session.get("tgfs-current-directory")!)).toEqual({
      storageLocationId: "1",
      folderId: null
    });
  });

  it("保存的存储位置或文件夹失效时回到默认目录", async () => {
    const page = createPage(vi.fn(async () => ({
      data: { id: "20", name: "已删除", parentId: null, storageLocationId: "1", type: "file" }
    })), undefined, 1280, undefined, {
      storageLocationId: "1",
      folderId: "20"
    });
    runInContext(`
      currentStorageLocationId = '1';
      storageLocations = [{ id: '1', name: 'TGFS' }];
      navigationHistory = [{ id: null, name: 'TGFS', storageLocationId: '1',
        path: [{ id: null, name: 'TGFS' }] }];
      historyIndex = 0;
      ensureStorageUnlocked = async () => true;
    `, page.context);

    await runInContext("restoreSavedDirectory()", page.context);

    expect(runInContext("currentFolder().id", page.context)).toBeNull();
    expect(JSON.parse(page.session.get("tgfs-current-directory")!)).toEqual({
      storageLocationId: "1",
      folderId: null
    });
  });

  it("手机工具栏和面包屑保持单行，搜索框展开时压缩路径栏", () => {
    expect(html).toMatch(/@media \(max-width: 639px\)[\s\S]*?#app-toolbar\s*\{[^}]*flex-wrap:\s*nowrap;[\s\S]*?overflow-x:\s*auto;/);
    expect(html).toMatch(/@media \(max-width: 639px\)[\s\S]*?#navigation-bar\s*\{[^}]*flex-wrap:\s*nowrap;/);
    expect(html).toMatch(/@media \(max-width: 639px\)[\s\S]*?#address-shell\s*\{[^}]*flex:\s*1 1 0;[\s\S]*?min-width:\s*0;/);
    expect(html).toMatch(/@media \(max-width: 639px\)[\s\S]*?#search-box\s*\{[^}]*flex:\s*0 0 36px;[\s\S]*?#search-box\[data-expanded="true"\]\s*\{[^}]*flex-basis:\s*192px;[\s\S]*?width:\s*192px;/);
    expect(html).toContain('id="search-toggle" type="button" aria-label="打开搜索框"');
    expect(html).toContain('id="search-submit" type="button" aria-label="搜索">搜</button>');
    expect(html).toMatch(/#search-toggle\s*\{[^}]*width:\s*36px;[\s\S]*?height:\s*36px;/);
    expect(html).toMatch(/#search-submit\s*\{[^}]*width:\s*32px;[\s\S]*?height:\s*32px;/);
    expect(html).toContain('#search-box:focus-within #search-submit');
    expect(html).not.toContain('oninput="handleSearch()"');
    expect(script).not.toContain('function handleSearch()');
  });

  it("搜索框按 Enter 提交，Esc 收起但保留草稿和当前结果", () => {
    const page = createPage(vi.fn(), undefined, 375);
    page.element("search-input").value = "  报告  ";
    runInContext(`
      submittedSearches = [];
      performGlobalSearch = query => submittedSearches.push(query);
      setSearchBoxExpanded(true);
      handleSearchKeydown({
        key: 'Enter',
        target: document.getElementById('search-input'),
        isComposing: false,
        preventDefault() {}
      });
    `, page.context);
    expect(runInContext("submittedSearches", page.context)).toEqual(["报告"]);
    expect(page.element("search-box").dataset.expanded).toBe("false");

    runInContext(`
      setSearchBoxExpanded(true);
      handleSearchKeydown({
        key: 'Enter',
        target: document.getElementById('search-input'),
        isComposing: true,
        preventDefault() {}
      });
    `, page.context);
    expect(runInContext("submittedSearches", page.context)).toEqual(["报告"]);
    expect(page.element("search-box").dataset.expanded).toBe("true");

    page.element("search-input").value = "草稿";
    runInContext(`
      searchQuery = '报告';
      setSearchBoxExpanded(true);
      handleSearchKeydown({ key: 'Escape', isComposing: false, preventDefault() {} });
    `, page.context);
    expect(page.element("search-box").dataset.expanded).toBe("false");
    expect(page.element("search-input").value).toBe("草稿");
    expect(runInContext("searchQuery", page.context)).toBe("报告");
  });

  it("空查询提交后恢复当前文件夹", () => {
    const page = createPage(vi.fn(), undefined, 375);
    runInContext(`
      searchQuery = '报告';
      fileReloads = 0;
      loadFiles = () => { fileReloads++; };
      submitSearch();
    `, page.context);
    expect(runInContext("searchQuery", page.context)).toBe("");
    expect(runInContext("fileReloads", page.context)).toBe(1);
    expect(page.element("search-input").value).toBe("");
  });

  it("将管理员、主题和统计图标按指定顺序放入无背景容器", () => {
    const toolbar = html.slice(html.indexOf('<div id="app-toolbar"'), html.indexOf("<!-- 面包屑导航 -->"));
    expect(toolbar).not.toContain('id="window-actions"');
    expect(toolbar).not.toContain('id="btn-delete"');
    expect(toolbar).not.toContain('id="btn-create-folder"');
    expect(toolbar).not.toContain('id="btn-upload"');
    const groupStart = toolbar.indexOf('<div id="toolbar-icon-group"');
    const groupEnd = toolbar.indexOf('</div>', groupStart);
    const iconGroup = toolbar.slice(groupStart, groupEnd);
    expect(iconGroup.indexOf('id="btn-admin-auth"')).toBeLessThan(iconGroup.indexOf('id="theme-toggle"'));
    expect(iconGroup.indexOf('id="theme-toggle"')).toBeLessThan(iconGroup.indexOf('id="statistics-link"'));
    expect(iconGroup.indexOf('id="statistics-link"')).toBeLessThan(toolbar.indexOf('id="preview-scale-control"'));
    expect(iconGroup).toContain('class="flex items-center gap-1"');
    expect(iconGroup).not.toContain('rounded-2xl');
    expect(iconGroup).not.toContain('bg-slate-900/60');
    expect(iconGroup).not.toContain('shadow-lg');
    expect(iconGroup).not.toContain('border-white/10');
    expect(html).toContain('.toolbar-icon-button');
    expect(html).toContain('border: 0;');
    expect(html).toContain('data-menu-action="delete"');
    expect(html).toContain('data-menu-action="create-folder"');
    expect(html).toContain('data-menu-action="upload"');
    expect(script).not.toContain("getElementById('btn-delete')");
    expect(script).not.toContain("getElementById('btn-create-folder')");
    expect(script).not.toContain("getElementById('btn-upload')");
  });

  it("右键菜单仍可触发删除、新建文件夹和上传", () => {
    const page = createPage();
    runInContext(`
      hideContextMenu = () => {};
      deleteSelected = () => actionCalls.push('delete');
      createFolder = () => actionCalls.push('create-folder');
      openUploadPicker = () => actionCalls.push('upload');
      actionCalls = [];
      handleMenuAction('delete');
      handleMenuAction('create-folder');
      handleMenuAction('upload');
    `, page.context);
    expect(runInContext("actionCalls", page.context)).toEqual([
      "delete",
      "create-folder",
      "upload"
    ]);
  });

  it("桌面侧边栏缩窄四分之一，小屏仍保持全宽", () => {
    expect(html).toMatch(/#app-sidebar\s*\{\s*width:\s*9\.75rem;/);
    expect(html).toMatch(/@media \(max-width: 639px\)[\s\S]*?#app-sidebar\s*\{\s*width:\s*100%/);
    expect(html).not.toContain('class="w-52');
  });

  it("主题按钮只显示按当前主题切换的月亮或太阳 SVG", () => {
    expect(html).toContain('id="theme-icon-moon"');
    expect(html).toContain('id="theme-icon-sun"');
    expect(html).not.toContain('id="theme-label"');
    const page = createPage();
    runInContext("applyTheme('light')", page.context);
    expect(page.element("theme-icon-moon").classList.toggle).toHaveBeenLastCalledWith("hidden", false);
    expect(page.element("theme-icon-sun").classList.toggle).toHaveBeenLastCalledWith("hidden", true);
    expect(page.element("theme-toggle").title).toBe("切换到暗色主题");
    expect(page.element("theme-toggle").setAttribute).toHaveBeenCalledWith("aria-label", "切换到暗色主题");

    runInContext("applyTheme('dark')", page.context);
    expect(page.element("theme-icon-moon").classList.toggle).toHaveBeenLastCalledWith("hidden", true);
    expect(page.element("theme-icon-sun").classList.toggle).toHaveBeenLastCalledWith("hidden", false);
    expect(page.element("theme-toggle").title).toBe("切换到亮色主题");
  });

  it("三个入口的图标均为 20px，并按管理员状态切换用户/退出图标", () => {
    for (const id of ["statistics-icon", "theme-icon-moon", "theme-icon-sun", "admin-icon-user", "admin-icon-logout"]) {
      expect(html).toMatch(new RegExp(`<svg id="${id}"[^>]*width="20" height="20"`));
    }
    const page = createPage();
    runInContext("adminRequired = true; adminToken = ''; updateAdminUi()", page.context);
    expect(page.element("btn-admin-auth").title).toBe("管理员登录");
    expect(page.element("btn-admin-auth").classList.toggle).toHaveBeenLastCalledWith("hidden", false);
    expect(page.element("admin-icon-user").classList.toggle).toHaveBeenLastCalledWith("hidden", false);
    expect(page.element("admin-icon-logout").classList.toggle).toHaveBeenLastCalledWith("hidden", true);

    runInContext("adminToken = 'token'; updateAdminUi()", page.context);
    expect(page.element("btn-admin-auth").title).toBe("退出管理员模式");
    expect(page.element("admin-icon-user").classList.toggle).toHaveBeenLastCalledWith("hidden", true);
    expect(page.element("admin-icon-logout").classList.toggle).toHaveBeenLastCalledWith("hidden", false);
  });

  it("使用只显示当前倍率的按钮作为滑块面板入口", () => {
    expect(html).toContain('id="preview-scale-input" type="range" min="1" max="5" step="0.2" value="2"');
    const controlStart = html.indexOf('<div id="preview-scale-control"');
    const scaleControl = html.slice(controlStart, html.indexOf("</div>", controlStart));
    expect(scaleControl).toContain('id="preview-scale-toggle" type="button"');
    expect(scaleControl).not.toContain('id="preview-scale-icon"');
    expect(scaleControl).toMatch(/<button id="preview-scale-toggle"[^>]*>[\s\S]*?<output id="preview-scale-value"/);
    expect(scaleControl).toContain('id="preview-scale-value"');
    expect(html).toContain('id="preview-scale-panel" hidden');
    expect(html).toMatch(/#preview-scale-panel\s*\{[^}]*position:\s*absolute;[\s\S]*?z-index:\s*3;/);
    expect(html).toMatch(/#app-toolbar\s*\{[^}]*position:\s*relative;[^}]*z-index:\s*2;/);
    expect(html).toMatch(/#navigation-bar\s*\{[^}]*z-index:\s*1;/);
    expect(html.indexOf('id="preview-scale-control"')).toBeLessThan(
      html.indexOf('id="view-switcher"')
    );
    expect(html).toContain('@media (max-width: 639px)');
  });

  it("展开倍率面板时聚焦滑块，并同步 aria-expanded 和可见状态", () => {
    const page = createPage();
    runInContext("setPreviewScalePanelOpen(true)", page.context);
    expect(page.element("preview-scale-toggle").setAttribute)
      .toHaveBeenCalledWith("aria-expanded", "true");
    expect(page.element("preview-scale-panel").hidden).toBe(false);
    expect(page.element("preview-scale-input").focus).toHaveBeenCalledOnce();

    runInContext("setPreviewScalePanelOpen(false)", page.context);
    expect(page.element("preview-scale-toggle").setAttribute)
      .toHaveBeenLastCalledWith("aria-expanded", "false");
    expect(page.element("preview-scale-panel").hidden).toBe(true);
  });

  it("排序入口只显示无背景 SVG，并保留原生排序选项", () => {
    const controlStart = html.indexOf('<div id="sort-control"');
    const controlEnd = html.indexOf("</div>", controlStart);
    const sortControl = html.slice(controlStart, controlEnd);
    expect(sortControl).toMatch(/<svg id="sort-icon"[^>]*width="20" height="20"/);
    expect(sortControl).toContain('id="sort-select" aria-label="排序方式" onchange="handleSortChange()"');
    expect(sortControl.match(/<option value=/g)).toHaveLength(6);
    expect(html).toMatch(/#sort-control\s*\{[^}]*background:\s*transparent;/);
    expect(html).toMatch(/#sort-select\s*\{[^}]*opacity:\s*0;/);
  });

  it("从本地恢复倍率并在拖动时保存", () => {
    expect(runInContext("gridPreviewScale", createPage().context)).toBe(2);
    expect(runInContext("readGridPreviewScale()", createPage(vi.fn(), "1").context)).toBe(1);
    const page = createPage(vi.fn(), "2.6");
    expect(runInContext("gridPreviewScale", page.context)).toBe(2.6);
    runInContext("renderContent = () => {}; handleGridPreviewScaleInput({ currentTarget: { valueAsNumber: 4.8 } })", page.context);
    expect(page.storage.get("tgfs-grid-preview-scale")).toBe("4.8");
    expect(page.element("preview-scale-value").innerText).toBe("4.8×");
    expect(runInContext("readGridPreviewScale()", createPage(vi.fn(), "8").context)).toBe(5);
  });

  it("鼠标滚轮按 0.2× 调整倍率并保存设置", () => {
    const page = createPage();
    const input = page.element("preview-scale-input");
    runInContext("gridPreviewScale = 2; renderContent = () => {}; wheelPrevented = false", page.context);
    input.valueAsNumber = 2;
    input.stepUp.mockImplementation(() => { input.valueAsNumber += 0.2; });
    input.stepDown.mockImplementation(() => { input.valueAsNumber -= 0.2; });

    runInContext(`handleGridPreviewScaleWheel({
      deltaY: -1,
      currentTarget: document.getElementById('preview-scale-input'),
      preventDefault() { wheelPrevented = true; }
    })`, page.context);
    expect(runInContext("gridPreviewScale", page.context)).toBe(2.2);
    expect(runInContext("wheelPrevented", page.context)).toBe(true);
    expect(page.storage.get("tgfs-grid-preview-scale")).toBe("2.2");

    runInContext(`handleGridPreviewScaleWheel({
      deltaY: 1,
      currentTarget: document.getElementById('preview-scale-input'),
      preventDefault() {}
    })`, page.context);
    expect(runInContext("gridPreviewScale", page.context)).toBe(2);
  });

  it("放大时按可用宽度减少网格列数并扩展虚拟行高", () => {
    const page = createPage();
    const contentArea = page.element("content-area");
    expect(runInContext("directoryGridColumns()", page.context)).toBe(7);
    runInContext("gridPreviewScale = 5", page.context);
    expect(runInContext("directoryGridColumns()", page.context)).toBe(3);
    expect(runInContext("gridCardHeight()", page.context)).toBe(336);

    contentArea.clientWidth = 400;
    runInContext(`
      currentView = 'grid';
      files = Array.from({ length: 50 }, (_, index) => ({ _directoryIndex: index }));
      totalItems = 1000;
    `, page.context);
    expect(runInContext("directoryGridColumns()", page.context)).toBe(1);
    expect(runInContext("directorySpacerMetrics().bottom", page.context)).toBe(950 * 348);
  });

  it("小屏仍可切换到网格，列表紧凑图标尺寸不随倍率改变", () => {
    const page = createPage(vi.fn(), undefined, 375);
    runInContext("renderContent = () => {}; switchView('grid')", page.context);
    expect(runInContext("currentView", page.context)).toBe("grid");
    runInContext("gridPreviewScale = 5", page.context);
    const listIcon = runInContext(`renderFileVisual({
      type: 'file', iconType: 'image', hasThumbnail: true, id: '1', name: 'image.png'
    }, true)`, page.context) as string;
    expect(listIcon).toContain("h-6 w-6");
  });

  it("地址栏复用搜索框的主题表面和可读文字色", () => {
    expect(html).toMatch(/<div id="address-shell" class="[^\"]*rounded-lg[^\"]*border-white\/10[^\"]*bg-black\/20/);
    expect(html).toContain("#address-shell:focus-within");
    expect(html).toContain('html[data-theme="light"] #address-shell:focus-within');
    expect(html).toContain("address-segment-name text-slate-200");
    expect(html).toContain('class="text-slate-100 placeholder-slate-500"');
  });

  it("按存储位置和父级路径解析地址栏文本", async () => {
    const apiRequest = vi.fn(async (url: string) => {
      const params = new URLSearchParams(url.slice(1));
      const parentId = params.get("parentId");
      const data = parentId === "10"
        ? [{ id: "20", name: "火狐下载", type: "folder" }]
        : [{ id: "10", name: "软件 (D:)", type: "folder" }];
      return { data, pagination: { offset: 0, hasMore: false } };
    });
    const page = createPage(apiRequest);
    runInContext(`
      storageLocations = [{ id: '1', name: 'TGFS' }];
      ensureStorageUnlocked = async () => true;
    `, page.context);
    runInContext(`address = ${JSON.stringify("TGFS\\软件 (D:)\\火狐下载")}`, page.context);

    const destination = await runInContext("resolveAddressPath(address)", page.context) as {
      storageLocationId: string;
      path: Array<{ id: string | null; name: string }>;
    };

    expect(destination).toEqual({
      storageLocationId: "1",
      path: [
        { id: null, name: "TGFS" },
        { id: "10", name: "软件 (D:)" },
        { id: "20", name: "火狐下载" }
      ]
    });
    expect(apiRequest).toHaveBeenCalledTimes(2);
  });

  it("对同级重名文件夹拒绝含糊路径", async () => {
    const page = createPage(vi.fn(async () => ({
      data: [
        { id: "10", name: "重复", type: "folder" },
        { id: "11", name: "重复", type: "folder" }
      ],
      pagination: { offset: 0, hasMore: false }
    })));
    runInContext(`
      storageLocations = [{ id: '1', name: 'TGFS' }];
      ensureStorageUnlocked = async () => true;
    `, page.context);
    runInContext(`address = ${JSON.stringify("TGFS\\重复")}`, page.context);

    await expect(runInContext("resolveAddressPath(address)", page.context))
      .rejects.toThrow("存在同名文件夹");
  });

  it("从搜索结果中的文件夹还原实际父级路径", async () => {
    const apiRequest = vi.fn(async (url: string) => {
      const parents: Record<string, { id: string; name: string; parentId: string | null }> = {
        "/20": { id: "20", name: "火狐下载", parentId: "10" },
        "/10": { id: "10", name: "软件 (D:)", parentId: null }
      };
      return { data: parents[url] };
    });
    const page = createPage(apiRequest);
    runInContext(`
      storageLocations = [{ id: '1', name: 'TGFS' }];
      currentStorageLocationId = '1';
      navigationHistory = [{ id: null, name: 'TGFS', storageLocationId: '1',
        path: [{ id: null, name: 'TGFS' }] }];
    `, page.context);

    const path = await runInContext(`folderPathFor({
      id: '30', name: '扩展', type: 'folder', storageLocationId: '1', parentId: '20'
    })`, page.context);

    expect(path).toEqual([
      { id: null, name: "TGFS" },
      { id: "10", name: "软件 (D:)" },
      { id: "20", name: "火狐下载" },
      { id: "30", name: "扩展" }
    ]);
    expect(apiRequest).toHaveBeenCalledTimes(2);
  });

  it("在面包屑中展示父级层次并从下拉菜单跳转子文件夹", async () => {
    const apiRequest = vi.fn(async (url: string) => {
      const offset = new URLSearchParams(url.slice(1)).get("offset");
      return offset === "0"
        ? {
            data: [{ id: "30", name: "新目录", type: "folder" }],
            pagination: { offset: 0, hasMore: true }
          }
        : {
            data: [{ id: "31", name: "下一页目录", type: "folder" }],
            pagination: { offset: 1, hasMore: false }
          };
    });
    const page = createPage(apiRequest);
    runInContext(`
      storageLocations = [{ id: '1', name: 'TGFS' }];
      currentStorageLocationId = '1';
      navigationHistory = [{ id: '20', name: '火狐下载', storageLocationId: '1',
        path: [{ id: null, name: 'TGFS' }, { id: '10', name: '软件 (D:)' },
          { id: '20', name: '火狐下载' }] }];
      historyIndex = 0;
      renderSidebar = () => {};
      loadFiles = async () => {};
      saveCurrentViewPosition = () => {};
      clearSearchState = () => {};
      updateNavigationButtons = () => {};
    `, page.context);

    runInContext("renderBreadcrumbs()", page.context);
    expect(page.element("address-path").innerHTML).toContain("软件 (D:)");
    expect(page.element("address-path").innerHTML).toContain("火狐下载");

    runInContext(`toggleBreadcrumbChildren(1, {
      getBoundingClientRect: () => ({ left: 120 })
    }, { stopPropagation() {} })`, page.context);
    await new Promise(resolve => setImmediate(resolve));
    expect(runInContext("breadcrumbMenuState.folders[0].id", page.context)).toBe("30");
    await runInContext("loadNextBreadcrumbFolders()", page.context);
    expect(runInContext("breadcrumbMenuState.folders[1].id", page.context)).toBe("31");
    await runInContext("navigateToBreadcrumbFolder(0)", page.context);
    await new Promise(resolve => setImmediate(resolve));
    expect(runInContext("currentFolder().path.at(-1).name", page.context)).toBe("新目录");
  });

  it("后退和前进恢复历史目录", async () => {
    const page = createPage();
    runInContext(`
      currentStorageLocationId = '1';
      navigationHistory = [
        { id: null, name: 'TGFS', storageLocationId: '1', path: [{ id: null, name: 'TGFS' }] },
        { id: '10', name: '软件 (D:)', storageLocationId: '1',
          path: [{ id: null, name: 'TGFS' }, { id: '10', name: '软件 (D:)' }] }
      ];
      historyIndex = 1;
      ensureStorageUnlocked = async () => true;
      renderSidebar = () => {};
      loadFiles = async () => {};
      saveCurrentViewPosition = () => {};
      updateNavigationButtons = () => {};
    `, page.context);

    await runInContext("navigateBack()", page.context);
    expect(runInContext("currentFolder().id", page.context)).toBeNull();
    await runInContext("navigateForward()", page.context);
    expect(runInContext("currentFolder().id", page.context)).toBe("10");
  });
});
