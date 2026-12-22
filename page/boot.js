(async () => {
  const fallbackPort = 3476;
  let service = "";
  let port = fallbackPort;
  try { await window.magpie?.ready; } catch {}
  try {
    const options = await window.magpie?.options?.get?.();
    const candidate = Number(options?.port);
    if (Number.isInteger(candidate) && candidate > 0 && candidate < 65536) port = candidate;
  } catch {}
  try {
    const candidate = window.magpie?.service;
    if (typeof candidate === "string" && /^https?:\/\//.test(candidate)) service = candidate;
  } catch {}
  const target = service || "http://127.0.0.1:" + port + "/";
  const go = document.getElementById("go");
  if (go) go.setAttribute("content", "0;url=" + target);
  setTimeout(() => { try { location.replace(target); } catch {} }, 250);
})();
