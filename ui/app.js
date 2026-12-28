(() => {
  const token = document.body?.dataset?.magpieRemoteToken || window.__MAGPIE_REMOTE_TUNNEL_TOKEN__ || "";
  const serviceBase = new URL(".", window.location.href);
  const serviceParams = typeof URLSearchParams === "function" ? new URLSearchParams(window.location.search) : null;
  const returnPage = serviceParams?.get("_magpie_page") || "";
  const retryCount = Number(serviceParams?.get("_magpie_retry") || 0);
  const maxRecoveryAttempts = 12;
  const headers = { "x-magpie-remote-token": token };
  const phase = document.getElementById("phase");
  const models = document.getElementById("models");
  const url = document.getElementById("url");
  const key = document.getElementById("key");
  const keyRow = document.getElementById("keyRow");
  const message = document.getElementById("message");
  const start = document.getElementById("start");
  const stop = document.getElementById("stop");
  const show = document.getElementById("show");
  const copy = document.getElementById("copy");
  const manualCopy = document.getElementById("manualCopy");
  const connectionText = document.getElementById("connectionText");
  const filterEnabled = document.getElementById("filterEnabled");
  const filterSummary = document.getElementById("filterSummary");
  const modelList = document.getElementById("modelList");
  const modelSearch = document.getElementById("modelSearch");
  const modelSource = document.getElementById("modelSource");
  const modelScope = document.getElementById("modelScope");
  const resultCount = document.getElementById("resultCount");
  const clearView = document.getElementById("clearView");
  const noModels = document.getElementById("noModels");
  const selectAll = document.getElementById("selectAll");
  const selectNone = document.getElementById("selectNone");
  const invert = document.getElementById("invert");
  const rangeHint = document.getElementById("rangeHint");
  const filterFeedback = document.getElementById("filterFeedback");
  const resetFilter = document.getElementById("resetFilter");
  const saveFilter = document.getElementById("saveFilter");
  let copying = false;
  let lastPhase = "";
  let modelRows = [];
  let visibleRows = [];
  let rangeStart = null;
  let savedFilter = null;
  let selectedDraft = new Set();
  let recoveryTimer = null;
  let catalogVersion = 0;
  let loadingModels = false;
  let savingFilter = false;
  let feedbackTimer;
  const feedback = document.getElementById("feedback");

  function applyTheme(mode, wall, values) {
    const root = document.documentElement;
    root.dataset.theme = mode;
    root.toggleAttribute("data-magpie-wall", wall);
    for (const name of ["bg", "fg", "muted", "line", "pane", "card", "accent", "accent-soft", "font", "code"]) {
      const value = values?.[name];
      const property = name === "font" || name === "code" ? "font-family" : "color";
      if (typeof value === "string" && CSS.supports(property, value)) {
        root.style.setProperty("--magpie-" + name, value);
      } else {
        root.style.removeProperty("--magpie-" + name);
      }
    }
  }

  function followMagpieTheme() {
    if (!document.documentElement) return;
    const initial = Object.fromEntries(new URLSearchParams(window.location.hash.slice(1)));
    if (initial.theme === "dark" || initial.theme === "light") {
      applyTheme(initial.theme, initial.wall === "1", initial);
    }
    const origin = parentOrigin();
    if (!origin) return;
    window.addEventListener("message", event => {
      if (event.source !== window.parent || event.origin !== origin ||
          event.data?.magpie !== 1 || event.data.event !== "theme") return;
      const theme = event.data.data;
      if (typeof theme?.dark === "boolean") {
        applyTheme(theme.dark ? "dark" : "light", !!theme.wall, theme.tokens);
      }
    });
  }

  function notify(text, success) {
    if (!feedback) return;
    clearTimeout(feedbackTimer);
    feedback.className = success ? "success" : "error";
    feedback.textContent = text;
    feedbackTimer = setTimeout(() => { feedback.textContent = ""; }, 5000);
  }

  const labels = {
    off: "未开启", starting: "启动中…", checking: "正在验证公网入口…",
    recovering: "正在恢复隧道…", unverified: "公网入口待确认", running: "运行中", stopping: "关闭中…", error: "启动失败",
  };

  function serviceURL(path) {
    return new URL(path.replace(/^\/+/, ""), serviceBase);
  }

  async function api(path, init = {}, retryWithFreshToken = true) {
    const response = await fetch(serviceURL(path), { ...init, headers: { ...headers, ...(init.headers || {}) } });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      if (response.status === 401 && retryWithFreshToken && await refreshToken()) {
        return api(path, init, false);
      }
      const error = new Error(body.error || "HTTP " + response.status);
      error.status = response.status;
      throw error;
    }
    return body;
  }

  async function refreshToken() {
    try {
      const response = await fetch(serviceBase, { cache: "no-store" });
      if (!response.ok) return false;
      const html = await response.text();
      const token = html.match(/data-magpie-remote-token="([^"]+)"/)?.[1];
      if (!token) return false;
      headers["x-magpie-remote-token"] = token;
      return true;
    } catch {
      return false;
    }
  }

  function render(state) {
    const current = state.phase || "off";
    if (recoveryTimer) {
      clearTimeout(recoveryTimer);
      recoveryTimer = null;
    }
    phase.textContent = labels[current] || current;
    phase.className = current;
    models.textContent = state.url && !state.catalogError ? state.modelCount + " 个" : "—";
    if (state.catalogVersion && state.catalogVersion !== catalogVersion && !state.catalogError &&
        !savingFilter && !loadingModels && !filterChanged()) {
      void loadModels();
    }
    const changedURL = url.textContent !== (state.url || "—");
    url.textContent = state.url || "—";
    start.disabled = current !== "off" && current !== "error";
    stop.disabled = current === "off" || current === "stopping" || current === "error";
    const hasConnection = current === "running" || current === "unverified";
    copy.disabled = !hasConnection;
    show.disabled = !hasConnection;
    if (!hasConnection || changedURL || (current === "running" && lastPhase !== current)) {
      hideConnection();
    }
    if (state.error) {
      message.className = "error";
      message.textContent = state.error;
    } else if (current === "running" && state.catalogError) {
      message.className = "error";
      message.textContent = "已连通公网，但本机模型清单暂时不可用，正在重试。";
    } else if (current === "running") {
      message.className = "success";
      message.textContent = "公网入口已连通，客户端可使用此 URL 和透传 Key。";
    } else if (current === "recovering") {
      message.className = "error";
      message.textContent = (state.routeError || "隧道暂时不可用") + "。插件正在自动恢复，请稍后再试，原地址和 Key 保持不变。";
    } else if (current === "checking" || current === "unverified") {
      const detail = state.routeError ? "（" + state.routeError + "）" : "";
      message.className = current === "checking" ? "muted" : "error";
      message.textContent = current === "checking"
        ? "短地址已注册，正在等待公网入口连通" + detail + "。"
        : "本机暂时无法验证公网入口" + detail + "。插件会继续检查，也可以关闭后重新开启。";
    } else if (current === "starting") {
      message.className = "muted";
      message.textContent = state.retryMessage || "正在检查本机网关并建立 Cloudflare Quick Tunnel…";
    } else if (current === "stopping") {
      message.className = "muted";
      message.textContent = "正在关闭远程入口…";
    } else {
      message.className = "muted";
      message.textContent = "新安装默认关闭。开启后，页面会显示远程客户端所需的 URL 和 Key。";
    }
    lastPhase = current;
  }

  function renderUnavailable() {
    phase.textContent = "控制服务不可用";
    phase.className = "unavailable";
    models.textContent = "—";
    url.textContent = "—";
    hideConnection();
    start.disabled = false;
    stop.disabled = true;
    show.disabled = true;
    copy.disabled = true;
    message.className = "error";
    message.textContent = "无法连接插件控制服务。请稍后重试，或重新打开插件页面。";
    lastPhase = "unavailable";
    scheduleRecovery();
  }

  function recoveryURL() {
    if (!returnPage || !Number.isInteger(retryCount) || retryCount >= maxRecoveryAttempts) return "";
    try {
      const page = new URL(returnPage);
      if (!["http:", "https:", "wails:"].includes(page.protocol) || page.username || page.password || !page.pathname.includes("/_magpie/plugin/")) return "";
      page.searchParams.set("_magpie_retry", String(retryCount + 1));
      return page.href;
    } catch {
      return "";
    }
  }

  function scheduleRecovery() {
    if (recoveryTimer) return;
    const target = recoveryURL();
    if (!target || typeof setTimeout !== "function") return;
    message.textContent = "控制服务已中断，正在重新唤醒插件宿主…";
    recoveryTimer = setTimeout(() => {
      recoveryTimer = null;
      try { window.location.replace(target); } catch {}
    }, 1500);
  }

  let statusRequest = 0;
  async function refresh() {
    const request = ++statusRequest;
    try {
      const state = await api("/api/status");
      if (request === statusRequest) render(state);
    } catch {
      if (request === statusRequest) renderUnavailable();
    }
  }

  function clearManualCopy() {
    connectionText.value = "";
    connectionText.hidden = true;
  }

  function hideConnection() {
    key.textContent = "";
    keyRow.classList.add("hidden");
    show.textContent = "显示 Key";
    manualCopy.hidden = true;
    clearManualCopy();
  }

  function connectionAvailable(requestedURL) {
    return !copy.disabled && requestedURL === url.textContent;
  }

  async function readConnection() {
    const requestedURL = url.textContent;
    const info = await api("/api/connection");
    if (!connectionAvailable(requestedURL) || !info.url || info.url !== requestedURL ||
        typeof info.key !== "string" || !info.key.trim()) {
      throw new Error("连接信息不可用");
    }
    return info;
  }

  async function connectionLines() {
    const info = await readConnection();
    return "URL=" + info.url + "\nAPI Key=" + info.key;
  }

  function connectionError(error) {
    notify(error.status === 409 ? "远程透传尚未就绪，请稍后再试。" : "读取连接信息失败，请稍后重试。", false);
  }

  function filterChanged() {
    if (!savedFilter) return false;
    if (filterEnabled.checked !== savedFilter.enabled) return true;
    return filterEnabled.checked && (selectedDraft.size !== savedFilter.modelIds.length ||
      savedFilter.modelIds.some(id => !selectedDraft.has(id)));
  }

  // Keep the select as the source of truth and as the fallback on older WebViews.
  function enhanceFilter(select) {
    if (typeof select.showPopover !== "function" || typeof ResizeObserver !== "function") return;
    const button = document.createElement("button");
    const caption = document.createElement("span");
    const menu = document.createElement("div");
    const label = select.getAttribute("aria-label");
    menu.id = select.id + "List";
    menu.className = "choice-menu";
    menu.popover = "auto";
    menu.setAttribute("role", "listbox");
    menu.setAttribute("aria-label", label);
    button.setAttribute("popovertarget", menu.id);
    button.setAttribute("popovertargetaction", "toggle");
    button.type = "button";
    button.className = "choice-button";
    button.setAttribute("role", "combobox");
    button.setAttribute("aria-label", label);
    button.setAttribute("aria-controls", menu.id);
    button.setAttribute("aria-expanded", "false");
    if ("popoverTargetElement" in button) button.popoverTargetElement = menu;
    button.append(caption);
    select.after(button, menu);
    select.hidden = true;

    let active = -1;
    let followActive = true;
    let prefix = "";
    let typedAt = 0;
    const open = () => menu.matches(":popover-open");

    function sync() {
      const option = select.selectedOptions[0];
      caption.textContent = option?.textContent || "";
      button.title = caption.textContent;
      button.disabled = select.disabled;
      button.classList.toggle("filtered", Boolean(select.value));
      if (open() && (select.disabled || option !== menuOption)) menu.hidePopover();
    }

    let menuOption;
    // Status and copy feedback can shift the filters without a window resize.
    const layoutObserver = new ResizeObserver(position);
    function position() {
      const rect = button.getBoundingClientRect();
      if (open() && (rect.bottom <= 0 || rect.top >= innerHeight)) {
        menu.hidePopover();
        return;
      }
      const width = Math.min(innerWidth - 16, Math.max(rect.width, select === modelSource ? 218 : 144));
      const below = innerHeight - rect.bottom - 14;
      const above = rect.top - 14;
      const flip = below < Math.min(300, select.options.length * 36 + 12) && above > below;
      menu.style.width = width + "px";
      menu.style.left = Math.max(8, Math.min(rect.left, innerWidth - width - 8)) + "px";
      menu.style.maxHeight = Math.max(0, Math.min(312, flip ? above : below)) + "px";
      menu.style.top = flip ? "auto" : rect.bottom + 6 + "px";
      menu.style.bottom = flip ? innerHeight - rect.top + 6 + "px" : "auto";
      if (open() && followActive) menu.children[active]?.scrollIntoView({ block: "nearest" });
    }

    // A status update must not undo a manual scroll through a long list.
    menu.addEventListener("scroll", () => {
      const row = menu.children[active];
      if (!row || !open()) return;
      followActive = row.offsetTop < menu.scrollTop + menu.clientHeight &&
        row.offsetTop + row.offsetHeight > menu.scrollTop;
    });

    function highlight(index) {
      menu.children[active]?.classList.remove("active");
      active = Math.max(0, Math.min(index, menu.children.length - 1));
      const row = menu.children[active];
      row.classList.add("active");
      button.setAttribute("aria-activedescendant", row.id);
      followActive = true;
      row.scrollIntoView({ block: "nearest" });
    }

    function choose(index) {
      menu.hidePopover();
      button.focus({ preventScroll: true });
      if (index === select.selectedIndex) return;
      select.selectedIndex = index;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    }

    menu.addEventListener("beforetoggle", event => {
      const opening = event.newState === "open";
      button.setAttribute("aria-expanded", String(opening));
      if (!opening) {
        button.removeAttribute("aria-activedescendant");
        layoutObserver.disconnect();
        window.removeEventListener("resize", position);
        window.removeEventListener("scroll", position);
        return;
      }
      button.focus({ preventScroll: true });
      menuOption = select.selectedOptions[0];
      prefix = "";
      active = select.selectedIndex;
      menu.replaceChildren();
      for (const option of select.options) {
        const row = document.createElement("div");
        row.id = menu.id + "-" + option.index;
        row.setAttribute("role", "option");
        row.setAttribute("aria-selected", String(option.selected));
        const name = document.createElement("span");
        name.textContent = option.textContent;
        row.append(name);
        if (option.dataset.count) {
          name.textContent = option.value === "/" ? "无前缀" : option.value;
          const count = document.createElement("span");
          count.className = "choice-count";
          count.textContent = option.dataset.count;
          row.append(count);
        }
        row.addEventListener("click", () => choose(option.index));
        menu.append(row);
      }
      position();
      for (const panel of document.querySelectorAll(".page-heading, .connection-panel, .filter-tools")) {
        layoutObserver.observe(panel);
      }
      window.addEventListener("resize", position);
      window.addEventListener("scroll", position);
      requestAnimationFrame(() => { if (open()) highlight(active); });
    });

    button.addEventListener("keydown", event => {
      if (event.isComposing) return;
      const key = event.key;
      if (key === "Tab") {
        if (open()) menu.hidePopover();
        return;
      }
      if (open() && (key === "Enter" || key === " ")) {
        event.preventDefault();
        event.stopPropagation();
        choose(active);
        return;
      }
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const step = { ArrowUp: -1, ArrowDown: 1, PageUp: -8, PageDown: 8 }[key];
      const typing = key.length === 1 && key !== " ";
      if (!step && key !== "Home" && key !== "End" && !typing) return;
      event.preventDefault();
      if (!open()) menu.showPopover();
      if (typing) {
        const now = performance.now();
        prefix = (now - typedAt > 650 ? "" : prefix) + key.toLowerCase();
        typedAt = now;
        const index = Array.from(select.options).findIndex(item => item.textContent.toLowerCase().startsWith(prefix));
        if (index >= 0) highlight(index);
      } else if (step) {
        highlight(active + step);
      } else {
        highlight(key === "Home" ? 0 : select.options.length - 1);
      }
    });
    sync();
    return sync;
  }

  const syncSource = enhanceFilter(modelSource);
  const syncScope = enhanceFilter(modelScope);

  function buildModelRows(models) {
    const sources = new Map();
    const rows = [];
    const ids = new Set();
    for (const { id, name } of models) {
      if (!id || ids.has(id)) continue;
      ids.add(id);
      const slash = id.indexOf("/");
      const source = slash > 0 ? id.slice(0, slash) : "/";
      sources.set(source, (sources.get(source) || 0) + 1);
      const label = document.createElement("label");
      label.className = "model-option";
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.value = id;
      const title = document.createElement("span");
      title.className = "model-name";
      title.textContent = name || id;
      const code = document.createElement("code");
      code.textContent = name && name !== id ? id : "";
      const provider = document.createElement("span");
      provider.className = "model-provider";
      provider.textContent = source === "/" ? "无前缀" : source;
      label.append(checkbox, title, code, provider);
      rows.push({ id, source, label, checkbox, search: (id + " " + (name || "")).toLowerCase() });
    }
    const previousSource = modelSource.value;
    modelSource.replaceChildren(new Option("全部来源", ""));
    for (const source of [...sources.keys()].sort()) {
      const title = source === "/" ? "无前缀" : source;
      const option = new Option(title + " (" + sources.get(source) + ")", source);
      if (syncSource) option.dataset.count = sources.get(source);
      modelSource.append(option);
    }
    if (sources.has(previousSource)) modelSource.value = previousSource;
    modelRows = rows;
    modelList.replaceChildren(noModels, ...rows.map(row => row.label));
  }

  // A search only changes the view. The draft always covers the whole catalog.
  function renderModels() {
    if (!savedFilter) return;
    const enabled = filterEnabled.checked;
    const source = modelSource.value;
    const scope = enabled ? modelScope.value : "";
    const terms = modelSearch.value.toLowerCase().split(/[,，、]/).map(term => term.trim()).filter(Boolean);
    const filtered = Boolean(terms.length || source || scope);
    clearView.hidden = !filtered;
    const disabled = !enabled || savingFilter;
    let checkedCount = 0;
    visibleRows = [];
    for (const row of modelRows) {
      const checked = !enabled || selectedDraft.has(row.id);
      const visible = (!source || source === row.source) &&
        (!scope || checked === (scope === "selected")) &&
        (!terms.length || terms.some(term => row.search.includes(term)));
      if (row.checkbox.checked !== checked) row.checkbox.checked = checked;
      if (row.checkbox.disabled !== disabled) row.checkbox.disabled = disabled;
      const hidden = !visible;
      if (row.label.hidden !== hidden) row.label.hidden = hidden;
      if (visible) {
        visibleRows.push(row);
        if (checked) checkedCount++;
      }
    }
    const count = visibleRows.length;
    noModels.hidden = count > 0;
    noModels.textContent = modelRows.length ? "没有匹配的模型，请调整搜索或筛选条件。" : "本机暂无可用模型。";
    resultCount.textContent = (filtered ? "当前结果 " : "共 ") + count + " 个" + (enabled ? " · 已选 " + checkedCount : "");
    selectAll.textContent = filtered ? "全选结果" : "全选";
    selectNone.textContent = filtered ? "取消选中结果" : "取消全选";
    invert.textContent = filtered ? "反选结果" : "反选";
    selectAll.disabled = disabled || count === checkedCount;
    selectNone.disabled = disabled || !checkedCount;
    invert.disabled = disabled || !count;
    filterEnabled.disabled = savingFilter;
    modelScope.disabled = disabled;
    syncSource?.();
    syncScope?.();
    rangeHint.hidden = disabled || Boolean(scope) || count < 2;
    const dirty = filterChanged();
    resetFilter.disabled = savingFilter || !dirty;
    saveFilter.disabled = savingFilter || !dirty;
    saveFilter.textContent = savingFilter ? "正在保存…" : "保存模型筛选";
    const summary = enabled ? "总计已选 " + selectedDraft.size + " / " + modelRows.length + " 个模型"
      : dirty ? "保存后将允许全部模型通过" : "允许全部模型通过";
    filterSummary.textContent = summary + (dirty ? " · 未保存" : "");
    if (enabled && !selectedDraft.size) filterSummary.textContent += dirty ? "，保存后将禁止所有模型" : "，已禁止所有模型";
    filterSummary.className = enabled && !selectedDraft.size ? "error" : "";
  }

  function resetDraft() {
    selectedDraft = new Set(savedFilter.enabled ? savedFilter.modelIds : modelRows.map(row => row.id));
    filterEnabled.checked = savedFilter.enabled;
    if (!savedFilter.enabled) modelScope.value = "";
    rangeStart = null;
    renderModels();
  }

  async function loadModels() {
    if (loadingModels) return;
    loadingModels = true;
    const baseline = savedFilter;
    try {
      const result = await api("/api/models");
      // A refresh may have started just before an edit or a save.
      if (savingFilter || savedFilter !== baseline || filterChanged()) return;
      catalogVersion = result.catalogVersion || 0;
      buildModelRows(result.models || []);
      const filter = result.filter || { enabled: false, modelIds: [] };
      const available = new Set(modelRows.map(row => row.id));
      savedFilter = { enabled: filter.enabled, modelIds: filter.modelIds.filter(id => available.has(id)) };
      resetDraft();
    } catch (error) {
      if (!savedFilter) {
        resultCount.textContent = "读取模型清单失败";
        noModels.hidden = false;
        noModels.textContent = error.message;
      }
    } finally {
      loadingModels = false;
    }
  }

  start.addEventListener("click", async () => {
    start.disabled = true;
    try { await api("/api/start", { method: "POST" }); }
    catch (error) { message.className = "error"; message.textContent = error.message; }
    await refresh();
  });

  function changeView() {
    rangeStart = null;
    modelList.scrollTop = 0;
    renderModels();
  }

  clearView.addEventListener("click", () => {
    modelSearch.value = "";
    modelSource.value = "";
    modelScope.value = "";
    changeView();
    modelSearch.focus();
  });
  modelSearch.addEventListener("input", changeView);
  modelSearch.addEventListener("paste", event => {
    // Single-line inputs strip newlines and would join pasted IDs together.
    const text = event.clipboardData?.getData("text/plain");
    if (!text || !/[\r\n\t]/.test(text)) return;
    event.preventDefault();
    const terms = text.split(/[\r\n\t]+/).map(term => term.trim()).filter(Boolean);
    modelSearch.setRangeText(terms.join(", "), modelSearch.selectionStart, modelSearch.selectionEnd, "end");
    changeView();
  });
  modelSource.addEventListener("change", changeView);
  modelScope.addEventListener("change", changeView);
  filterEnabled.addEventListener("change", () => {
    filterFeedback.textContent = "";
    modelScope.value = "";
    changeView();
  });
  resetFilter.addEventListener("click", () => {
    filterFeedback.textContent = "";
    resetDraft();
  });

  function selectRows(rows, checked) {
    for (const { id } of rows) {
      const select = checked === undefined ? !selectedDraft.has(id) : checked;
      if (select) selectedDraft.add(id);
      else selectedDraft.delete(id);
    }
    filterFeedback.textContent = "";
    rangeStart = null;
    renderModels();
  }

  selectAll.addEventListener("click", () => selectRows(visibleRows, true));
  selectNone.addEventListener("click", () => selectRows(visibleRows, false));
  invert.addEventListener("click", () => selectRows(visibleRows));
  modelList.addEventListener("click", event => {
    if (event.target.type !== "checkbox" || event.target.disabled) return;
    const index = visibleRows.findIndex(row => row.checkbox === event.target);
    if (index < 0) return;
    const anchor = event.shiftKey && rangeStart !== null ? rangeStart : index;
    const rows = visibleRows.slice(Math.min(anchor, index), Math.max(anchor, index) + 1);
    selectRows(rows, event.target.checked);
    if (!modelScope.value) {
      rangeStart = index;
    } else if (visibleRows.length) {
      // In the selected/unselected view the edited row just disappeared.
      visibleRows[Math.min(index, visibleRows.length - 1)].checkbox.focus({ preventScroll: true });
    } else {
      clearView.focus();
    }
  });

  document.getElementById("modelFilter").addEventListener("keydown", event => {
    if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey) || event.isComposing) return;
    event.preventDefault();
    saveFilter.click();
  });
  saveFilter.addEventListener("click", async () => {
    if (savingFilter || !filterChanged()) return;
    savingFilter = true;
    filterFeedback.textContent = "";
    renderModels();
    try {
      const modelIds = modelRows.filter(row => selectedDraft.has(row.id)).map(row => row.id);
      const result = await api("/api/filter", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: filterEnabled.checked, modelIds }),
      });
      const removed = result.filter.modelIds.length < selectedDraft.size;
      savedFilter = result.filter;
      resetDraft();
      filterFeedback.className = removed ? "error" : "success";
      filterFeedback.textContent = removed ? "已保存。部分模型已下线，已从选择中移除。" : "模型筛选已保存。";
    } catch (error) {
      filterFeedback.className = "error";
      filterFeedback.textContent = "保存失败，已保留本次选择。" + error.message;
    } finally {
      savingFilter = false;
      renderModels();
    }
    await refresh();
  });

  stop.addEventListener("click", async () => {
    stop.disabled = true;
    try { await api("/api/stop", { method: "POST" }); }
    catch (error) { message.className = "error"; message.textContent = error.message; }
    await refresh();
  });

  show.addEventListener("click", async () => {
    if (!keyRow.classList.contains("hidden")) {
      hideConnection();
      return;
    }
    try {
      const info = await readConnection();
      key.textContent = info.key;
      keyRow.classList.remove("hidden");
      show.textContent = "隐藏 Key";
    } catch (error) {
      connectionError(error);
    }
  });

  // The service runs in a sandbox after navigating away from pagebridge.js.
  // Deliver secrets only to Magpie desktop or the same-origin Magpie web proxy.
  function parentOrigin() {
    if (!returnPage || !window.parent || window.parent === window) return "";
    try {
      const url = new URL(returnPage);
      if (url.username || url.password || !url.pathname.startsWith("/_magpie/plugin/")) return "";
      if (url.protocol === "wails:" && url.host === "localhost") return "wails://localhost";
      if (!["http:", "https:"].includes(url.protocol)) return "";
      if (url.host === "wails.localhost") return url.origin;
      if (url.origin === serviceBase.origin && serviceBase.pathname.startsWith("/_magpie/plugin/")) return url.origin;
    } catch {}
    return "";
  }

  function copyInMagpie(origin, text) {
    return new Promise(resolve => {
      const id = "tunnel-copy-" + Date.now();
      const finish = ok => {
        clearTimeout(timer);
        window.removeEventListener("message", receive);
        resolve(ok);
      };
      const receive = event => {
        if (event.source !== window.parent || event.origin !== origin ||
            event.data?.magpie !== 1 || event.data.id !== id) return;
        finish(event.data.result?.ok === true);
      };
      const timer = setTimeout(() => finish(false), 2500);
      window.addEventListener("message", receive);
      try {
        window.parent.postMessage({ magpie: 1, method: "text.copy", id, params: { text } }, origin);
      } catch { finish(false); }
    });
  }

  // WebKit requires write() inside the gesture. Supply the two lines as a
  // pending Blob so a hidden key is fetched only after the user clicks.
  async function copyConnection(requestedURL) {
    let clipboard;
    try {
      if (document.featurePolicy?.allowsFeature?.("clipboard-write") !== false) clipboard = navigator.clipboard;
    } catch {
      // Some embedded browsers deny access to the clipboard object itself.
    }
    const text = connectionLines();
    if (clipboard?.write && typeof ClipboardItem === "function") {
      const content = text.then(value => new Blob([value], { type: "text/plain" }));
      // A denied write may reject before the browser ever consumes the Blob.
      content.catch(() => {});
      try {
        const write = clipboard.write([new ClipboardItem({ "text/plain": content })]);
        await Promise.all([text, write]);
        return true;
      } catch {}
    }

    const value = await text;
    if (!connectionAvailable(requestedURL)) return false;
    const origin = parentOrigin();
    if (origin && await copyInMagpie(origin, value)) return true;
    if (clipboard?.writeText && connectionAvailable(requestedURL)) {
      try {
        await clipboard.writeText(value);
        return true;
      } catch {}
    }
    return connectionAvailable(requestedURL) && copyBySelection(value);
  }

  function copyBySelection(value) {
    if (!document.execCommand) return false;
    const previous = document.activeElement;
    const field = document.createElement("textarea");
    field.readOnly = true;
    field.value = value;
    field.style.cssText = "position:fixed;top:0;left:0;opacity:0;pointer-events:none";
    document.body.append(field);
    try {
      field.focus({ preventScroll: true });
      field.select();
      return document.execCommand("copy");
    } catch {
      return false;
    } finally {
      field.value = "";
      field.remove();
      previous?.focus({ preventScroll: true });
    }
  }

  copy.addEventListener("click", async () => {
    if (copying || copy.disabled) return;
    const requestedURL = url.textContent;
    copying = true;
    manualCopy.hidden = true;
    copy.textContent = "正在复制…";
    try {
      const copied = await copyConnection(requestedURL);
      if (!connectionAvailable(requestedURL)) return;
      manualCopy.hidden = copied;
      notify(copied ? "连接信息已复制。" : "复制失败，系统限制了剪贴板访问。可显示并选中两行后手动复制。", copied);
    } catch (error) {
      connectionError(error);
    } finally {
      copying = false;
      copy.textContent = "复制连接信息";
    }
  });

  manualCopy.addEventListener("click", async () => {
    try {
      connectionText.value = await connectionLines();
      connectionText.hidden = false;
      connectionText.focus();
      connectionText.select();
      notify("已选中两行，按 ⌘C 或 Ctrl+C 复制。", true);
    } catch (error) {
      connectionError(error);
    }
  });
  connectionText.addEventListener("blur", clearManualCopy);
  connectionText.addEventListener("keydown", event => {
    if (event.key === "Escape") copy.focus();
  });

  followMagpieTheme();
  refresh();
  loadModels();
  setInterval(refresh, 2000);
})();
