"""Fetch government GIS job postings, score them against the resume terms in
config.json, and write docs/data/jobs.json for the GitHub Pages site.

Runs on a schedule in GitHub Actions. Needs two repository secrets for USAJobs:
USAJOBS_API_KEY and USAJOBS_EMAIL. Each source fails on its own without
stopping the others, and failures are recorded in the output file.
"""

import json
import os
import re
import sys
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urljoin, urlparse, quote
from urllib.robotparser import RobotFileParser
from xml.etree import ElementTree

import requests
from bs4 import BeautifulSoup

# --- Paths and shared HTTP settings ---
ROOT = Path(__file__).resolve().parent.parent
CONFIG_PATH = ROOT / "config.json"
OUTPUT_PATH = ROOT / "docs" / "data" / "jobs.json"
TIMEOUT = 30
HEADERS = {
    "User-Agent": "gov-job-matcher/1.0 (personal job search; +https://github.com/polsiadab/jobsearch)",
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
}


# --- robots.txt: skip any URL a site asks crawlers not to fetch ---
_robots_cache = {}


def allowed_by_robots(url):
    parts = urlparse(url)
    base = f"{parts.scheme}://{parts.netloc}"
    if base not in _robots_cache:
        rp = RobotFileParser()
        try:
            resp = requests.get(base + "/robots.txt", headers=HEADERS, timeout=TIMEOUT)
            rp.parse(resp.text.splitlines() if resp.status_code == 200 else [])
        except requests.RequestException:
            rp.parse([])  # no robots.txt reachable: treat as allowed
        _robots_cache[base] = rp
    return _robots_cache[base].can_fetch("*", url)


def polite_get(url, **kwargs):
    """GET that refuses URLs disallowed by robots.txt."""
    if not allowed_by_robots(url):
        raise RuntimeError(f"robots.txt disallows {url}")
    resp = requests.get(url, headers=HEADERS, timeout=TIMEOUT, **kwargs)
    resp.raise_for_status()
    return resp


# --- Small text helpers ---
def clean_text(html_or_text):
    """Strip HTML tags and collapse whitespace."""
    text = BeautifulSoup(html_or_text or "", "html.parser").get_text(" ")
    return re.sub(r"\s+", " ", text).strip()


def has_term(text, term, whole_word=False):
    """Match at a word start so 'army' doesn't hit 'harmony'. Prefixes like
    'cartograph' still match 'cartographer' unless whole_word is set."""
    tail = r"(?![a-z0-9])" if whole_word else ""
    return re.search(r"(?<![a-z0-9])" + re.escape(term.lower()) + tail, text.lower()) is not None


# --- Pay normalization: turn hourly/biweekly pay into yearly numbers ---
PAY_MULTIPLIER = {"PA": 1, "PH": 2080, "BW": 26, "PM": 12, "WC": 1}


def to_annual(amount, interval_code):
    try:
        value = float(amount)
    except (TypeError, ValueError):
        return None
    return round(value * PAY_MULTIPLIER.get(interval_code, 1)) if value else None


def parse_pay_from_text(text):
    """Find a '$52,000 - $62,000' or '$25.50/hr' style range in free text."""
    amounts = [float(a.replace(",", "")) for a in re.findall(r"\$\s?(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)", text)]
    amounts = [a for a in amounts if a >= 10]
    if not amounts:
        return None, None
    hourly = re.search(r"(?i)(per hour|/\s?hr|hourly)", text) and max(amounts) < 200
    if hourly:
        amounts = [a * 2080 for a in amounts]
    amounts = [a for a in amounts if 15000 <= a <= 400000]
    if not amounts:
        return None, None
    return round(min(amounts)), round(max(amounts))


# --- Scoring: add points for resume terms, subtract for out-of-reach titles ---
def score_job(job, scoring):
    title = job["title"].lower()
    body = f"{job['title']} {job.get('summary', '')}".lower()
    score, hits = 0, []

    # Title terms: only the best-matching one counts, so "GIS Analyst" doesn't double count "GIS"
    best_title = max(((pts, t) for t, pts in scoring["title_terms"].items() if has_term(title, t)), default=None)
    if best_title:
        score += best_title[0]
        hits.append(best_title[1])

    # Skill terms: each one found anywhere in the posting adds its points
    for term, pts in scoring["skill_terms"].items():
        if has_term(body, term):
            score += pts
            hits.append(term)

    # Negative title terms: seniority levels that are likely a reach right now
    for term, pts in scoring.get("negative_title_terms", {}).items():
        if has_term(title, term):
            score += pts
            hits.append(f"-{term}")

    return max(score, 0), hits


# --- Sector tagging: first matching rule wins, otherwise the source's default ---
def assign_sector(job, rules, default):
    text = f"{job.get('organization', '')} {job['title']}"
    for rule in rules:
        if any(has_term(text, p, whole_word=True) for p in rule["patterns"]):
            return rule["sector"]
    return default


# --- USAJobs: official API, paged, de-duplicated by posting id ---
def fetch_usajobs(cfg):
    api_key = os.environ.get("USAJOBS_API_KEY")
    email = os.environ.get("USAJOBS_EMAIL")
    if not api_key or not email:
        raise RuntimeError("USAJOBS_API_KEY / USAJOBS_EMAIL secrets are not set")

    headers = {"Host": "data.usajobs.gov", "User-Agent": email, "Authorization-Key": api_key}
    jobs = {}

    for query in cfg["queries"]:
        params = {k: v for k, v in query.items() if k != "name"}
        params["ResultsPerPage"] = 500
        for page in range(1, cfg.get("max_pages_per_query", 5) + 1):
            params["Page"] = page
            resp = requests.get("https://data.usajobs.gov/api/search", headers=headers, params=params, timeout=TIMEOUT)
            resp.raise_for_status()
            result = resp.json()["SearchResult"]
            items = result.get("SearchResultItems", [])

            # Convert each API record into the common job shape
            for item in items:
                d = item["MatchedObjectDescriptor"]
                pay = (d.get("PositionRemuneration") or [{}])[0]
                details = d.get("UserArea", {}).get("Details", {})
                locations = [loc.get("LocationName", "") for loc in d.get("PositionLocation", [])]
                jobs[item["MatchedObjectId"]] = {
                    "id": f"usajobs-{item['MatchedObjectId']}",
                    "source": "USAJobs",
                    "title": d.get("PositionTitle", ""),
                    "organization": f"{d.get('DepartmentName', '')} - {d.get('OrganizationName', '')}".strip(" -"),
                    "locations": locations,
                    "remote": bool(details.get("RemoteIndicator")) or any("anywhere" in l.lower() for l in locations),
                    "pay_min": to_annual(pay.get("MinimumRange"), pay.get("RateIntervalCode")),
                    "pay_max": to_annual(pay.get("MaximumRange"), pay.get("RateIntervalCode")),
                    "grade": f"{(d.get('JobGrade') or [{}])[0].get('Code', '')}-{details.get('LowGrade', '')}/{details.get('HighGrade', '')}",
                    "posted": (d.get("PublicationStartDate") or "")[:10],
                    "closes": (d.get("ApplicationCloseDate") or "")[:10],
                    "url": d.get("PositionURI", ""),
                    "summary": clean_text(f"{d.get('QualificationSummary', '')} {details.get('JobSummary', '')} {' '.join(details.get('MajorDuties', []) or [])}")[:4000],
                    "default_sector": "Federal",
                }

            # Stop paging once a page comes back short
            if len(items) < 500:
                break

    return list(jobs.values())


# --- RSS boards: standard <item> elements ---
def fetch_rss(board, url=None):
    root = ElementTree.fromstring(polite_get(url or board["url"]).content)
    items = root.findall(".//item")
    if not items:
        raise RuntimeError("feed has no items")

    jobs = []
    for it in items:
        title = clean_text(it.findtext("title"))
        summary = clean_text(it.findtext("description") or "")
        jobs.append(board_job(board, title, it.findtext("link") or "", summary, (it.findtext("pubDate") or "")[:16]))
    return jobs


# --- HTML boards: collect links whose URL matches link_pattern, following "next page" links ---
def fetch_html(board, url=None, link_pattern=None):
    url = url or board["url"]
    pattern = re.compile(link_pattern or board["link_pattern"])
    jobs, seen = [], set()

    for _ in range(board.get("max_pages", 3)):
        soup = BeautifulSoup(polite_get(url).text, "html.parser")

        for a in soup.find_all("a", href=True):
            href = urljoin(url, a["href"])
            title = clean_text(a.get_text())
            # Skip nav links, duplicates, and anchors with no readable title
            if not pattern.search(href) or href in seen or len(title) < 6:
                continue
            seen.add(href)
            # Use the surrounding block's text as a summary (often holds org, pay, location)
            container = a.find_parent(["li", "tr", "article"])
            summary = clean_text(container.get_text(" ")) if container else ""
            jobs.append(board_job(board, title, href, summary[:1500], ""))

        # Find a "next page" link; stop when there isn't one
        nxt = soup.find("a", rel="next") or soup.find("a", string=re.compile(r"(?i)^\s*(next|»|›)"))
        if not nxt or not nxt.get("href"):
            break
        url = urljoin(url, nxt["href"])

    if not jobs:
        raise RuntimeError("no links matched link_pattern; the page layout may have changed")
    return jobs


# --- Optional detail pass: open each posting to get pay, location and full text ---
def enrich_from_detail(job, board):
    try:
        soup = BeautifulSoup(polite_get(job["url"]).text, "html.parser")
        main = soup.find("main") or soup.find("article") or soup.body or soup
        text = clean_text(main.get_text(" "))[:6000]
    except Exception:
        return job  # keep the list-page version if the detail page fails
    fresh = board_job(board, job["title"], job["url"], text, job["posted"])
    # Keep list-page values where the detail page found nothing
    for key in ("pay_min", "pay_max"):
        fresh[key] = fresh[key] or job[key]
    if job["locations"] and job["locations"] != [board.get("default_location")]:
        fresh["locations"] = job["locations"]
    return fresh


STREET_WORDS = {"drive", "dr", "street", "st", "avenue", "ave", "road", "rd", "blvd", "suite", "lane", "ln", "hwy", "parkway", "pkwy", "way", "texas", "the", "in", "of", "located"}


def find_texas_city(text):
    """Return the first 'City, TX' mention, skipping street-address fragments like 'Kurth Drive Lufkin'."""
    for m in re.finditer(r"\b((?:[A-Za-z]+ ){0,2}[A-Za-z]+),\s*(?:TX|Texas)\b", text):
        words = m.group(1).split()
        # Drop leading words up to and including any street/filler word
        while words and any(w.lower() in STREET_WORDS for w in words):
            words = words[1:]
        if words and words[0][0].isupper():
            return " ".join(words).title() + ", TX"
    return None


def board_job(board, title, url, summary, posted):
    """Build the common job shape for a non-USAJobs board."""
    pay_min, pay_max = parse_pay_from_text(f"{title} {summary}")
    loc_match = find_texas_city(summary)
    return {
        "id": f"{board['name']}|{url}",
        "source": board["name"],
        "title": title,
        "organization": "",
        "locations": [loc_match] if loc_match else ([board["default_location"]] if board.get("default_location") else []),
        "remote": bool(re.search(r"(?i)\bremote\b", summary)),
        "pay_min": pay_min,
        "pay_max": pay_max,
        "grade": "",
        "posted": posted,
        "closes": "",
        "url": url,
        "summary": summary,
        "default_sector": board.get("sector", "Other"),
    }


# --- Workday career sites (Austin, Dallas, Texas A&M System incl. TDEM) ---
# Workday rate-limits scripted searches (HTTP 429), so this reads the sitemap each site
# publishes for crawlers in its robots.txt. Titles and locations come from the job URLs.
def fetch_workday(board, terms):
    host, site = board["host"], board["site"]
    xml = polite_get(f"https://{host}/{site}/siteMap.xml").content
    ns = {"sm": "http://www.sitemaps.org/schemas/sitemap/0.9"}
    jobs = []
    for node in ElementTree.fromstring(xml).findall(".//sm:url", ns):
        url = node.findtext("sm:loc", "", ns)
        m = re.search(r"/job/([^/]+)/([^/]+?)_[A-Z0-9-]+/?$", url)
        if not m:
            continue
        # URL pieces look like /job/College-Station-TX/GIS-Analyst-II_R-012345
        place = m.group(1).replace("-", " ")
        title = re.sub(r"\s+", " ", re.sub(r"-{2,}", " \x00 ", m.group(2)).replace("-", " ").replace("\x00", "-")).strip()
        job = board_job(board, title, url, "", (node.findtext("sm:lastmod", "", ns) or "")[:10])
        job["organization"] = board.get("organization", board["name"])
        # City sites put the department in the URL, so use the board's fixed city when given
        job["locations"] = [board.get("fixed_location") or (place if re.search(r"\b(TX|Texas)$", place) else f"{place}, TX")]
        jobs.append(job)
    if not jobs:
        raise RuntimeError("sitemap had no job URLs")
    return jobs


# --- Greenhouse job boards (e.g. City of Fort Worth): official public API ---
def fetch_greenhouse(board, terms):
    resp = requests.get(f"https://boards-api.greenhouse.io/v1/boards/{board['token']}/jobs", params={"content": "true"}, timeout=TIMEOUT)
    resp.raise_for_status()
    jobs = []
    for g in resp.json().get("jobs", []):
        text = clean_text(BeautifulSoup(g.get("content", ""), "html.parser").get_text())  # content is HTML-escaped HTML
        job = board_job(board, g["title"], g["absolute_url"], text[:6000], (g.get("updated_at") or "")[:10])
        job["organization"] = board.get("organization", board["name"])
        if g.get("location", {}).get("name"):
            job["locations"] = [g["location"]["name"]]
        jobs.append(job)
    return jobs


# --- SAP SuccessFactors career sites (CPS Energy, Texas HHS): keyword feed at /feeds/<term>/
# (their /services/ RSS path is blocked in robots.txt, so it isn't used) ---
def fetch_successfactors(board, terms):
    jobs = {}
    for term in board.get("search_terms", terms):
        url = f"https://{board['host']}/feeds/{quote(term)}/?locale=en_US"
        try:
            for job in fetch_rss(board, url):
                jobs.setdefault(job["url"], job)
        except RuntimeError as exc:
            if "no items" not in str(exc):
                raise
    for job in jobs.values():
        job["organization"] = board.get("organization", board["name"])
        # Titles look like "GIS Specialist (San Antonio, TX, US, 78215)": split out the place
        m = re.match(r"(.+?)\s*\(([^,()]+),\s*([A-Z]{2})[^)]*\)\s*$", job["title"])
        if m:
            job["title"], job["locations"] = m.group(1), [f"{m.group(2)}, {m.group(3)}"]
    return list(jobs.values())


# --- Job alert emails, read by the Google Apps Script in apps-script/Code.gs ---
# The script's web app URL (with ?key=...) is stored in the EMAIL_FEED_URL secret.
def fetch_email_alerts(board, terms):
    feed_url = os.environ.get("EMAIL_FEED_URL")
    if not feed_url:
        raise RuntimeError("EMAIL_FEED_URL secret is not set (see README: Email alerts)")
    data = requests.get(feed_url, timeout=120).json()  # Google redirects once; requests follows it
    if "error" in data:
        raise RuntimeError(f"Apps Script said: {data['error']}")

    jobs = []
    for item in data.get("jobs", []):
        # Name the source after the site that sent the alert
        host = urlparse(item["url"]).netloc
        site = ("GovernmentJobs" if "governmentjobs" in host else
                "Workday: " + host.split(".")[0] if "myworkday" in host else item.get("sender") or host)
        job = board_job({**board, "name": f"Email alert - {site}"}, item["title"], item["url"],
                        item.get("context", ""), item.get("received", ""))
        # Employer is usually the first chunk of text after the title (e.g. "Bexar County, TX ...")
        job["organization"] = re.split(r"\s{2,}|\$|,", item.get("context", ""))[0][:80].strip()
        jobs.append(job)
    return jobs


PLATFORMS = {"email_alerts": fetch_email_alerts, "workday": fetch_workday, "greenhouse": fetch_greenhouse, "successfactors": fetch_successfactors}


def fetch_board(board, terms=()):
    if board["type"] in PLATFORMS:
        return PLATFORMS[board["type"]](board, terms)
    return fetch_classic_board(board)


def fetch_classic_board(board):
    """Try the board's main method, then its HTML fallback, then optionally open each posting."""
    try:
        jobs = fetch_rss(board) if board["type"] == "rss" else fetch_html(board)
    except Exception:
        fb = board.get("fallback_html")
        if not fb:
            raise
        jobs = fetch_html(board, fb["url"], fb["link_pattern"])
    if board.get("fetch_details"):
        jobs = [enrich_from_detail(j, board) for j in jobs[:60]]
    return jobs


# --- Main: run every source, score, tag, and write the JSON file ---
def main():
    config = json.loads(CONFIG_PATH.read_text())
    scoring = config["scoring"]
    all_jobs, source_status = [], []

    # Collect from every enabled source, recording success or failure for each
    sources = []
    if config["usajobs"].get("enabled"):
        sources.append(("USAJobs", lambda: fetch_usajobs(config["usajobs"]), False))
    for board in config["boards"]:
        if not board.get("enabled", True):
            continue
        sources.append((board["name"], lambda b=board: fetch_board(b, config.get("search_terms", ["GIS"])), board.get("require_keyword", False)))

    for name, fetcher, require_keyword in sources:
        try:
            jobs = fetcher()
            kept = 0
            for job in jobs:
                job["score"], job["matched_terms"] = score_job(job, scoring)
                # On general boards (all county jobs), keep only postings with some GIS-related hit
                if require_keyword and not any(not t.startswith("-") for t in job["matched_terms"]):
                    continue
                job["sector"] = assign_sector(job, config["sector_rules"], job.pop("default_sector"))
                all_jobs.append(job)
                kept += 1
            source_status.append({"source": name, "ok": True, "fetched": len(jobs), "kept": kept})
            print(f"[ok]   {name}: fetched {len(jobs)}, kept {kept}")
        except Exception as exc:  # one broken source shouldn't stop the rest
            source_status.append({"source": name, "ok": False, "error": str(exc)[:300]})
            print(f"[fail] {name}: {exc}", file=sys.stderr)

    # Trim long summaries to keep the page fast, then sort best match first
    for job in all_jobs:
        job["summary"] = job["summary"][:600]
    all_jobs.sort(key=lambda j: j["score"], reverse=True)

    # Write the output the static page reads
    OUTPUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    OUTPUT_PATH.write_text(json.dumps({
        "generated": datetime.now(timezone.utc).isoformat(timespec="minutes"),
        "sources": source_status,
        "jobs": all_jobs,
    }, indent=1))
    print(f"Wrote {len(all_jobs)} jobs to {OUTPUT_PATH}")

    # Fail the run only if every source failed, so a single broken scraper doesn't hide new jobs
    if source_status and not any(s["ok"] for s in source_status):
        sys.exit(1)


if __name__ == "__main__":
    main()
