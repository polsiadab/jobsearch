// Gov GIS Job Matcher: loads data/jobs.json (built by the GitHub Action) and filters it in the browser.

// --- Defaults and saved filter state (kept in this browser only) ---
const DEFAULTS = { titles: "", locations: "TX, Texas", remote: true, paymin: "", paymax: "", nopay: true,
                   score: 15, sort: "score", sectors: null, sources: null };
const STORE_KEY = "gov-job-matcher-filters";
let state = { ...DEFAULTS, ...JSON.parse(localStorage.getItem(STORE_KEY) || "{}") };
let jobs = [];

const $ = (id) => document.getElementById(id);
const splitList = (s) => s.split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
const money = (n) => (n ? "$" + Math.round(n).toLocaleString() : "");
const escapeHtml = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// --- Load the data file, then build the checkbox filters from what's in it ---
fetch("data/jobs.json", { cache: "no-store" })
  .then((r) => r.json())
  .then((data) => {
    jobs = data.jobs || [];
    $("meta").textContent = `${jobs.length} jobs · updated ${new Date(data.generated).toLocaleString()}`;
    $("health-list").innerHTML = (data.sources || []).map((s) => s.ok
      ? `<li>${escapeHtml(s.source)}: ${s.kept} kept of ${s.fetched}</li>`
      : `<li class="bad">${escapeHtml(s.source)}: failed (${escapeHtml(s.error)})</li>`).join("");
    buildChecks("f-sectors", "sectors", [...new Set(jobs.map((j) => j.sector))].sort());
    buildChecks("f-sources", "sources", [...new Set(jobs.map((j) => j.source))].sort());
    bindInputs();
    render();
  })
  .catch(() => { $("meta").textContent = "No data yet. Run the 'Fetch jobs' workflow once in the Actions tab."; });

// --- Checkbox groups for sector and source (all checked by default) ---
function buildChecks(containerId, key, values) {
  if (!state[key]) state[key] = values;
  $(containerId).innerHTML = values.map((v) => `<label class="inline"><input type="checkbox" value="${escapeHtml(v)}"
      ${state[key].includes(v) ? "checked" : ""}> ${escapeHtml(v)} <small>(${jobs.filter((j) => j[key === "sectors" ? "sector" : "source"] === v).length})</small></label>`).join("");
  $(containerId).addEventListener("change", () => {
    state[key] = [...$(containerId).querySelectorAll("input:checked")].map((i) => i.value);
    save();
  });
}

// --- Wire the text, number, and checkbox inputs to state ---
function bindInputs() {
  const fields = { titles: "f-titles", locations: "f-locations", paymin: "f-paymin", paymax: "f-paymax", score: "f-score", sort: "f-sort" };
  for (const [key, id] of Object.entries(fields)) {
    $(id).value = state[key];
    $(id).addEventListener("input", () => { state[key] = $(id).value; save(); });
  }
  for (const [key, id] of Object.entries({ remote: "f-remote", nopay: "f-nopay" })) {
    $(id).checked = state[key];
    $(id).addEventListener("change", () => { state[key] = $(id).checked; save(); });
  }
  $("f-reset").addEventListener("click", () => { localStorage.removeItem(STORE_KEY); location.reload(); });
}

function save() { localStorage.setItem(STORE_KEY, JSON.stringify(state)); render(); }

// --- Filter test for one job against the current state ---
function passes(job) {
  const titles = splitList(state.titles), locs = splitList(state.locations);
  if (titles.length && !titles.some((t) => job.title.toLowerCase().includes(t))) return false;

  // Location: any listed place matches, or the job is remote and remote is allowed
  const placeText = job.locations.join(" | ").toLowerCase();
  const placeOk = !locs.length || locs.some((l) => placeText.includes(l));
  if (!placeOk && !(state.remote && job.remote)) return false;

  // Pay: compare against the posted range; missing pay passes only if allowed
  const min = Number(state.paymin) || 0, max = Number(state.paymax) || Infinity;
  if (!job.pay_min && !job.pay_max) { if (!state.nopay) return false; }
  else if ((job.pay_max || job.pay_min) < min || (job.pay_min || job.pay_max) > max) return false;

  if (job.score < Number(state.score)) return false;
  if (state.sectors && !state.sectors.includes(job.sector)) return false;
  if (state.sources && !state.sources.includes(job.source)) return false;
  return true;
}

// --- Sort, then draw the result cards ---
function render() {
  $("f-score-val").textContent = state.score;
  const sorters = {
    score: (a, b) => b.score - a.score,
    pay: (a, b) => (b.pay_max || 0) - (a.pay_max || 0),
    posted: (a, b) => (b.posted || "").localeCompare(a.posted || ""),
    closes: (a, b) => (a.closes || "9999").localeCompare(b.closes || "9999"),
  };
  const shown = jobs.filter(passes).sort(sorters[state.sort]);
  $("count").textContent = `${shown.length} of ${jobs.length} jobs match`;
  $("results").innerHTML = shown.slice(0, 300).map((j) => `
    <li class="job">
      <h3><a href="${escapeHtml(j.url)}" target="_blank" rel="noopener">${escapeHtml(j.title)}</a></h3>
      <div class="sub">${escapeHtml(j.organization || j.source)} · ${escapeHtml(j.locations.slice(0, 3).join("; ") || "Location not listed")}${j.locations.length > 3 ? ` +${j.locations.length - 3} more` : ""}${j.remote ? " · Remote" : ""}</div>
      <div class="sub">${j.pay_min ? `${money(j.pay_min)} – ${money(j.pay_max)}` : "Pay not listed"}${j.grade && j.grade !== "-/" ? ` · ${escapeHtml(j.grade)}` : ""}${j.closes ? ` · closes ${escapeHtml(j.closes)}` : ""}</div>
      <div class="tags"><span class="tag score">${j.score}</span><span class="tag">${escapeHtml(j.sector)}</span><span class="tag">${escapeHtml(j.source)}</span>
        ${j.matched_terms.map((t) => `<span class="tag ${t.startsWith("-") ? "neg" : ""}">${escapeHtml(t)}</span>`).join("")}</div>
      ${j.summary ? `<p>${escapeHtml(j.summary.slice(0, 280))}…</p>` : ""}
    </li>`).join("");
}
