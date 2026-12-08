// Gov GIS Job Matcher: loads data/jobs.json (built by the GitHub Action) and filters it in the browser.

// --- Defaults, current filters, and saved searches ---
const DEFAULTS = { titles: "", locations: "TX, Texas", remote: true, paymin: "", paymax: "", nopay: true,
                   score: 15, sort: "score", sectors: null, sources: null };
const STORE_KEY = "gov-job-matcher-filters";
const SAVED_KEY = "gov-job-matcher-saved";
let state = loadInitialState();
let saved = JSON.parse(localStorage.getItem(SAVED_KEY) || "[]");  // [{name, filters, seen: [ids]}]
let activeSaved = null;   // name of the saved search currently loaded
let newIds = new Set();   // jobs that are new since the active saved search was last viewed
let jobs = [];
let titleTree = null;

const $ = (id) => document.getElementById(id);
const splitList = (s) => s.split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
const money = (n) => (n ? "$" + Math.round(n).toLocaleString() : "");
const escapeHtml = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// --- Start-up filters: a search link (#q=...) wins, then this browser's last filters, then defaults ---
function loadInitialState() {
  const fromLink = new URLSearchParams(location.hash.slice(1)).get("q");
  if (fromLink) {
    try { return { ...DEFAULTS, ...JSON.parse(decodeURIComponent(escape(atob(fromLink)))) }; } catch { /* bad link: ignore */ }
  }
  return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(STORE_KEY) || "{}") };
}

// --- Load (or reload) the data file, then rebuild the page ---
async function loadData() {
  $("meta").textContent = "Loading…";
  try {
    const data = await (await fetch(`data/jobs.json?t=${Date.now()}`, { cache: "no-store" })).json();
    jobs = data.jobs || [];
    $("meta").textContent = `${jobs.length} jobs · data updated ${new Date(data.generated).toLocaleString()} (refreshes 6 AM and 4 PM Central)`;
    $("health-list").innerHTML = (data.sources || []).map((s) => s.ok
      ? `<li>${escapeHtml(s.source)}: ${s.kept} kept of ${s.fetched}</li>`
      : `<li class="bad">${escapeHtml(s.source)}: failed (${escapeHtml(s.error)})</li>`).join("");
    buildChecks("f-sectors", "sectors", "sector");
    buildChecks("f-sources", "sources", "source");
    syncInputs();
    renderSaved();
    render();
  } catch {
    $("meta").textContent = "No data yet. Run the 'Fetch jobs' workflow once in the Actions tab.";
  }
}

// --- Checkbox groups for sector and source (all checked unless the search says otherwise) ---
function buildChecks(containerId, key, field) {
  const values = [...new Set(jobs.map((j) => j[field]))].sort();
  const chosen = state[key] || values;
  $(containerId).innerHTML = values.map((v) => `<label class="inline"><input type="checkbox" value="${escapeHtml(v)}"
      ${chosen.includes(v) ? "checked" : ""}> ${escapeHtml(v)} <small>(${jobs.filter((j) => j[field] === v).length})</small></label>`).join("");
}

// --- Push the current state into the form fields ---
function syncInputs() {
  for (const [key, id] of Object.entries(TEXT_FIELDS)) $(id).value = state[key];
  for (const [key, id] of Object.entries(CHECK_FIELDS)) $(id).checked = state[key];
}

// --- Wire inputs to state (done once) ---
const TEXT_FIELDS = { titles: "f-titles", locations: "f-locations", paymin: "f-paymin", paymax: "f-paymax", score: "f-score", sort: "f-sort" };
const CHECK_FIELDS = { remote: "f-remote", nopay: "f-nopay" };
for (const [key, id] of Object.entries(TEXT_FIELDS)) $(id).addEventListener("input", () => { state[key] = $(id).value; changed(); });
for (const [key, id] of Object.entries(CHECK_FIELDS)) $(id).addEventListener("change", () => { state[key] = $(id).checked; changed(); });
for (const [key, id] of [["sectors", "f-sectors"], ["sources", "f-sources"]]) {
  $(id).addEventListener("change", () => { state[key] = [...$(id).querySelectorAll("input:checked")].map((i) => i.value); changed(); });
}
$("f-reset").addEventListener("click", () => { state = { ...DEFAULTS }; activeSaved = null; newIds = new Set(); buildChecks("f-sectors", "sectors", "sector"); buildChecks("f-sources", "sources", "source"); syncInputs(); changed(); });
$("refresh").addEventListener("click", () => refreshActive());
$("save-search").addEventListener("click", saveSearch);
$("copy-link").addEventListener("click", copyLink);

// --- Any filter change: remember it in this browser and redraw ---
function changed() {
  localStorage.setItem(STORE_KEY, JSON.stringify(state));
  render();
  renderSaved();
}

// --- Filter test for one job against a given set of filters ---
function passes(job, st, tree) {
  if (!matchBoolean(tree, job.title)) return false;

  // Location: any listed place matches, or the job is remote and remote is allowed
  const locs = splitList(st.locations);
  const placeText = job.locations.join(" | ").toLowerCase();
  const placeOk = !locs.length || locs.some((l) => placeText.includes(l));
  if (!placeOk && !(st.remote && job.remote)) return false;

  // Pay: compare against the posted range; missing pay passes only if allowed
  const min = Number(st.paymin) || 0, max = Number(st.paymax) || Infinity;
  if (!job.pay_min && !job.pay_max) { if (!st.nopay) return false; }
  else if ((job.pay_max || job.pay_min) < min || (job.pay_min || job.pay_max) > max) return false;

  if (job.score < Number(st.score)) return false;
  if (st.sectors && !st.sectors.includes(job.sector)) return false;
  if (st.sources && !st.sources.includes(job.source)) return false;
  return true;
}

// --- Parse a title query safely; returns [tree, errorMessage] ---
function safeParse(query) {
  try { return [parseBoolean(query || ""), ""]; } catch (e) { return [null, e.message]; }
}

// --- Saved searches: save, load, delete, and count new jobs for each ---
function saveSearch() {
  const name = $("save-name").value.trim() || prompt("Name this search:");
  if (!name) return;
  const ids = jobs.filter((j) => passes(j, state, titleTree)).map((j) => j.id);
  saved = saved.filter((s) => s.name !== name).concat([{ name, filters: { ...state }, seen: ids }]);
  activeSaved = name;
  newIds = new Set();
  persistSaved();
  $("save-name").value = "";
  render();
}

function loadSaved(name) {
  const s = saved.find((x) => x.name === name);
  if (!s) return;
  state = { ...DEFAULTS, ...s.filters };
  activeSaved = name;
  const [tree] = safeParse(state.titles);
  const matches = jobs.filter((j) => passes(j, state, tree)).map((j) => j.id);
  // Highlight anything that wasn't in this search's results last time, then mark all as seen
  newIds = new Set(matches.filter((id) => !s.seen.includes(id)));
  s.seen = matches;
  persistSaved();
  buildChecks("f-sectors", "sectors", "sector");
  buildChecks("f-sources", "sources", "source");
  syncInputs();
  changed();
}

function deleteSaved(name) {
  saved = saved.filter((s) => s.name !== name);
  if (activeSaved === name) activeSaved = null;
  persistSaved();
}

// Refresh: reload the latest data file, then re-run the active saved search so new jobs are flagged
async function refreshActive() {
  await loadData();
  if (activeSaved) loadSaved(activeSaved);
}

function persistSaved() { localStorage.setItem(SAVED_KEY, JSON.stringify(saved)); renderSaved(); }

function renderSaved() {
  if (!saved.length) { $("saved-list").innerHTML = `<li class="muted">None yet. Set filters, name it, and click Save.</li>`; return; }
  $("saved-list").innerHTML = saved.map((s) => {
    const [tree] = safeParse(s.filters.titles);
    const fresh = jobs.filter((j) => passes(j, { ...DEFAULTS, ...s.filters }, tree) && !s.seen.includes(j.id)).length;
    return `<li class="${s.name === activeSaved ? "active" : ""}">
      <button class="link" data-load="${escapeHtml(s.name)}">${escapeHtml(s.name)}</button>
      ${fresh ? `<span class="tag new">${fresh} new</span>` : ""}
      <button class="x" title="Delete" data-del="${escapeHtml(s.name)}">×</button></li>`;
  }).join("");
  $("saved-list").querySelectorAll("[data-load]").forEach((b) => b.onclick = () => loadSaved(b.dataset.load));
  $("saved-list").querySelectorAll("[data-del]").forEach((b) => b.onclick = () => deleteSaved(b.dataset.del));
}

// --- Shareable link: the whole search packed into the URL, so it works on any computer ---
function copyLink() {
  const packed = btoa(unescape(encodeURIComponent(JSON.stringify(state))));
  const url = `${location.origin}${location.pathname}#q=${packed}`;
  history.replaceState(null, "", url);
  navigator.clipboard?.writeText(url).then(
    () => { $("copy-link").textContent = "Link copied ✓"; setTimeout(() => ($("copy-link").textContent = "Copy search link"), 2000); },
    () => prompt("Copy this link:", url));
}

// --- Sort, then draw the result cards ---
function render() {
  $("f-score-val").textContent = state.score;
  const [tree, err] = safeParse(state.titles);
  $("title-error").textContent = err ? `Search error: ${err}` : "";
  if (err) return;
  titleTree = tree;

  const sorters = {
    score: (a, b) => b.score - a.score,
    pay: (a, b) => (b.pay_max || 0) - (a.pay_max || 0),
    posted: (a, b) => (b.posted || "").localeCompare(a.posted || ""),
    closes: (a, b) => (a.closes || "9999").localeCompare(b.closes || "9999"),
  };
  // New jobs float to the top within the chosen sort
  const shown = jobs.filter((j) => passes(j, state, tree))
    .sort((a, b) => (newIds.has(b.id) - newIds.has(a.id)) || sorters[state.sort](a, b));
  const newCount = shown.filter((j) => newIds.has(j.id)).length;
  $("count").textContent = `${shown.length} of ${jobs.length} jobs match` +
    (activeSaved ? ` · saved search "${activeSaved}"${newCount ? `, ${newCount} new since last time` : ""}` : "");

  $("results").innerHTML = shown.slice(0, 300).map((j) => `
    <li class="job ${newIds.has(j.id) ? "is-new" : ""}">
      <h3>${newIds.has(j.id) ? `<span class="tag new">NEW</span> ` : ""}<a href="${escapeHtml(j.url)}" target="_blank" rel="noopener">${escapeHtml(j.title)}</a></h3>
      <div class="sub">${escapeHtml(j.organization || j.source)} · ${escapeHtml(j.locations.slice(0, 3).join("; ") || "Location not listed")}${j.locations.length > 3 ? ` +${j.locations.length - 3} more` : ""}${j.remote ? " · Remote" : ""}</div>
      <div class="sub">${j.pay_min ? `${money(j.pay_min)} – ${money(j.pay_max)}` : "Pay not listed"}${j.grade && j.grade !== "-/" ? ` · ${escapeHtml(j.grade)}` : ""}${j.closes ? ` · closes ${escapeHtml(j.closes)}` : ""}</div>
      <div class="tags"><span class="tag score">${j.score}</span><span class="tag">${escapeHtml(j.sector)}</span><span class="tag">${escapeHtml(j.source)}</span>
        ${j.matched_terms.map((t) => `<span class="tag ${t.startsWith("-") ? "neg" : ""}">${escapeHtml(t)}</span>`).join("")}</div>
      ${j.summary ? `<p>${escapeHtml(j.summary.slice(0, 280))}…</p>` : ""}
    </li>`).join("");
}

loadData();
