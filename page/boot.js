// The host page cannot fetch. Navigate its existing sandboxed iframe directly
// to the plugin service. magpie.service supplies a proxy URL for Magpie Web.
(async () => {
  const DEFAULT_PORT = 3476;
  const wait = (value, timeout = 800) => Promise.race([
    Promise.resolve(value),
    new Promise(resolve => setTimeout(() => resolve(undefined), timeout)),
  ]);
  let port = DEFAULT_PORT;
  let service = null;
  const pageURL = location.href;
  try { await wait(window.magpie?.ready, 5000); } catch {}
  try {
    const options = await wait(window.magpie?.options?.get?.(), 5000);
    const candidate = Number(options?.port);
    if (Number.isInteger(candidate) && candidate > 0 && candidate < 65536) port = candidate;
  } catch {}
  try {
    const value = window.magpie?.service;
    if (typeof value === "string") {
      const url = new URL(value, location.href);
      if ((url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password) service = url;
    }
  } catch {}
  if (!service) {
    const host = String(location.hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
    const local = host === "" || host === "localhost" || host.endsWith(".localhost") || host === "127.0.0.1" || host === "::1";
    if (!local) {
      const said = document.getElementById("said");
      if (said) said.textContent = "未获得控制服务地址，请稍候重试。";
      return;
    }
    service = new URL("http://127.0.0.1:" + port + "/");
  }
  if (!service.pathname.endsWith("/")) service.pathname += "/";
  service.searchParams.set("uiOrigin", service.origin);
  // Keep the original plugin-page URL across the navigation to the local
  // control service. Magpie may restart the plugin host while this iframe
  // remains on the control page. Returning to the plugin page lets Magpie
  // run its normal pageHost warm-up and start a fresh service.
  service.searchParams.set("_magpie_page", pageURL);
  // Navigating to the service replaces the document that received the host theme.
  // Pass only appearance settings in the fragment, outside the HTTP request.
  const theme = window.magpie?.theme;
  if (typeof theme?.dark === "boolean" && !service.hash) {
    const style = new URLSearchParams({ theme: theme.dark ? "dark" : "light" });
    if (theme.wall) style.set("wall", "1");
    for (const name of ["bg", "fg", "muted", "line", "pane", "card", "accent", "accent-soft", "font", "code"]) {
      const value = theme.tokens?.[name];
      if (typeof value === "string" && value.length <= 300) style.set(name, value);
    }
    service.hash = style.toString();
  }
  const params = typeof URLSearchParams === "function" ? new URLSearchParams(location.search) : null;
  const retry = Number(params?.get("_magpie_retry") || 0);
  service.searchParams.set("_magpie_retry", Number.isInteger(retry) && retry > 0 ? String(retry) : "0");
  const target = service.href;
  const said = document.getElementById("said");
  // The fallback meta refresh targets the default port and drops the host return URL.
  document.getElementById("go")?.remove();
  let attempts = 0;
  const navigate = () => {
    attempts += 1;
    setTimeout(() => {
      if (attempts === 3 && said) said.textContent = "正在等待插件控制服务恢复…";
      if (attempts < 12) navigate();
      else if (said) said.textContent = "未能打开控制服务，请重新打开远程透传页面。";
    }, 3000);
    try { location.replace(target); } catch {}
  };
  navigate();
})();
