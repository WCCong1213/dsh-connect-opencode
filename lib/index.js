/**
 * dsh-connect-opencode —— opencode 免费模型接入的管理宿主。
 *
 * 职责很小：把本地桥（http://127.0.0.1:8799）的状态、免费模型清单
 * 包装成设置页可读的只读路由，并提供「启动桥」动作。
 * 模型注册不在这里：由 llm-pi-ai 的 opencode 路由承担（OpenAI 兼容指向本桥）。
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const name = "dsh-connect-opencode";
export const inject = ["webServer"];

const BRIDGE = process.env.OPENCODE_BRIDGE_URL || "http://127.0.0.1:8799";
const PREFIX = "/plugins/dsh-connect-opencode";
const ROOT = process.env.USERPROFILE || process.env.HOME || "";
const BRIDGE_DIR = process.env.OPENCODE_BRIDGE_DIR || "D:\\AI\\deepseek harnees 插件\\opencode-bridge";
const BRIDGE_SCRIPT = path.join(BRIDGE_DIR, "bridge.mjs");

function json(res, status, payload) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

function readJson(req, limit = 64 * 1024) {
  return new Promise((resolve) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size <= limit) chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        resolve({});
      }
    });
    req.on("error", () => resolve({}));
  });
}

function loopback(req) {
  const remote = req?.socket?.remoteAddress ?? "";
  return remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
}

async function bridge(pathname, init, timeoutMs = 20000) {
  const r = await fetch(`${BRIDGE}${pathname}`, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const text = await r.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = { raw: text.slice(0, 500) };
  }
  return { status: r.status, body };
}

async function statusPayload() {
  try {
    const [status, health] = await Promise.all([bridge("/status"), bridge("/health")]);
    return {
      ok: true,
      bridge: { url: BRIDGE, alive: health.status === 200, health: health.body },
      ...status.body,
    };
  } catch (error) {
    return {
      ok: false,
      bridge: { url: BRIDGE, alive: false, script: BRIDGE_SCRIPT, scriptExists: fs.existsSync(BRIDGE_SCRIPT) },
      error: error?.message || String(error),
    };
  }
}

function startBridge() {
  try {
    if (!fs.existsSync(BRIDGE_SCRIPT)) {
      return { started: false, error: `桥脚本不存在：${BRIDGE_SCRIPT}` };
    }
    const child = spawn(process.execPath, [BRIDGE_SCRIPT], {
      windowsHide: true,
      detached: true,
      stdio: "ignore",
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    });
    child.unref();
    return { started: true, script: BRIDGE_SCRIPT };
  } catch (error) {
    return { started: false, error: error?.message || String(error) };
  }
}

/**
 * 插件加载时确保桥在跑。
 * 没有这一步，重启桌面应用后所有 opencode 模型都会静默 502，
 * 用户得自己发现设置页里有个「启动桥」按钮——那不是正常的体验。
 * 先探活再启动，避免重复拉起；失败只记日志，绝不抛错影响宿主启动。
 */
async function ensureBridge() {
  try {
    const r = await fetch(`${BRIDGE}/health`, { signal: AbortSignal.timeout(3000) });
    if (r.ok) return { ok: true, already: true };
  } catch {}
  const started = startBridge();
  if (!started.started) {
    console.warn(`[dsh-connect-opencode] 桥未能启动：${started.error}`);
    return { ok: false, ...started };
  }
  // 等它真正起来（最多 ~6 秒），再确认一次
  for (let i = 0; i < 6; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    try {
      const r = await fetch(`${BRIDGE}/health`, { signal: AbortSignal.timeout(2000) });
      if (r.ok) return { ok: true, already: false, waitedMs: (i + 1) * 1000 };
    } catch {}
  }
  console.warn("[dsh-connect-opencode] 桥已拉起但健康检查未通过");
  return { ok: false, started: true, script: BRIDGE_SCRIPT };
}

function register(webServer, disposers) {
  const route = (entry) => {
    const dispose = webServer.register(entry);
    disposers.push(dispose);
  };

  route({
    kind: "exact",
    path: `${PREFIX}/status`,
    handler: async (req, res) => {
      if (req.method !== "GET") return json(res, 405, { error: "method not allowed" });
      if (!loopback(req)) return json(res, 403, { error: "loopback only" });
      try {
        return json(res, 200, await statusPayload());
      } catch (error) {
        return json(res, 500, { error: error?.message || String(error) });
      }
    },
  });

  route({
    kind: "exact",
    path: `${PREFIX}/start`,
    handler: async (req, res) => {
      if (req.method !== "POST") return json(res, 405, { error: "method not allowed" });
      if (!loopback(req)) return json(res, 403, { error: "loopback only" });
      const started = startBridge();
      await new Promise((r) => setTimeout(r, 2500));
      return json(res, 200, { ...started, status: await statusPayload() });
    },
  });

  route({
    kind: "exact",
    path: `${PREFIX}/models`,
    handler: async (req, res) => {
      if (req.method !== "GET") return json(res, 405, { error: "method not allowed" });
      if (!loopback(req)) return json(res, 403, { error: "loopback only" });
      try {
        const r = await bridge("/v1/models");
        return json(res, r.status, r.body);
      } catch (error) {
        return json(res, 500, { error: error?.message || String(error) });
      }
    },
  });

  // 单模型可用性探测：真发一条最短对话，确认这个免费模型现在能不能用
  route({
    kind: "exact",
    path: `${PREFIX}/probe`,
    handler: async (req, res) => {
      if (req.method !== "POST") return json(res, 405, { error: "method not allowed" });
      if (!loopback(req)) return json(res, 403, { error: "loopback only" });
      const body = await readJson(req);
      const model = String(body.model || "").trim();
      if (!model) return json(res, 400, { ok: false, error: "model required" });
      try {
        const started = Date.now();
        const r = await bridge(
          "/v1/chat/completions",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ model, messages: [{ role: "user", content: "Reply with exactly: OK" }] }),
          },
          180000
        );
        const content = r.body?.choices?.[0]?.message?.content ?? "";
        return json(res, 200, {
          ok: r.status === 200 && !!content,
          model,
          ms: Date.now() - started,
          status: r.status,
          reply: String(content).slice(0, 60),
          error: r.status === 200 ? null : r.body?.error?.message || "调用失败",
        });
      } catch (error) {
        return json(res, 500, { ok: false, model, error: error?.message || String(error) });
      }
    },
  });
}

export function apply(ctx) {
  const disposers = [];
  const mount = (webCtx) => {
    const webServer = webCtx?.webServer ?? webCtx?.get?.("webServer");
    if (!webServer || typeof webServer.register !== "function") return () => {};
    register(webServer, disposers);
    return () => {
      for (const dispose of disposers.splice(0)) {
        try {
          dispose?.();
        } catch {}
      }
    };
  };

  if (typeof ctx.inject === "function") {
    ctx.inject(["webServer"], (webCtx) => {
      if (typeof webCtx.effect === "function") {
        webCtx.effect(() => mount(webCtx), "dsh-connect-opencode: plugin routes");
      } else {
        mount(webCtx);
      }
    });
  } else {
    mount(ctx);
  }

  // 后台确保桥在跑；失败只告警，不影响宿主启动
  Promise.resolve()
    .then(ensureBridge)
    .catch((error) => console.warn("[dsh-connect-opencode] ensureBridge 异常:", error?.message || error));
}
