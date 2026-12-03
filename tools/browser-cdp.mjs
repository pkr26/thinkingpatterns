/** Small owned-browser driver for built-page integration tests. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function launchBrowser() {
  const profile = await mkdtemp(join(tmpdir(), "fathom-built-page-"));
  const executable = process.env.CHROME_BIN || (process.platform === "darwin" ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : "google-chrome");
  const child = spawn(executable, ["--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-background-networking", "--disable-extensions", "--disable-sync", "--disable-component-update", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"], { stdio: "ignore" });
  const pending = new Map(); let sequence = 0; let socket;
  const command = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Browser command timed out: ${method}`)); }, 20000);
    pending.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  const close = async () => {
    try { if (socket?.readyState === WebSocket.OPEN) await command("Browser.close"); } catch { /* owned process fallback */ }
    socket?.close();
    for (const request of pending.values()) { clearTimeout(request.timer); request.reject(new Error("Owned browser closed")); }
    pending.clear();
    if (child.exitCode === null) child.kill("SIGTERM");
    for (let n = 0; n < 50 && child.exitCode === null; n++) await sleep(100);
    if (child.exitCode === null) { child.kill("SIGKILL"); await sleep(200); }
    await rm(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  };
  try {
    let endpoint;
    for (let n = 0; n < 200; n++) {
      try { endpoint = (await readFile(join(profile, "DevToolsActivePort"), "utf8")).trim().split("\n"); break; } catch { await sleep(100); }
      assert.equal(child.exitCode, null, "Owned browser exited before startup");
    }
    assert(endpoint, "Owned browser did not publish its endpoint");
    socket = new WebSocket(`ws://127.0.0.1:${endpoint[0]}${endpoint[1]}`);
    socket.addEventListener("message", event => {
      const response = JSON.parse(event.data); const request = pending.get(response.id);
      if (!request) return;
      pending.delete(response.id); clearTimeout(request.timer);
      if (response.error) request.reject(new Error(JSON.stringify(response.error))); else request.resolve(response.result);
    });
    await new Promise((resolve, reject) => { socket.addEventListener("open", resolve, { once: true }); socket.addEventListener("error", reject, { once: true }); });
    const version = await command("Browser.getVersion");
    const page = async () => {
      const { targetId } = await command("Target.createTarget", { url: "about:blank" });
      const { sessionId } = await command("Target.attachToTarget", { targetId, flatten: true });
      const send = (method, params) => command(method, params, sessionId);
      await send("Page.enable"); await send("Runtime.enable"); await send("Network.enable");
      const evaluate = async expression => {
        const response = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
        assert(!response.exceptionDetails, JSON.stringify(response.exceptionDetails));
        return response.result.value;
      };
      const waitFor = async (expression, timeout = 10000) => {
        const end = Date.now() + timeout;
        do {
          try { if (await evaluate(expression)) return; } catch { /* navigation replaces execution contexts */ }
          await sleep(25);
        } while (Date.now() < end);
        throw new Error(`Browser condition did not become true: ${expression}`);
      };
      const navigate = async url => {
        await send("Page.navigate", { url });
        await waitFor(`location.href===${JSON.stringify(url)} && document.readyState==='complete'`);
      };
      return { targetId, send, evaluate, waitFor, navigate,
        viewport: (width, height = 900, mobile = false) => send("Emulation.setDeviceMetricsOverride", { width, height, mobile, deviceScaleFactor: 1 }),
        close: () => command("Target.closeTarget", { targetId }),
      };
    };
    return { page, version, close };
  } catch (error) { await close(); throw error; }
}
