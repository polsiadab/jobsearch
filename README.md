# Gov GIS Job Matcher

A free job search page for government GIS roles. A scheduled GitHub Action pulls postings from USAJobs and a few Texas public-sector boards, scores each one against resume keywords, and saves the results to `docs/data/jobs.json`. The GitHub Pages site filters them in your browser by pay, location, title, sector, source and match score. Nothing to install.

## One-time setup

1. **Get a free USAJobs API key** at https://developer.usajobs.gov/apirequest/ (it arrives by email).
2. **Add two repository secrets** under Settings → Secrets and variables → Actions → New repository secret:
   - `USAJOBS_API_KEY`: the key from step 1
   - `USAJOBS_EMAIL`: the email you used to request it
3. **Turn on Pages** under Settings → Pages: Source = "Deploy from a branch", Branch = `main`, folder = `/docs`.
4. **Run it once** under Actions → "Fetch jobs" → Run workflow. After that it runs at 6 AM and 4 PM Central.

The site will be at `https://polsiadab.github.io/jobsearch/`.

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

## Using the page

- **Title search** supports `AND`, `OR`, `NOT` (capitals), `(parentheses)`, `"exact phrases"` and `-word`. Words side by side mean AND; a comma means OR. Example: `(GIS OR geospatial) AND (analyst OR specialist) NOT senior`.
- **Saved searches** are stored in the browser you save them in. Each one shows how many matching jobs are new since you last opened it, and new jobs are highlighted.
- **Refresh** reloads the latest data file and re-checks the open saved search. The data itself updates when the Action runs (6 AM and 4 PM Central, or on demand from the Actions tab).
- **Copy search link** packs the whole search into the URL, so you can bookmark it or open it on another computer.

## Email alerts (GovernmentJobs, Workday sites, and others that block scripts)

Sites like GovernmentJobs and Workday block automated reading, but they will email you job alerts. A small Google Apps Script reads those emails and hands the jobs to the GitHub Action, which scores them with everything else. It runs on Google's servers, so you don't need to be signed in anywhere.

1. **Use a dedicated Gmail address** and point every job alert at it.
2. Go to https://script.google.com while signed in to that Gmail and click **New project**.
3. Delete the starter code, paste in everything from [`apps-script/Code.gs`](apps-script/Code.gs), and click **Save** (disk icon).
4. In the function drop-down at the top choose **setup**, then click **Run**. Google asks for permission to read Gmail. Because this is your own unpublished script, it shows "Google hasn't verified this app". Click **Advanced → Go to (project name) → Allow**. The log at the bottom shows **Your key: ...**. Copy it.
5. Click **Deploy → New deployment**. Click the gear and choose **Web app**. Set **Execute as: Me** and **Who has access: Anyone**, then click **Deploy**. Copy the **Web app URL**.
6. In this repo, add a secret named `EMAIL_FEED_URL` (Settings → Secrets and variables → Actions). Its value is the web app URL with `?key=` and your key on the end, like `https://script.google.com/macros/s/AKfy.../exec?key=abc123...`
7. Run the **Fetch jobs** action. On the page, the "Source status" panel should show "Email alerts" with a count.

"Anyone" access is safe here because the script returns nothing without the key, and the key lives only in a GitHub secret. Any email you label `job-alerts` in Gmail is picked up too, whoever sent it.
