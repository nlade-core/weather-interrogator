// WebMCP: exposes this page's own features as tools for browser agents.
// Spec: https://webmachinelearning.github.io/webmcp (checked 2026-12-02).
// Loaded after app.js and reuses its globals (LOCATION, latestData,
// forecastPromise, lookupWeatherData, CATEGORIES, TIME_SCOPES). Tools drive
// the visible UI (location form, Ask box), so the person sees what an agent did.

const WEBMCP_TOOLS = [
  {
    name: "get_location",
    description: "The place the page is currently showing a forecast for.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
    run: async () => ({ ...LOCATION }),
  },
  {
    name: "set_location",
    description: "Change the page's location (any place name, e.g. 'Glasgow' or 'Paris'). Reloads the forecast and chart. UK places use the 2km UKV model; elsewhere a coarser global model.",
    inputSchema: { type: "object", properties: { place: { type: "string" } }, required: ["place"] },
    run: async ({ place }) => {
      const before = LOCATION;
      document.getElementById("location-input").value = String(place ?? "");
      document.getElementById("location-form").requestSubmit();
      // The submit handler geocodes, then swaps LOCATION and forecastPromise.
      for (let i = 0; i < 100 && LOCATION === before; i++) {
        const err = document.getElementById("location-status").textContent;
        if (err && err !== "Looking up…") throw new Error(err);
        await new Promise((r) => setTimeout(r, 100));
      }
      if (LOCATION === before) throw new Error("Timed out looking up the place");
      await forecastPromise;
      return { ok: true, location: { ...LOCATION } };
    },
  },
  {
    name: "get_forecast",
    description: `Hourly forecast for the current location as text, grouped by day. categories: any of ${CATEGORIES.join(", ")} (default all). time_scope: ${Object.keys(TIME_SCOPES).join(" | ")} (default whole_window, about ${CONTEXT_HOURS}h). Units: C, mm, mph. While a Gemini-Nano-vs-Claude comparison is open, this reads its frozen forecast.`,
    inputSchema: {
      type: "object",
      properties: {
        categories: { type: "array", items: { type: "string", enum: CATEGORIES } },
        time_scope: { type: "string", enum: Object.keys(TIME_SCOPES) },
      },
    },
    annotations: { readOnlyHint: true },
    run: async ({ categories, time_scope }) => {
      const data = globalThis.compareFrozen ?? latestData ?? (await forecastPromise);
      const cats = Array.isArray(categories) && categories.length ? categories : CATEGORIES;
      return { location: LOCATION.name, forecast: lookupWeatherData(data, cats, time_scope || "whole_window") };
    },
  },
  {
    name: "ask",
    description: "Ask the page's on-device model (Chrome's built-in Gemini Nano) a weather question, as if typed into the Ask box. Needs desktop Chrome with the Prompt API.",
    inputSchema: { type: "object", properties: { question: { type: "string" } }, required: ["question"] },
    run: async ({ question }) => {
      if (document.getElementById("ask-submit").disabled) throw new Error("Ask is unavailable here (no on-device model, or busy)");
      const log = document.getElementById("ask-log");
      const start = log.children.length;
      document.getElementById("ask-input").value = String(question ?? "");
      document.getElementById("ask-form").requestSubmit();
      for (let i = 0; i < 1200; i++) {   // up to 2 minutes
        const added = [...log.children].slice(start);
        const done = added.find((e) => e.classList.contains("log-answer") || e.classList.contains("log-error"));
        if (done) return { ok: done.classList.contains("log-answer"), reply: done.textContent };
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error("Timed out waiting for the answer");
    },
  },
];

async function runWebmcpTool(name, input) {
  const t = WEBMCP_TOOLS.find((t) => t.name === name);
  if (!t) return { ok: false, error: `Unknown tool "${name}"` };
  try { return await t.run(input && typeof input === "object" ? input : {}); }
  catch (e) { return { ok: false, error: e.message }; }
}

const describeTool = ({ name, description, inputSchema, annotations }) => ({ name, description, inputSchema, annotations: annotations || {} });

// Native WebMCP where the browser has it (Chrome with the WebMCP flag).
// Registered after DOMContentLoaded so tools added by later scripts (compare.js) are included.
document.addEventListener("DOMContentLoaded", () => {
  if (!document.modelContext?.registerTool) return;
  const ac = new AbortController();
  for (const t of WEBMCP_TOOLS) {
    Promise.resolve(document.modelContext.registerTool({ ...describeTool(t), execute: (input) => runWebmcpTool(t.name, input) }, { signal: ac.signal }))
      .catch((e) => console.warn("WebMCP", t.name, e));
  }
});

// Stand-in for agents that drive the page through JavaScript (same shape as
// the spec's executeTool, which resolves to a string).
window.pageTools = {
  getTools: async () => WEBMCP_TOOLS.map(describeTool),
  executeTool: async (tool, input = {}) => JSON.stringify(await runWebmcpTool(typeof tool === "string" ? tool : tool.name, input)),
};
