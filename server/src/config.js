
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..'
);

// Settings come from D:\ijf\.env or D:\ijf\server\.env.
// Existing environment variables take precedence.
for (const envFile of [
  path.join(rootDir, '.env'),
  path.join(rootDir, 'server', '.env'),
]) {
  try {
    process.loadEnvFile(envFile);
  } catch {
    // File not there: fine.
  }
}

const int = (value, fallback) => {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};
const seconds = (value, fallback) => {
  const n = Number(value);
  return value != null && value !== '' && Number.isFinite(n) && n >= 0 ? n : fallback;
};

export const config = {
  rootDir,

  port: int(process.env.PORT, 3001),

  mongoUri: process.env.MONGODB_URI,
  apifyToken: process.env.APIFY_TOKEN,
  apolloKey: process.env.APOLLO_API_KEY?.trim(),
  apolloOrigin: process.env.APOLLO_PUBLIC_ORIGIN?.trim().replace(/\/+$/, ''),

  // Results per search: LinkedIn (APIFY_LIMIT_PER_SEARCH), and the other Apify platforms by name.
  limitPerSearch: int(process.env.APIFY_LIMIT_PER_SEARCH, 100),
  apifyLimitPerSearch: {
    Indeed: int(process.env.INDEED_LIMIT_PER_SEARCH, 100),
  },
  apifyConcurrency: int(process.env.APIFY_CONCURRENCY, 3),
  retentionDays: int(process.env.RETENTION_DAYS, 90),

  // Only jobs whose minimum experience is within this range are kept. min 1 (since 24 Oct 2026; it was 2):
  // "1-3 yrs" and "1-6 yrs" are kept, fresher jobs (0 years) are Non-filtered. max 4 (since 4 Nov 2026; 5 from
  // 30 Oct; no upper limit before): jobs asking for 5 years or more ("5+ yrs", "5-10 yrs") are Non-filtered too.
  experience: {
    min: int(process.env.EXPERIENCE_MIN, 1),
    max: int(process.env.EXPERIENCE_MAX, 4),
  },

  dedupeWindowDays: int(process.env.DEDUPE_WINDOW_DAYS, 14),

  disabledSources: (process.env.DISABLED_SOURCES ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),

  // Naukri, Indeed and Glassdoor use the Python scraper.
  scraper: {
    dir:
      process.env.NAUKRI_SCRAPER_DIR ||
      path.join(rootDir, 'naukri-scraper'),

    python: process.env.NAUKRI_SCRAPER_PYTHON || '',

    // Naukri blocks hidden browsers, so off by default.
    headless: process.env.SCRAPER_HEADLESS === '1',

    timeoutMinutes: int(
      process.env.SCRAPER_TIMEOUT_MINUTES,
      30
    ),

    limitPerSearch: {
      Naukri: int(process.env.NAUKRI_LIMIT_PER_SEARCH, 200),
      Glassdoor: int(process.env.GLASSDOOR_LIMIT_PER_SEARCH, 100),
    },
  },

  // After each collection, the new Naukri jobs' full pages are read for the contact details written in them
  // (collector/naukriDetails.js, scraper_file/naukri_details.py): up to `limit` pages a run (kept jobs first,
  // newest first), for jobs first seen in the last `days` days, pausing `delaySeconds` between pages.
  // NAUKRI_DETAILS=0 switches it off. `npm run naukri-details` runs it on its own (e.g. for a backlog).
  naukriDetails: {
    enabled: process.env.NAUKRI_DETAILS !== '0',
    limit: int(process.env.NAUKRI_DETAILS_LIMIT, 400),
    days: int(process.env.NAUKRI_DETAILS_DAYS, 7),
    delaySeconds: seconds(process.env.NAUKRI_DETAILS_DELAY, 1.5),
  },

  // Raw results are stored before database persistence.
  rawDir: path.join(rootDir, 'data', 'raw'),

  // Optional dashboard Basic Auth password.
  dashboardPassword: process.env.DASHBOARD_PASSWORD ?? '',

  // Trusted frontend origins allowed to access this API.
  // Supports multiple comma-separated origins.
  corsOrigins: [
    ...new Set(
      (process.env.CORS_ORIGINS ?? '')
        .split(',')
        .map((origin) => origin.trim().replace(/\/+$/, ''))
        .filter(Boolean)
    ),
  ],

  // Clerk (sign-in): changes made on the dashboard are only accepted from a signed-in person with an
  // allowed role, and recorded under their email (src/auth.js, src/activity.js).
  // authorizedParties: the dashboard addresses whose sign-ins are accepted (CLERK_AUTHORIZED_PARTIES,
  // comma-separated, e.g. https://dashboard.example.com,http://localhost:3001). Empty: any.
  clerk: {
    secretKey: process.env.CLERK_SECRET_KEY ?? '',
    authorizedParties: (process.env.CLERK_AUTHORIZED_PARTIES ?? '')
      .split(',')
      .map((origin) => origin.trim().replace(/\/+$/, ''))
      .filter(Boolean),
  },

  scheduleLabel:
    process.env.SCHEDULE_LABEL || 'Updated daily at 07:00 IST',

  // The staff's interview sheet (src/interviews.js), read with a Google service account the sheet is shared
  // with (view only). The key's line breaks are written as \n in .env. Any missing: no Interviews data.
  interviews: {
    sheetId: process.env.INTERVIEWS_SHEET_ID ?? '',
    serviceAccount: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL ?? '',
    privateKey: (process.env.GOOGLE_PRIVATE_KEY ?? '').replace(/\\n/g, '\n'),
  },

  // The LMS's main database (its own cluster, not MONGODB_URI): the interview sheet is copied there into one
  // collection, all_interviews (src/allInterviews.js, `npm run sync-interviews`). Nothing else there is written.
  lms: {
    mongoUri: process.env.LMS_MONGO_URI ?? '',
  },

  // IJF AI (the chat, src/ai/): OpenAI, called only from this server, never from the browser. No key:
  // the chat is switched off and the dashboard doesn't show it. dailyLimit: questions per person per
  // IST day (people aren't told the number). model: any OpenAI chat model with tool calling.
  ai: {
    apiKey: process.env.OPEN_AI_API_KEY || process.env.OPENAI_API_KEY || '',
    model: process.env.OPENAI_MODEL || 'gpt-5.4-mini',
    reasoningEffort: process.env.OPENAI_REASONING_EFFORT ?? 'low', // '' to leave it to the model
    dailyLimit: int(process.env.AI_DAILY_LIMIT, 50),
  },

  demo: process.env.DEMO_MODE === '1',
};
