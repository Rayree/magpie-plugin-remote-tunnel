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
  const filterEnabled = document.getElementById("filterEnabled");
  const filterSummary = document.getElementById("filterSummary");
  const modelList = document.getElementById("modelList");
  const saveFilter = document.getElementById("saveFilter");
  let connection = null;
  let lastPhase = "";
  let availableModels = [];
  let savedFilter = { enabled: false, modelIds: [] };
  let selectedDraft = [];
  let recoveryTimer = null;

  const labels = { off: "未开启", starting: "启动中…", running: "运行中", stopping: "关闭中…", error: "启动失败" };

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
    models.textContent = state.modelCount ? state.modelCount + " 个" : "—";
    url.textContent = state.url || "—";
    start.disabled = current === "starting" || current === "running";
    stop.disabled = current === "off" || current === "stopping" || current === "error";
    copy.disabled = current !== "running";
    if (current !== "running") {
      connection = null;
      keyRow.classList.add("hidden");
      show.textContent = "显示 Key";
    }
    if (state.error) {
      message.className = "error";
      message.textContent = state.error;
    } else if (current === "running") {
      message.className = "success";
      message.textContent = "远程入口已注册。短地址传播可能需要几秒，客户端可使用下方 URL 和 Key。";
    } else if (current === "starting") {
      message.className = "muted";
      message.textContent = "正在检查本机网关并建立 Cloudflare Quick Tunnel…";
    } else if (current === "stopping") {
      message.className = "muted";
      message.textContent = "正在关闭远程入口…";
    } else {
      message.className = "muted";
      message.textContent = "新安装默认关闭。开启后，页面会显示远程客户端所需的 URL 和 Key。";
    }
    if (lastPhase !== current && current === "running") keyRow.classList.add("hidden");
    lastPhase = current;
  }

  function renderUnavailable() {
    phase.textContent = "控制服务不可用";
    models.textContent = "—";
    url.textContent = "—";
    connection = null;
    key.textContent = "";
    keyRow.classList.add("hidden");
    show.textContent = "显示 Key";
    start.disabled = false;
    stop.disabled = true;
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

  async function refresh() {
    try {
      render(await api("/api/status"));
    } catch {
      renderUnavailable();
    }
  }

  async function loadConnection() {
    connection = await api("/api/connection");
    key.textContent = connection.key;
    keyRow.classList.remove("hidden");
    show.textContent = "隐藏 Key";
    return connection;
  }

  function selectedModelIds() {
    return [...modelList.querySelectorAll("input[type=checkbox]:checked")].map(input => input.value);
  }

  function renderModels() {
    modelList.replaceChildren();
    for (const model of availableModels) {
      const label = document.createElement("label");
      label.className = "model-option";
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.value = model.id;
      checkbox.checked = !filterEnabled.checked || selectedDraft.includes(model.id);
      checkbox.disabled = !filterEnabled.checked;
      const text = document.createElement("span");
      text.append(document.createTextNode((model.name || model.id) + " "));
      const id = document.createElement("code");
      id.textContent = model.id;
      text.append(id);
      label.append(checkbox, text);
      modelList.append(label);
    }
    filterSummary.textContent = filterEnabled.checked
      ? selectedModelIds().length + " / " + availableModels.length + " 个模型允许远程访问"
      : "未启用筛选，当前模型均可透传。";
    saveFilter.disabled = filterEnabled.checked === savedFilter.enabled &&
      (!filterEnabled.checked || selectedModelIds().slice().sort().join("\n") === savedFilter.modelIds.slice().sort().join("\n"));
  }

  async function loadModels() {
    try {
      const result = await api("/api/models");
      availableModels = result.models || [];
      savedFilter = result.filter || { enabled: false, modelIds: [] };
      selectedDraft = savedFilter.enabled ? [...savedFilter.modelIds] : availableModels.map(model => model.id);
      filterEnabled.checked = savedFilter.enabled;
      renderModels();
    } catch (error) {
      modelList.textContent = error.message;
      filterSummary.textContent = "读取模型清单失败";
    }
  }

  start.addEventListener("click", async () => {
    start.disabled = true;
    try { await api("/api/start", { method: "POST" }); }
    catch (error) { message.className = "error"; message.textContent = error.message; }
    await refresh();
  });

  filterEnabled.addEventListener("change", renderModels);
  modelList.addEventListener("change", () => {
    selectedDraft = selectedModelIds();
    renderModels();
  });
  saveFilter.addEventListener("click", async () => {
    saveFilter.disabled = true;
    try {
      const result = await api("/api/filter", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: filterEnabled.checked, modelIds: selectedModelIds() }),
      });
      savedFilter = result.filter;
      selectedDraft = [...savedFilter.modelIds];
      renderModels();
      message.className = "success";
      message.textContent = "模型筛选已保存，并已应用到远程入口。";
      await refresh();
    } catch (error) {
      saveFilter.disabled = false;
      message.className = "error";
      message.textContent = error.message;
    }
  });

  stop.addEventListener("click", async () => {
    stop.disabled = true;
    try { await api("/api/stop", { method: "POST" }); }
    catch (error) { message.className = "error"; message.textContent = error.message; }
    await refresh();
  });

  show.addEventListener("click", async () => {
    if (!keyRow.classList.contains("hidden")) {
      keyRow.classList.add("hidden");
      show.textContent = "显示 Key";
      return;
    }
    try { await loadConnection(); }
    catch (error) { message.className = "error"; message.textContent = error.message; }
  });

  copy.addEventListener("click", async () => {
    try {
      const info = connection || await loadConnection();
      await navigator.clipboard.writeText("URL=" + info.url + "\\nAPI Key=" + info.key);
      message.className = "success";
      message.textContent = "连接信息已复制。";
    } catch {
      message.className = "error";
      message.textContent = "复制失败，请展开 Key 后手动复制。";
    }
  });

  refresh();
  loadModels();
  setInterval(refresh, 2000);
})();
