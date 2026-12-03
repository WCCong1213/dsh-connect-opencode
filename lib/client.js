/**
 * dsh-connect-opencode —— 设置页「opencode」区块。
 *
 * 只做三件事：看状态、批量测模型、单个重测。
 * 状态数据全部来自宿主路由 /plugins/dsh-connect-opencode/status（它再转发桥的 /health），
 * 与模型选择器读的是同一份 modelStatus，两边不会打架。
 */
window.__ModuleLoader__.load({
  id: "dsh-connect-opencode",
  factory: (require) => {
    const React = require("react");
    const h = React.createElement;
    const { useCallback, useEffect, useState } = React;

    const SECTION_ID = "dsh-connect-opencode";
    const STATUS_PATH = "/plugins/dsh-connect-opencode/status";
    const START_PATH = "/plugins/dsh-connect-opencode/start";
    const PROBE_PATH = "/plugins/dsh-connect-opencode/probe";

    const card = {
      border: "1px solid rgba(128,128,128,.22)",
      borderRadius: 10,
      padding: "10px 12px",
      marginBottom: 10,
    };
    const dim = { opacity: 0.6 };
    const mono = { fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace" };

    const btn = {
      border: "1px solid rgba(128,128,128,.35)",
      background: "transparent",
      color: "inherit",
      borderRadius: 7,
      padding: "4px 11px",
      fontSize: 12,
      cursor: "pointer",
      whiteSpace: "nowrap",
    };
    const btnSmall = { ...btn, padding: "2px 8px", fontSize: 11 };

    const GREEN = "#2bb673";
    const RED = "#e05252";
    const GRAY = "rgba(128,128,128,.5)";

    function dot(color) {
      return {
        display: "inline-block",
        width: 8,
        height: 8,
        borderRadius: 4,
        marginRight: 7,
        flex: "0 0 auto",
        background: color,
      };
    }

    function fmtDuration(ms) {
      const total = Math.max(0, Number(ms) || 0);
      const hours = Math.floor(total / 3600000);
      const minutes = Math.round((total % 3600000) / 60000);
      if (hours <= 0) return `${minutes} 分钟`;
      return minutes > 0 ? `${hours} 小时 ${minutes} 分` : `${hours} 小时`;
    }

    function fmtAgo(at) {
      if (!at) return "";
      const s = Math.max(0, Math.round((Date.now() - at) / 1000));
      if (s < 60) return `${s} 秒前`;
      if (s < 3600) return `${Math.round(s / 60)} 分钟前`;
      return `${Math.round(s / 3600)} 小时前`;
    }

    /** 一个模型当前该亮什么灯：优先用"刚才点测"的即时结果，其次用桥记录的最近一次真实结果 */
    function lightOf(modelId, live, recorded, limited) {
      if (live?.running) return { color: GRAY, text: "测试中…" };
      if (live && live.ok === true) return { color: GREEN, text: `可用 · ${live.ms ?? "?"}ms` };
      if (live && live.ok === false) {
        const quota = /free-limit|额度/i.test(String(live.error || "")) || limited;
        return { color: RED, text: quota ? "额度用完" : live.error || "不可用" };
      }
      const rec = recorded?.[modelId];
      if (rec) {
        const quota = rec.error === "provider.free-limit";
        return {
          color: rec.ok ? GREEN : RED,
          text: rec.ok ? `可用 · ${fmtAgo(rec.at)}` : quota ? "额度用完" : rec.error || "不可用",
        };
      }
      return { color: GRAY, text: "未测试" };
    }

    function OpenCodePanel() {
      const [data, setData] = useState(null);
      const [error, setError] = useState(null);
      const [loading, setLoading] = useState(true);
      const [busy, setBusy] = useState("");
      const [probes, setProbes] = useState({});
      const [batch, setBatch] = useState(null); // { done, total }

      const load = useCallback(async () => {
        try {
          const r = await fetch(STATUS_PATH, { headers: { Accept: "application/json" } });
          const j = await r.json();
          setData(j);
          setError(j?.ok === false ? j.error || "桥不可用" : null);
        } catch (e) {
          setError(String(e?.message || e));
        } finally {
          setLoading(false);
        }
      }, []);

      useEffect(() => {
        load();
      }, [load]);

      const probeOne = useCallback(async (model) => {
        setProbes((p) => ({ ...p, [model]: { running: true } }));
        let result;
        try {
          const r = await fetch(PROBE_PATH, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ model }),
          });
          result = await r.json();
        } catch (e) {
          result = { ok: false, error: String(e?.message || e) };
        }
        setProbes((p) => ({ ...p, [model]: { running: false, ...result } }));
        return result;
      }, []);

      const models = Array.isArray(data?.models) ? data.models : [];

      // 批量测试：串行跑（opencode 的 serve 是串行处理的），一遇额度错误就停，后面的必然一样
      const probeAll = useCallback(async () => {
        if (!models.length) return;
        setBatch({ done: 0, total: models.length });
        let stoppedByQuota = false;
        for (const [i, m] of models.entries()) {
          const res = await probeOne(m.id);
          setBatch({ done: i + 1, total: models.length });
          if (res?.ok === false && /free-limit|额度/i.test(String(res.error || ""))) {
            stoppedByQuota = true;
            break;
          }
        }
        setBatch(null);
        await load();
        return stoppedByQuota;
      }, [models, probeOne, load]);

      const act = async (path) => {
        setBusy(path);
        try {
          await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
          await load();
        } catch (e) {
          setError(String(e?.message || e));
        } finally {
          setBusy("");
        }
      };

      if (loading) return h("div", { style: { ...dim, fontSize: 13 } }, "读取中…");

      const health = data?.bridge?.health || {};
      const quota = health.quota || null;
      const limited = quota?.limited === true;
      const recorded = health.modelStatus || {};
      const bridgeAlive = error === null && data?.bridge?.alive !== false;

      // 顶部一行状态：桥 / 代理 / 额度
      const chips = [
        { ok: bridgeAlive, text: bridgeAlive ? "桥运行中" : "桥未运行" },
        {
          ok: !!health.proxy?.alive,
          text: health.proxy?.alive ? `代理 ${health.proxy.port}` : "直连",
        },
        limited
          ? { ok: false, text: `额度用完 · ${fmtDuration(quota.retryAfterMs)}后重置` }
          : { ok: true, text: "额度可用" },
      ];

      return h(
        "div",
        null,
        // ── 状态条 ──
        h(
          "div",
          { style: { ...card, display: "flex", alignItems: "center", flexWrap: "wrap", gap: "6px 16px" } },
          h(
            "div",
            { style: { display: "flex", alignItems: "center", gap: 14, flex: 1, flexWrap: "wrap", fontSize: 12.5 } },
            ...chips.map((c, i) =>
              h(
                "span",
                { key: i, style: { display: "inline-flex", alignItems: "center" } },
                h("span", { style: dot(c.ok ? GREEN : RED) }),
                c.text
              )
            )
          ),
          h(
            "div",
            { style: { display: "flex", gap: 8 } },
            h("button", { style: btn, onClick: () => load(), disabled: busy !== "" || !!batch }, "刷新"),
            h(
              "button",
              { style: btn, onClick: () => act(START_PATH), disabled: busy !== "" || !!batch || bridgeAlive },
              bridgeAlive ? "桥已在运行" : "启动桥"
            )
          )
        ),

        // ── 模型清单 ──
        h(
          "div",
          { style: card },
          h(
            "div",
            { style: { display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 8 } },
            h(
              "div",
              { style: { fontSize: 13, fontWeight: 600 } },
              `模型 ${models.length} 个`,
              batch
                ? h("span", { style: { ...dim, fontWeight: 400, marginLeft: 8, fontSize: 12 } }, `测试中 ${batch.done}/${batch.total}`)
                : null
            ),
            h(
              "button",
              { style: btn, onClick: () => probeAll(), disabled: !!batch || models.length === 0 },
              batch ? `${batch.done}/${batch.total}` : "全部测试"
            )
          ),

          models.length === 0
            ? h("div", { style: { ...dim, fontSize: 12 } }, bridgeAlive ? "没有取到模型，点「刷新」重试。" : "桥没运行，取不到模型清单。")
            : h(
                "div",
                null,
                ...models.map((m, i) => {
                  const light = lightOf(m.id, probes[m.id], recorded, limited);
                  const needProxy = /需代理/.test(m.name || "");
                  return h(
                    "div",
                    {
                      key: m.id,
                      style: {
                        display: "flex",
                        alignItems: "center",
                        gap: 10,
                        padding: "6px 0",
                        borderTop: i === 0 ? "none" : "1px solid rgba(128,128,128,.14)",
                      },
                    },
                    h("span", { style: dot(light.color) }),
                    h(
                      "span",
                      { style: { flex: 1, minWidth: 0 } },
                      h("span", { style: { fontSize: 13 } }, (m.name || m.id).replace(/（免费[^）]*）/g, ""), needProxy
                        ? h("span", { style: { ...dim, fontSize: 11, marginLeft: 6 } }, "需代理")
                        : null),
                      h("span", { style: { ...mono, ...dim, fontSize: 11, display: "block" } }, m.id)
                    ),
                    h(
                      "span",
                      {
                        style: {
                          ...dim,
                          fontSize: 11.5,
                          whiteSpace: "nowrap",
                          color: light.color === RED ? RED : light.color === GREEN ? "inherit" : undefined,
                        },
                      },
                      light.text
                    ),
                    h(
                      "button",
                      { style: btnSmall, onClick: () => probeOne(m.id), disabled: probes[m.id]?.running === true || !!batch },
                      "测"
                    )
                  );
                })
              )
        ),

        error ? h("div", { style: { ...dim, fontSize: 12, color: RED } }, `错误：${error}`) : null
      );
    }

    function apply(ctx) {
      try {
        ctx.slots.inject("settings.section", () =>
          ctx.slots.register(
            {
              name: "settings.section",
              id: SECTION_ID,
              order: 38,
              label: () => "opencode",
              inject: () => ({ surface: "settings" }),
            },
            OpenCodePanel
          )
        );
      } catch (e) {
        console.error("[dsh-connect-opencode] settings section failed:", e);
      }
    }

    return { name: "dsh-connect-opencode-client", inject: ["slots"], apply };
  },
});
