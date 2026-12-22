// The host page cannot fetch. Navigate its existing sandboxed iframe directly
// to the plugin service. magpie.service supplies a proxy URL for Magpie Web.
(async () => {
  const DEFAULT_PORT = 3476;
  let port = DEFAULT_PORT;
  let service = null;
  try { await window.magpie?.ready; } catch {}
  try {
    const options = await window.magpie?.options?.get?.();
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
  const target = service.href;
  const said = document.getElementById("said");
  let attempts = 0;
  const navigate = () => {
    attempts += 1;
    setTimeout(() => {
      if (attempts < 3) navigate();
      else if (said) said.textContent = "未能打开控制服务，请稍候重试。";
    }, 3000);
    try { location.replace(target); } catch {}
  };
  navigate();
})();
