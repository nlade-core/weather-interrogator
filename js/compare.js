// On-device vs Claude: the same yes/no questions, the same frozen forecast, graded
// against answers computed by code from that forecast before either model runs.
// The on-device model answers through the page's own staged Ask pipeline (runStagedAsk, unchanged).
// Claude answers through WebMCP tools (compare_get_question, get_forecast,
// compare_submit_answer); get_forecast reads the frozen copy while a comparison
// is open, through the same lookupWeatherData text the on-device model gets.
// Loaded after app.js and webmcp.js.

globalThis.compareFrozen = null;
const compare = { frozenAt: null, location: null, questions: [], results: {}, records: [], claudeT0: {} };

// --- Values exactly as lookupWeatherData presents them, keyed by "YYYY-MM-DDTHH:00" ---
function hourKey(dayOffset, hh, data) {
  const d = new Date(data.current.time.slice(0, 10) + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + dayOffset);
  return `${d.toISOString().slice(0, 10)}T${String(hh).padStart(2, "0")}:00`;
}
function hourValues(data, key) {
  const m = data.minutely_15, i = m.time.indexOf(key), h = data.hourly.time.indexOf(key);
  if (i < 0 || new Date(key) < new Date(data.current.time) || m.temperature_2m[i] == null) return null; // outside the forward window
  let rain = 0; for (let k = 1; k <= 4; k++) rain += m.precipitation[i + k] ?? 0;
  return { key, temp: +m.temperature_2m[i].toFixed(1), feels: +m.apparent_temperature[i].toFixed(1), rain: +rain.toFixed(1), gust: h >= 0 && data.hourly.wind_gusts_10m[h + 1] != null ? Math.round(data.hourly.wind_gusts_10m[h + 1]) : null };
}
const hoursOf = (data, dayOffset, from, to) => { const out = []; for (let hh = from; hh <= to; hh++) { const v = hourValues(data, hourKey(dayOffset, hh, data)); if (v) out.push(v); } return out; };

// Each question states its own thresholds, so "correct" is not a matter of opinion.
const COMPARE_QUESTIONS = [
  {
    id: "umbrella-morning",
    text: "Will I need an umbrella for a walk tomorrow morning, in the hours starting 09:00, 10:00 and 11:00? Count it as needing one only if any of those hours has 0.2 mm of rain or more. Start your answer with Yes or No.",
    truth: (d) => { const hs = hoursOf(d, 1, 9, 11); return { answer: hs.some((h) => h.rain >= 0.2), evidence: hs.map((h) => `${h.key.slice(11)} ${h.rain}mm`) }; },
  },
  {
    id: "bbq-evening",
    text: "Is tomorrow evening OK for a BBQ, in the hours starting 18:00, 19:00 and 20:00? OK means every one of those hours has less than 0.2 mm of rain, a temperature of at least 8 °C, and gusts of 25 mph or less. Start your answer with Yes or No.",
    truth: (d) => { const hs = hoursOf(d, 1, 18, 20); return { answer: hs.every((h) => h.rain < 0.2 && h.temp >= 8 && h.gust <= 25), evidence: hs.map((h) => `${h.key.slice(11)} ${h.rain}mm ${h.temp}C gust ${h.gust}mph`) }; },
  },
  {
    id: "freezing-tonight",
    text: "Will it feel below freezing tonight, meaning a feels-like temperature below 0 °C in any hour from 22:00 today to the hour starting 06:00 tomorrow? Start your answer with Yes or No.",
    truth: (d) => { const hs = [...hoursOf(d, 0, 22, 23), ...hoursOf(d, 1, 0, 6)]; return { answer: hs.some((h) => h.feels < 0), evidence: hs.map((h) => `${h.key.slice(5, 16)} feels ${h.feels}C`) }; },
  },
  {
    id: "cycle-commute",
    text: "I'm cycling tomorrow in the hours starting 08:00 and 09:00. Is that safe by my rule: gusts below 30 mph and no more than 1 mm of rain in either hour? Start your answer with Yes or No.",
    truth: (d) => { const hs = hoursOf(d, 1, 8, 9); return { answer: hs.every((h) => h.gust < 30 && h.rain <= 1), evidence: hs.map((h) => `${h.key.slice(11)} gust ${h.gust}mph ${h.rain}mm`) }; },
  },
  {
    id: "warmer-tomorrow",
    text: "Will tomorrow afternoon get warmer than it is right now? Compare the current temperature with the highest temperature in the hours starting 12:00 to 17:00 tomorrow. Start your answer with Yes or No.",
    truth: (d) => { const hs = hoursOf(d, 1, 12, 17); const max = Math.max(...hs.map((h) => h.temp)); return { answer: max > +d.current.temperature_2m.toFixed(1), evidence: [`now ${d.current.temperature_2m.toFixed(1)}C`, `tomorrow 12-17 max ${max}C`] }; },
  },
];

const yesNo = (text) => { const m = String(text || "").trim().match(/^\W*(yes|no)\b/i) || String(text || "").match(/\b(yes|no)\b/i); return m ? m[1].toLowerCase() === "yes" : null; };

function freezeCompare() {
  const data = latestData;
  if (!data) throw new Error("Forecast not loaded yet");
  compareFrozen = structuredClone(data);
  compare.frozenAt = new Date().toISOString();
  compare.location = { ...LOCATION };
  compare.results = {};
  compare.questions = COMPARE_QUESTIONS.map((q) => ({ id: q.id, text: q.text, truth: q.truth(compareFrozen) }));
  renderCompare();
}

function record(id, model, answerText, seconds, extra = {}) {
  const q = compare.questions.find((q) => q.id === id);
  const said = yesNo(answerText);
  const rec = { ts: new Date().toISOString(), frozen_at: compare.frozenAt, location: compare.location.name, data_time: compareFrozen.current.time, question_id: id, model, answer: answerText, said_yes: said, truth_yes: q.truth.answer, correct: said === q.truth.answer, time_s: +seconds.toFixed(1), evidence: q.truth.evidence, ...extra };
  (compare.results[id] ||= {})[model] = rec;
  compare.records.push(rec);
  renderCompare();
  return rec;
}

// --- On-device model: the page's own pipeline, a fresh session per question ---
async function runLocalCompare() {
  for (const q of compare.questions) {
    if (compare.results[q.id]?.local) continue;
    chatSession = null; askedBefore = false;            // fresh context, same as a first Ask
    logEntry("question", `[compare] ${q.text}`);
    const t0 = performance.now();
    let answer;
    try {
      const session = await ensureChatSession();
      answer = await runStagedAsk(session, q.text, compareFrozen);
      session.destroy?.();
    } catch (err) { answer = `(error) ${err.message}`; }
    chatSession = null;
    logEntry("answer", answer);
    record(q.id, "local", answer, (performance.now() - t0) / 1000);
  }
}

// --- view ---
const escHtml = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
function cell(rec, reveal) {
  if (!rec) return `<td class="cmp-pending">waiting…</td>`;
  const mark = reveal ? (rec.correct ? `<span class="cmp-ok">✓</span>` : `<span class="cmp-bad">✗</span>`) : "";
  return `<td>${mark} ${escHtml(rec.answer)}<div class="cmp-meta">${rec.time_s}s</div></td>`;
}
function renderCompare() {
  const el = document.getElementById("compare-body");
  if (!compare.questions.length) { el.innerHTML = `<p class="stub-note">Not run yet.</p>`; return; }
  const score = (m) => compare.questions.filter((q) => compare.results[q.id]?.[m]?.correct).length;
  const done = (m) => compare.questions.filter((q) => compare.results[q.id]?.[m]).length;
  const rows = compare.questions.map((q) => {
    const r = compare.results[q.id] || {}, reveal = !!(r.local && r.claude);
    return `<tr><td>${escHtml(q.text.replace(/ Start your answer with Yes or No\.$/, ""))}${reveal ? `<div class="cmp-meta">Correct: <b>${q.truth.answer ? "Yes" : "No"}</b> · ${escHtml(q.truth.evidence.join(", "))}</div>` : ""}</td>${cell(r.local, reveal)}${cell(r.claude, reveal)}</tr>`;
  }).join("");
  const both = done("local") === compare.questions.length && done("claude") === compare.questions.length;
  el.innerHTML = `<p class="stub-note">Frozen ${compare.location.name} forecast from ${compareFrozen.current.time}. Correct answers are hidden until both models have answered a question.${both ? ` <b>On-device ${score("local")}/${compare.questions.length} · Claude ${score("claude")}/${compare.questions.length}</b>` : ""}</p>
    <div class="cmp-wrap"><table class="cmp"><thead><tr><th>Question</th><th>On-device model</th><th>Claude (via WebMCP)</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

// --- Claude's side: extra WebMCP tools ---
WEBMCP_TOOLS.push(
  {
    name: "compare_get_question",
    description: "on-device-vs-Claude comparison: get the next question you haven't answered yet (null when all are done). Answer it from get_forecast data only (it reads the same frozen forecast the on-device model sees), then call compare_submit_answer.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
    run: async () => {
      if (!compareFrozen) throw new Error("No comparison running. A person must click 'Run comparison' first.");
      const q = compare.questions.find((q) => !compare.results[q.id]?.claude);
      if (!q) return { question: null, left: 0 };
      compare.claudeT0[q.id] ??= performance.now();
      return { id: q.id, question: q.text, location: compare.location.name, forecast_time: compareFrozen.current.time, left: compare.questions.filter((x) => !compare.results[x.id]?.claude).length };
    },
  },
  {
    name: "compare_submit_answer",
    description: "on-device-vs-Claude comparison: submit your 1-2 sentence answer (starting with Yes or No) for a question id. It appears on the page next to the on-device model's.",
    inputSchema: { type: "object", properties: { id: { type: "string" }, answer: { type: "string" } }, required: ["id", "answer"] },
    run: async ({ id, answer }) => {
      if (!compare.questions.find((q) => q.id === id)) throw new Error(`Unknown question id "${id}"`);
      if (compare.results[id]?.claude) throw new Error("Already answered");
      record(id, "claude", String(answer), (performance.now() - (compare.claudeT0[id] ?? performance.now())) / 1000);
      return { ok: true, left: compare.questions.filter((q) => !compare.results[q.id]?.claude).length };
    },
  }
);
window.compareRecords = () => compare.records;

document.getElementById("compare-run").addEventListener("click", async (e) => {
  const btn = e.currentTarget; btn.disabled = true;
  try {
    freezeCompare();
    if (promptOk) await runLocalCompare();
    else document.getElementById("compare-body").insertAdjacentHTML("afterbegin", `<p class="stub-note">No on-device model here, so only Claude's column will fill.</p>`);
  } catch (err) { alert(err.message); }
  finally { btn.disabled = false; }
});
renderCompare();
