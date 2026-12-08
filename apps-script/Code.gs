/**
 * Job alert email reader for gov-job-matcher.
 *
 * Runs in your Google account (script.google.com). When the GitHub Action calls this
 * web app's URL with the right key, it reads job alert emails from the last 30 days,
 * pulls out each job link with its title and surrounding text, and returns them as JSON.
 * Nothing is stored; it re-reads Gmail on every call.
 */

// --- Settings: which emails count as job alerts, and how far back to look ---
const DAYS_BACK = 30;
const SENDERS = [
  'governmentjobs.com',   // GovernmentJobs / NEOGOV alerts
  'neogov.com',
  'myworkday.com',        // Workday alerts (Austin, Dallas, Texas A&M System)
  'myworkdayjobs.com',
  'sanantonio.gov',
  'sa.gov',
  'cpa.texas.gov',        // CAPPS (Texas state agencies), if it sends email
];
// Anything you label "job-alerts" in Gmail is included too, whoever sent it
const EXTRA_LABEL = 'job-alerts';

// Links that are never jobs (account, unsubscribe, social, etc.)
const SKIP_LINK = /unsubscribe|preferences|manage|privacy|terms|facebook|twitter|linkedin|instagram|youtube|mailto:|login|signin|sign-in|account|help|support|view all|see all/i;
// Links that are definitely jobs, even if the title text is short
const JOB_LINK = /governmentjobs\.com\/(careers\/[^/]+\/)?jobs\/\d+|myworkdayjobs\.com\/.+\/job\/|\/job\/|jobdetail|jobid=|job_id=|requisition/i;


// --- Web app entry point: GET ?key=... returns {generated, jobs:[...]} ---
function doGet(e) {
  const key = PropertiesService.getScriptProperties().getProperty('KEY');
  if (!key || !e || !e.parameter || e.parameter.key !== key) {
    return json_({ error: 'bad or missing key' });
  }
  return json_({ generated: new Date().toISOString(), jobs: readAlertEmails_() });
}


// --- Run this once by hand: creates the secret key and shows it in the log ---
function setup() {
  const props = PropertiesService.getScriptProperties();
  let key = props.getProperty('KEY');
  if (!key) {
    key = Utilities.getUuid().replace(/-/g, '');
    props.setProperty('KEY', key);
  }
  // Touch Gmail so Google asks for permission now, not on the first web call
  GmailApp.search('newer_than:1d', 0, 1);
  Logger.log('Your key: ' + key);
  Logger.log('Jobs found right now: ' + readAlertEmails_().length);
}


// --- Read matching emails and collect job links ---
function readAlertEmails_() {
  const fromPart = SENDERS.map(function (d) { return 'from:' + d; }).join(' OR ');
  const query = 'newer_than:' + DAYS_BACK + 'd ((' + fromPart + ') OR label:' + EXTRA_LABEL + ')';
  const threads = GmailApp.search(query, 0, 200);
  const jobs = {};

  threads.forEach(function (thread) {
    thread.getMessages().forEach(function (msg) {
      const html = msg.getBody();
      const sender = msg.getFrom().replace(/<.*>/, '').replace(/"/g, '').trim();
      const received = msg.getDate().toISOString().slice(0, 10);

      // Every <a href="...">text</a> in the email
      const anchor = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
      let m;
      while ((m = anchor.exec(html)) !== null) {
        const url = decodeEntities_(m[1]);
        const title = clean_(m[2]);

        // Keep links that look like job postings with a readable title
        if (SKIP_LINK.test(url) || SKIP_LINK.test(title)) continue;
        if (!JOB_LINK.test(url) && (title.length < 8 || title.split(' ').length < 2)) continue;
        if (!title || title.length > 140) continue;

        // Text after the link, up to the next link, usually holds employer, location and pay
        const end = m.index + m[0].length;
        let next = html.indexOf('<a', end);
        if (next < 0 || next - end > 2000) next = end + 2000;
        const context = clean_(html.slice(end, next));
        const id = url.split('?')[0] + '|' + title.toLowerCase();
        if (!jobs[id]) {
          jobs[id] = { title: title, url: url, sender: sender, subject: msg.getSubject(),
                       received: received, context: context.slice(0, 1200) };
        }
      }
    });
  });
  return Object.keys(jobs).map(function (k) { return jobs[k]; });
}


// --- Small helpers ---
function clean_(s) {
  return decodeEntities_(String(s).replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ').trim();
}

function decodeEntities_(s) {
  return String(s).replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ').replace(/&#39;|&rsquo;/g, "'")
    .replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&ndash;|&mdash;/g, '-');
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
