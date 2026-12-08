# Gov GIS Job Matcher

A free job search page for government GIS roles. A scheduled GitHub Action pulls postings from USAJobs and a few Texas public-sector boards, scores each one against resume keywords, and saves the results to `docs/data/jobs.json`. The GitHub Pages site filters them in your browser by pay, location, title, sector, source and match score. Nothing to install.

## One-time setup

1. **Get a free USAJobs API key** at https://developer.usajobs.gov/apirequest/ (it arrives by email).
2. **Add two repository secrets** under Settings → Secrets and variables → Actions → New repository secret:
   - `USAJOBS_API_KEY`: the key from step 1
   - `USAJOBS_EMAIL`: the email you used to request it
3. **Turn on Pages** under Settings → Pages: Source = "Deploy from a branch", Branch = `main`, folder = `/docs`.
4. **Run it once** under Actions → "Fetch jobs" → Run workflow. After that it runs at 6 AM and 4 PM Central.

The site will be at `https://<your-username>.github.io/gov-job-matcher/`.

## Changing what it looks for

Everything lives in `config.json`:

- `usajobs.queries`: USAJobs searches. Any parameter from the [search API](https://developer.usajobs.gov/API-Reference/GET-api-Search) works, such as `JobCategoryCode`, `Keyword`, `LocationName`, `Radius`.
- `boards`: local boards. `type` is `rss` or `html`. For `html`, `link_pattern` is a regex that picks job links out of the page. `require_keyword: true` keeps only postings that hit at least one scoring term (for boards that list every county job).
- `scoring`: points for terms in the title or posting. Negative terms push senior roles down.
- `sector_rules`: tags jobs as Defense, Utility, Telecom and so on by matching words in the employer or title.

## Known limits

- **GovernmentJobs (NEOGOV), CAPPS and WorkInTexas are not scraped.** They have no public API, and scraping GovernmentJobs goes against its terms. Use their built-in email alerts for those.
- **HTML scrapers break when a site changes its layout.** The "Source status" panel on the page shows which sources failed on the last run.
- **Pay on local boards is parsed from text** and can be missing or wrong. Check the posting.
