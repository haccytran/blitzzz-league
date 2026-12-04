// --- server.mjs (Version 4.0 - Complete PostgreSQL + All Features) ---
import dotenv from "dotenv";
dotenv.config();
console.log('ESPN_S2 loaded:', !!process.env.ESPN_S2);
console.log('SWID loaded:', !!process.env.SWID);

import express from "express";
import cors from "cors";
import fs from "fs/promises";
import path from "path";
import { fileURLToPath } from "url";
import pkg from 'pg';
import cookieParser from 'cookie-parser';
import puppeteer from "puppeteer-core";
import chromium from "@sparticuz/chromium";
const { Pool } = pkg;

const DEFAULT_LEAGUE_ID = process.env.VITE_ESPN_LEAGUE_ID || "";
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = path.join(__dirname, "data");

const PORT = process.env.PORT || 8787;
const ADMIN_PASSWORD = process.env.VITE_ADMIN_PASSWORD || "changeme";

const app = express();
app.use(cookieParser());
app.use(cors());
app.use(express.json({ limit: "2mb" }));

// =========================
// Traffic heatmap (2026-09-29)
// =========================
// Goal: figure out which hours real visitors actually show up, so we can
// eventually replace the old "ping every 10 minutes, 24/7" keep-alive with
// one that only fires during hours people are actually around - letting
// both services sleep the rest of the time and stay under Render's free
// monthly instance-hour allowance.
//
// This counts real page/API requests into a 7 (day-of-week) x 24 (hour)
// grid, in league time (America/Los_Angeles) - kept ENTIRELY in memory
// during normal operation and flushed to Postgres every 15 minutes (not
// on every request - that would be wasteful DB load for no reason). A
// deploy or restart in between flushes loses at most 15 minutes of
// counts, which doesn't matter for a "which hours are busy" read taken
// over a few weeks.
//
// Health-check pings (/api/health, /health) and static asset requests
// (/assets/..., images, favicon) are excluded on purpose - we only want to
// count things that mean "a real visit is happening", not background
// noise or the 8+ asset requests one page load generates.
const TRAFFIC_HEATMAP_FILE = "traffic_heatmap.json";
const trafficHeatmap = {
  // grid[dayOfWeek][hour] = request count, dayOfWeek: 0=Sun .. 6=Sat, hour: 0-23, both in league time (PT)
  grid: Array.from({ length: 7 }, () => new Array(24).fill(0)),
  trackingStartedAt: new Date().toISOString(),
  daysObserved: new Set() // distinct "YYYY-MM-DD" (PT) dates seen, for averaging later
};
let trafficHeatmapDirty = false;

function shouldCountForHeatmap(req) {
  const p = req.path;
  if (p === "/api/health" || p === "/health") return false;
  if (p.startsWith("/assets/")) return false;
  if (/\.(png|jpg|jpeg|svg|ico|webp|css|js|map)$/i.test(p)) return false;
  return true;
}

app.use((req, res, next) => {
  try {
    if (shouldCountForHeatmap(req)) {
      const pt = toPT(new Date());
      trafficHeatmap.grid[pt.getDay()][pt.getHours()]++;
      trafficHeatmap.daysObserved.add(pt.toISOString().slice(0, 10));
      trafficHeatmapDirty = true;
    }
  } catch (e) {
    // Never let heatmap tracking break a real request
  }
  next();
});

async function loadTrafficHeatmapFromDb() {
  try {
    const saved = await readJson(TRAFFIC_HEATMAP_FILE, null);
    if (saved && Array.isArray(saved.grid)) {
      trafficHeatmap.grid = saved.grid;
      trafficHeatmap.trackingStartedAt = saved.trackingStartedAt || trafficHeatmap.trackingStartedAt;
      trafficHeatmap.daysObserved = new Set(saved.daysObserved || []);
      console.log(`[TRAFFIC HEATMAP] Loaded existing data - tracking since ${trafficHeatmap.trackingStartedAt}, ${trafficHeatmap.daysObserved.size} days observed`);
    }
  } catch (e) {
    console.log(`[TRAFFIC HEATMAP] Failed to load existing data: ${e.message}`);
  }
}

async function flushTrafficHeatmapToDb() {
  if (!trafficHeatmapDirty) return;
  try {
    trafficHeatmapDirty = false;
    await writeJson(TRAFFIC_HEATMAP_FILE, {
      grid: trafficHeatmap.grid,
      trackingStartedAt: trafficHeatmap.trackingStartedAt,
      daysObserved: Array.from(trafficHeatmap.daysObserved)
    });
  } catch (e) {
    console.log(`[TRAFFIC HEATMAP] Failed to save: ${e.message}`);
  }
}

// =========================
// PostgreSQL Setup
// =========================
const DATABASE_URL = process.env.DATABASE_URL;
let pool = null;

if (DATABASE_URL) {
  pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false,
  max: 5,                      // Add this - maximum 5 connections
  idleTimeoutMillis: 30000,    // Add this - close idle connections after 30 seconds  
  connectionTimeoutMillis: 2000 // Add this - timeout if can't connect in 2 seconds
});

// after: const pool = new Pool({ connectionString: DATABASE_URL, ssl: ... })
pool.on('connect', (client) => {
  client.query("SET search_path = public").catch((err) => {
    console.error("Failed to set search_path to public", err);
  });
});


  // Initialize database tables
 async function initDB() {
  const client = await pool.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS league_data (
        id SERIAL PRIMARY KEY,
        data_type VARCHAR(50) NOT NULL UNIQUE,  -- This should create the constraint
        data_key VARCHAR(100),
        data_value JSONB NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

// ADD THESE NEW TABLES:
    
    // Weekly snapshots table
    await client.query(`
      CREATE TABLE IF NOT EXISTS weekly_snapshots (
        id SERIAL PRIMARY KEY,
        league_id VARCHAR(50) NOT NULL,
        season_id VARCHAR(20) NOT NULL,
        week_number INTEGER NOT NULL,
        snapshot_data JSONB NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(league_id, season_id, week_number)
      )
    `);

    // Team stats history table
    await client.query(`
      CREATE TABLE IF NOT EXISTS team_stats_history (
        id SERIAL PRIMARY KEY,
        league_id VARCHAR(50) NOT NULL,
        season_id VARCHAR(20) NOT NULL,
        week_number INTEGER NOT NULL,
        team_id INTEGER NOT NULL,
        team_name VARCHAR(200) NOT NULL,
        points_for DECIMAL(10,2),
        points_against DECIMAL(10,2),
        wins INTEGER DEFAULT 0,
        losses INTEGER DEFAULT 0,
        ties INTEGER DEFAULT 0,
        roster_data JSONB,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(league_id, season_id, week_number, team_id)
      )
    `);

    // 2026-09-22: permanent cache for raw ESPN API responses tied to a
    // PAST, completed season (Hall of Fame) - such a season's data can
    // never change again, so once we've fetched it from ESPN once there's
    // no reason to ever ask ESPN for it again. Keyed by whatever combination
    // of ESPN "view" params + week was requested (cache_key), since the
    // Hall of Fame page asks for several different view combos per season.
    await client.query(`
      CREATE TABLE IF NOT EXISTS espn_raw_cache (
        id SERIAL PRIMARY KEY,
        league_id VARCHAR(50) NOT NULL,
        season_id VARCHAR(20) NOT NULL,
        cache_key VARCHAR(200) NOT NULL,
        response_data JSONB NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(league_id, season_id, cache_key)
      )
    `);

    // League records table (for tracking all-time bests)
    await client.query(`
      CREATE TABLE IF NOT EXISTS league_records (
        id SERIAL PRIMARY KEY,
        league_id VARCHAR(50) NOT NULL,
        record_type VARCHAR(100) NOT NULL,
        record_category VARCHAR(50) NOT NULL,
        team_name VARCHAR(200),
        player_name VARCHAR(200),
        value DECIMAL(10,2),
        season_id VARCHAR(20),
        week_number INTEGER,
        set_date TIMESTAMP,
        metadata JSONB,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(league_id, record_type, record_category)
      )
    `);

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_weekly_snapshots_lookup 
        ON weekly_snapshots(league_id, season_id, week_number)
    `);

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_team_stats_lookup 
        ON team_stats_history(league_id, season_id, team_id)
    `);

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_league_records_lookup 
        ON league_records(league_id, record_category)
    `);
    
    // Add this additional constraint creation to ensure it exists
    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_league_data_type 
      ON league_data (data_type)
    `);

      await client.query(`
        CREATE TABLE IF NOT EXISTS polls_data (
          id SERIAL PRIMARY KEY,
          polls JSONB DEFAULT '{}',
          votes JSONB DEFAULT '{}',
          team_codes JSONB DEFAULT '{}',
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
      `);

      await client.query(`
        CREATE TABLE IF NOT EXISTS reports (
          season_id VARCHAR(20) PRIMARY KEY,
          report_data JSONB NOT NULL,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
      `);

      const pollsResult = await client.query('SELECT COUNT(*) FROM polls_data');
      if (parseInt(pollsResult.rows[0].count) === 0) {
        await client.query('INSERT INTO polls_data (polls, votes, team_codes) VALUES ($1, $2, $3)', 
          ['{}', '{}', '{}']);
      }


      console.log('Database initialized successfully');
    } catch (err) {
      console.error('Database initialization error:', err);
    } finally {
      client.release();
    }
  }

  initDB().catch(console.error);
}

// =========================
// Update Node.js Server with Fallback (Python stuff)
// =========================

// Automatically detect environment
const PYTHON_SERVICE_URL = process.env.PYTHON_SERVICE_URL || 
  (process.env.RENDER ? 'https://python-1e1g.onrender.com' : 'http://localhost:5001');

console.log(`[ENVIRONMENT] Running in ${process.env.RENDER ? 'RENDER' : 'LOCAL'} mode`);
console.log(`[ENVIRONMENT] Python service URL: ${PYTHON_SERVICE_URL}`);

// Render's free plan puts the Python service to sleep after 15 idle minutes. While it wakes up
// (30-60 seconds) Render answers with a web page instead of data, which used to break the Nerd Data
// and Power Rankings pages. So: if the answer isn't real data yet, wait a few seconds and ask again.
async function pythonFetch(url, init) {
  const maxAttempts = 20;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let response;
    try {
      response = await fetch(url, Object.assign({}, init, { signal: AbortSignal.timeout(70000) }));
    } catch (error) {
      if (attempt === maxAttempts) throw error;
      console.log(`[PYTHON SERVICE] attempt ${attempt} failed (${error.message}), retrying...`);
      await new Promise(r => setTimeout(r, 5000));
      continue;
    }
    const type = response.headers.get('content-type') || '';
    const waking = [502, 503, 504].includes(response.status) || (!type.includes('json') && response.status !== 500);
    if (!waking || attempt === maxAttempts) return response;
    console.log(`[PYTHON SERVICE] still waking up (HTTP ${response.status}), attempt ${attempt}/${maxAttempts}, retrying...`);
    await new Promise(r => setTimeout(r, 5000));
  }
}

// The Nerd Data numbers (season records, positional records, luck index) only change when a new week
// finishes. So each answer from the Python service is saved (in the database, so it survives restarts)
// and shown instantly. The Python service - which sleeps on Render's free plan - is only woken ONCE PER
// WEEK by the automatic refresh job (refreshNerdDataIfNeeded below), or the very first time if no saved
// copy exists yet. If Python can't be reached, the older saved copy is shown instead of an error.
const pythonCacheMemory = new Map();
async function pythonSaved(key) {
  let hit = pythonCacheMemory.get(key);
  if (!hit) {
    try {
      const saved = await readJson(`pythoncache_${key}.json`, null);
      if (saved && saved.at) { hit = saved; pythonCacheMemory.set(key, hit); }
    } catch (e) { /* no saved copy yet */ }
  }
  return hit || null;
}
async function pythonSave(key, producer) {
  const data = await producer();
  const entry = { at: Date.now(), data };
  pythonCacheMemory.set(key, entry);
  try { await writeJson(`pythoncache_${key}.json`, entry); } catch (e) { console.log('[PYTHON CACHE] could not save', key, e.message); }
  return data;
}
async function pythonCached(key, producer) {
  const hit = await pythonSaved(key);
  if (hit) return hit.data;
  return await pythonSave(key, producer); // first time ever: ask Python (may take a minute if it is asleep)
}
function fetchSeasonRecords(espnLeagueId) {
  return async () => {
    const response = await pythonFetch(`${PYTHON_SERVICE_URL}/season-records?leagueId=${espnLeagueId}`);
    if (!response.ok) throw new Error(`Python service error: HTTP ${response.status}`);
    return await response.json();
  };
}
function fetchPositionalRecords(espnLeagueId) {
  return async () => {
    const response = await pythonFetch(`${PYTHON_SERVICE_URL}/positional-records?leagueId=${espnLeagueId}`);
    if (!response.ok) throw new Error(`Python service error: HTTP ${response.status}`);
    return await response.json();
  };
}
function fetchLuckIndex(espnLeagueId, seasonId, week) {
  return () => callPythonService('/luck-index', {
    leagueId: espnLeagueId,
    year: parseInt(seasonId),
    currentWeek: parseInt(week) || 5,
    espn_s2: process.env.ESPN_S2,
    swid: process.env.SWID
  });
}
// Runs from the automatic refresh. Does nothing unless a new week has finished since the last time.
async function refreshNerdDataIfNeeded(espnLeagueId, seasonId, completedWeek) {
  const marker = await pythonSaved(`nerdweek_${espnLeagueId}_${seasonId}`);
  if (marker && marker.data && marker.data.week === completedWeek) return { refreshed: false };
  console.log(`[NERD DATA] new completed week ${completedWeek}, refreshing the saved Nerd Data...`);
  await pythonSave(`season-records_${espnLeagueId}`, fetchSeasonRecords(espnLeagueId));
  await pythonSave(`positional-records_${espnLeagueId}`, fetchPositionalRecords(espnLeagueId));
  await pythonSave(`luck-index_${espnLeagueId}_${seasonId}_${completedWeek}`, fetchLuckIndex(espnLeagueId, seasonId, completedWeek));
  await pythonSave(`nerdweek_${espnLeagueId}_${seasonId}`, async () => ({ week: completedWeek }));
  return { refreshed: true };
}
async function refreshNerdDataSafely(espnLeagueId, seasonId, completedWeek) {
  try { return await refreshNerdDataIfNeeded(espnLeagueId, seasonId, completedWeek); }
  catch (error) { console.error('[NERD DATA] weekly refresh failed, will retry next cycle:', error.message); return { refreshed: false }; }
}

async function callPythonService(endpoint, data) {
  try {
    const response = await pythonFetch(`${PYTHON_SERVICE_URL}${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data)
    });
    
    if (!response.ok) {
      throw new Error(`Python service error: ${response.statusText}`);
    }
    
    return await response.json();
  } catch (error) {
    console.error(`[PYTHON SERVICE] ${endpoint} failed:`, error.message);
    throw error;
  }
}

// Updated power rankings endpoint with fallback
app.get("/api/leagues/:leagueId/power-rankings/:seasonId", async (req, res) => {
  try {
    const { leagueId, seasonId } = req.params;
    const { currentWeek } = req.query;
    
    const leagueConfigs = {
      'blitzzz': '226912',
      'sculpin': '58645'
    };
    
    const espnLeagueId = leagueConfigs[leagueId] || leagueId;
    
    // Try Python service first
    try {
      console.log('[POWER RANKINGS] Attempting Python service...');
      const result = await callPythonService('/power-rankings', {
  leagueId: espnLeagueId,
  year: parseInt(seasonId),
  currentWeek: parseInt(currentWeek) || 4,
  espn_s2: process.env.ESPN_S2 || req.cookies?.espn_s2,
  swid: process.env.SWID || req.cookies?.swid
});
      
      console.log('[POWER RANKINGS] Python service succeeded');
      return res.json(result);
    } catch (pythonError) {
      console.log('[POWER RANKINGS] Python service failed, using JavaScript fallback');
      
      // Fallback to JavaScript implementation
      const snapshots = await getSeasonSnapshots(espnLeagueId, seasonId);
      if (snapshots.length === 0) {
        return res.status(404).json({ error: "No historical data available" });
      }
      
      const rankings = calculateDoritoStatsPowerRankings(snapshots, parseInt(currentWeek) || 4);
      return res.json({ rankings });
    }
    
  } catch (error) {
    console.error('Power rankings calculation failed:', error);
    res.status(500).json({ error: error.message });
  }
});

// Updated playoff odds endpoint with fallback
app.get("/api/leagues/:leagueId/playoff-odds/:seasonId", async (req, res) => {
  try {
    const { leagueId, seasonId } = req.params;
    const { currentWeek, simulations } = req.query;
    
    const leagueConfigs = {
      'blitzzz': '226912',
      'sculpin': '58645'
    };
    
    const espnLeagueId = leagueConfigs[leagueId] || leagueId;
    
    // Try Python service first
    try {
      console.log('[PLAYOFF ODDS] Attempting Python service...');
      const result = await callPythonService('/playoff-odds', {
        leagueId: espnLeagueId,
  year: parseInt(seasonId),
  currentWeek: parseInt(currentWeek) || 4,
  espn_s2: process.env.ESPN_S2 || req.cookies?.espn_s2,
  swid: process.env.SWID || req.cookies?.swid
});
      
      console.log('[PLAYOFF ODDS] Python service succeeded');
      return res.json(result);
    } catch (pythonError) {
      console.log('[PLAYOFF ODDS] Python service failed, using JavaScript fallback');
      
      // Fallback to JavaScript implementation
      const odds = await calculatePlayoffOdds({
        leagueId: espnLeagueId,
        seasonId,
        currentWeek: parseInt(currentWeek) || 4,
        numSimulations: parseInt(simulations) || 10000,
        req
      });
      
      return res.json({ playoffOdds: odds });
    }
    
  } catch (error) {
    console.error('Playoff odds calculation failed:', error);
    res.status(500).json({ error: error.message });
  }
});


app.get('/api/leagues/:leagueId/season-records', async (req, res) => {
  console.log('*** SEASON RECORDS ROUTE HIT ***', req.params, req.query);
  try {
    const leagueConfigs = {
      'blitzzz': '226912',
      'sculpin': '58645'
    };
    const espnLeagueId = leagueConfigs[req.params.leagueId] || req.params.leagueId;
    
    // 2026-09-22: was hardcoded to localhost:5001, which only ever works
    // when this Node process and the Python service happen to run on the
    // same machine - on Render they're two separate services, so this
    // always failed in production. PYTHON_SERVICE_URL already resolves to
    // the right host in both environments (see its definition above).
    const data = await pythonCached(`season-records_${espnLeagueId}`, fetchSeasonRecords(espnLeagueId));
    res.json(data);
  } catch (error) {
    console.error('Season records error:', error);
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/leagues/:leagueId/positional-records', async (req, res) => {
  try {
    const leagueConfigs = {
      'blitzzz': '226912',
      'sculpin': '58645'
    };
    const espnLeagueId = leagueConfigs[req.params.leagueId] || req.params.leagueId;
    
    // 2026-09-22: same PYTHON_SERVICE_URL fix as season-records above.
    const data = await pythonCached(`positional-records_${espnLeagueId}`, fetchPositionalRecords(espnLeagueId));
    res.json(data);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/test-route', (req, res) => {
  res.json({ message: 'Route working!' });
});

// =========================
// Data Storage Functions
// =========================
const fpath = (name) => path.join(DATA_DIR, name);

async function readJson(name, fallback) {
  if (DATABASE_URL) {
    try {
      const client = await pool.connect();
      const result = await client.query(
        'SELECT data_value FROM league_data WHERE data_type = $1 ORDER BY updated_at DESC LIMIT 1',
        [name.replace('.json', '')]
      );
      client.release();
      return result.rows.length > 0 ? result.rows[0].data_value : fallback;
    } catch (err) {
      console.error('Database read error:', err);
      return fallback;
    }
  } else {
    try { 
      return JSON.parse(await fs.readFile(fpath(name), "utf8")); 
    } catch { 
      return fallback; 
    }
  }
}

async function writeJson(name, obj) {
  if (DATABASE_URL) {
    try {
      const client = await pool.connect();
      const dataType = name.replace('.json', '');
      
      // First try to update existing record
      const updateResult = await client.query(
        'UPDATE league_data SET data_value = $1, updated_at = CURRENT_TIMESTAMP WHERE data_type = $2',
        [JSON.stringify(obj), dataType]
      );
      
      // If no rows were updated, insert a new record
      if (updateResult.rowCount === 0) {
        await client.query(
          'INSERT INTO league_data (data_type, data_value, updated_at) VALUES ($1, $2, CURRENT_TIMESTAMP)',
          [dataType, JSON.stringify(obj)]
        );
      }
      
      client.release();
    } catch (err) {
      console.error('Database write error:', err);
      await fs.mkdir(DATA_DIR, { recursive: true });
      await fs.writeFile(fpath(name), JSON.stringify(obj, null, 2), "utf8");
    }
  } else {
    await fs.mkdir(DATA_DIR, { recursive: true });
    await fs.writeFile(fpath(name), JSON.stringify(obj, null, 2), "utf8");
  }
}

// Authentication helper
const requireAdmin = (req, res, next) => {
  if (req.header("x-admin") !== ADMIN_PASSWORD) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  next();
};

// Helper functions
const nid = () => Math.random().toString(36).slice(2, 9);
const today = () => new Date().toISOString().slice(0, 10);

// =========================
// League Data Storage
// =========================
const LEAGUE_DATA_FILE = "league_data.json";

// Update your getLeagueData function in server.mjs to include duesPayments
async function getLeagueData(leagueId = 'default') {
  const fileName = `league_data_${leagueId}.json`;
  console.log(`[SERVER] Attempting to read file: ${fileName}`);
  return await readJson(fileName, {
    announcements: [],
    weeklyList: [],
    members: [],
    waivers: [],
    buyins: {},
    duesPayments: {},
    leagueSettingsHtml: "<h2>League Settings</h2><ul><li>Scoring: Standard</li><li>Transactions counted from <b>Wed 12:00 AM PT → Tue 11:59 PM PT</b>; first two are free, then $5 each.</li></ul>",
    tradeBlock: [],
    rosters: {},
    lastUpdated: new Date().toISOString()
  });

console.log(`[SERVER] Successfully read ${fileName} with ${data.announcements?.length || 0} announcements`);
  return data;
}

async function saveLeagueData(data, leagueId = 'default') {
  data.lastUpdated = new Date().toISOString();
  const fileName = `league_data_${leagueId}.json`;
  await writeJson(fileName, data);
}
// =========================
// League Data API Routes
// =========================

// Add this simple endpoint for keep-alive pings
app.get('/api/health', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true });
});

// GET /api/traffic-heatmap - view the traffic data being collected to
// figure out real visit hours (see the tracking middleware near the top
// of this file). Visit this any time to check progress; the numbers get
// more meaningful the longer this runs (aim for at least 2-3 weeks before
// drawing conclusions, so it covers a full weekly cycle including a
// gameday).
const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
app.get('/api/traffic-heatmap', async (req, res) => {
  await flushTrafficHeatmapToDb(); // make sure what we show is current, not up to 15 min stale
  const daysObserved = trafficHeatmap.daysObserved.size;
  const grid = trafficHeatmap.grid.map((hours, dayIdx) => ({
    day: DAY_NAMES[dayIdx],
    hourly: hours // hours[0..23], each PT hour's total request count across all observed days
  }));
  res.json({
    trackingStartedAt: trafficHeatmap.trackingStartedAt,
    daysObserved,
    note: daysObserved < 14
      ? "Fewer than 2 weeks observed so far - keep collecting before using this to design a keep-alive schedule."
      : "2+ weeks observed - this should be enough to see real weekly patterns (including gamedays).",
    grid
  });
});

// MAIN LEAGUE DATA ROUTE - PUT THIS FIRST
app.get("/api/league-data", async (req, res) => {
  try {
    const data = await getLeagueData();
    res.json(data);
  } catch (error) {
    console.error('Failed to load league data:', error);
    res.status(500).json({ error: "Failed to load league data" });
  }
});

/* =========================================================
   DRAFT RECAP CACHE (2026-09-23, item 6 of Hac's batch)
   The /api/draft route below does a LOT of work every time it's called -
   it fetches the whole draft from ESPN, then resolves every drafted
   player's name one-by-one (in batches of 20, with a pause between
   batches) against a separate ESPN athletes API. A completed draft never
   changes, so there's no reason to redo all of that every time someone
   opens the Draft Recap page - this caches the final, fully-resolved
   {picks} response and serves that on every later request instead.

   Storage: reuses the existing weekly_snapshots table with sentinel
   week_number = -3 (0 = Trophy Case, -1 = Power Rankings/Playoff
   Odds/SOS, -2 = Weekly Challenges - so -3 is the next free slot).
   ========================================================= */
async function getDraftCache(leagueId, seasonId) {
  if (DATABASE_URL) {
    const client = await pool.connect();
    try {
      const result = await client.query(
        'SELECT snapshot_data FROM weekly_snapshots WHERE league_id = $1 AND season_id = $2 AND week_number = -3',
        [leagueId, seasonId]
      );
      return result.rows.length > 0 ? result.rows[0].snapshot_data : null;
    } finally {
      client.release();
    }
  } else {
    return await readJson(`draftcache_${leagueId}_${seasonId}.json`, null);
  }
}

async function saveDraftCache(leagueId, seasonId, cache) {
  if (DATABASE_URL) {
    const client = await pool.connect();
    try {
      await client.query(`
        INSERT INTO weekly_snapshots (league_id, season_id, week_number, snapshot_data)
        VALUES ($1, $2, -3, $3)
        ON CONFLICT (league_id, season_id, week_number)
        DO UPDATE SET snapshot_data = $3, created_at = CURRENT_TIMESTAMP
      `, [leagueId, seasonId, JSON.stringify(cache)]);
    } finally {
      client.release();
    }
  } else {
    await writeJson(`draftcache_${leagueId}_${seasonId}.json`, cache);
  }
}

app.get("/api/draft", async (req, res) => {
  try {
    const { leagueId, seasonId, refresh } = req.query;
    if (!leagueId || !seasonId) {
      return res.status(400).json({ error: "Missing leagueId or seasonId" });
    }

    // Serve the saved copy when we have one, unless the caller explicitly
    // asked to bypass it (the frontend's "Refresh" button sends
    // refresh=1). A brand new/incomplete draft (no picks yet) is
    // deliberately NOT cached below, so this will keep recomputing live
    // until the draft actually has picks in it.
    if (refresh !== "1") {
      const cached = await getDraftCache(leagueId, seasonId);
      if (cached) {
        return res.json(cached);
      }
    }

    // Get NFL teams for D/ST names (same as your console script)
    let nflTeamById = {};
    try {
      const teamsResponse = await fetch("https://site.api.espn.com/apis/site/v2/sports/football/nfl/teams");
      if (teamsResponse.ok) {
        const teamsData = await teamsResponse.json();
        for (const e of (teamsData.sports?.[0]?.leagues?.[0]?.teams || [])) {
          const t = e.team;
          nflTeamById[t.id] = t.displayName || t.name || t.abbreviation;
        }
      }
    } catch (error) {
      console.log('Failed to fetch NFL teams, using fallback names');
    }

    const dstName = (negId) => {
      const teamId = Math.abs(negId) - 16000; // ESPN D/ST ids are -16000 - proTeamId
      const team = nflTeamById[teamId] || `Team ${teamId}`;
      return `${team} D/ST`;
    };

    // Get draft data
    const draftJson = await espnFetch({ 
      leagueId, 
      seasonId, 
      view: "mDraftDetail", 
      req, 
      requireCookie: true 
    });

    const rawPicks = (draftJson?.draftDetail?.picks || []).map(pick => ({
      pickNumber: pick.pickNumber || pick.overallPickNumber,
      round: pick.roundId,
      teamId: pick.teamId,
      playerId: pick.playerId || pick.player?.id,
      playerName: pick.player?.fullName || null
    // 2026-08-26 (corrected): before the draft actually happens, ESPN still
    // returns the full round-by-round pick ORDER (real team/round/pick
    // number), but every not-yet-made pick carries a placeholder playerId
    // of -1. The "Team -15999 D/ST" text you'd otherwise see isn't the raw
    // ID - it's what dstName() below produces when it runs -1 through the
    // "-16000 minus proTeamId" formula (Math.abs(-1) - 16000 = -15999).
    // Filtering the real placeholder value (-1) here so this only shows
    // picks that have actually happened.
    })).filter(p => p.playerId && p.playerId !== -1 && p.teamId);

    // Collect all unique player IDs that need names
    const needNames = rawPicks
      .filter(p => !p.playerName && p.playerId)
      .map(p => p.playerId);

    const uniqueIds = [...new Set(needNames)];
    const nameById = {};

    // Resolve player names
    const posIds = uniqueIds.filter(id => id > 0);
    const negIds = uniqueIds.filter(id => id < 0);

    // Resolve positive IDs via ESPN athletes API
    for (let i = 0; i < posIds.length; i += 20) {
      const batch = posIds.slice(i, i + 20);
      await Promise.all(batch.map(async id => {
        try {
          const response = await fetch(`https://sports.core.api.espn.com/v2/sports/football/leagues/nfl/athletes/${id}`);
          if (response.ok) {
            const athlete = await response.json();
const name = athlete.fullName || athlete.displayName || athlete.name || `Player ${id}`;
const position = athlete.position?.abbreviation || "";
nameById[id] = position ? `${name} (${position})` : name;
          } else {
            nameById[id] = `Player ${id}`;
          }
        } catch (error) {
          nameById[id] = `Player ${id}`;
        }
      }));
      await sleep(100);
    }

    // Resolve D/ST names using the NFL teams data
    negIds.forEach(id => {
      nameById[id] = dstName(id);
    });

    // Apply resolved names to picks
    const picks = rawPicks.map(pick => ({
      ...pick,
      playerName: pick.playerName || nameById[pick.playerId] || `Player ${pick.playerId}`
    }));

    const result = { picks };

    // Only cache once the draft actually has picks - an empty/future draft
    // should keep checking live instead of getting stuck cached as empty.
    if (picks.length > 0) {
      saveDraftCache(leagueId, seasonId, result).catch(err =>
        console.error('Failed to save Draft Recap cache:', err));
    }

    res.json(result);
  } catch (error) {
    console.error('Draft fetch error:', error);
    res.status(500).json({ error: "Failed to fetch draft data" });
  }
});

// =========================
// League-Specific API Routes
// =========================

// League-specific data endpoint
app.get("/api/leagues/:leagueId/data", async (req, res) => {
  try {
    console.log(`[SERVER] === Loading data for league: ${req.params.leagueId} ===`);
    const data = await getLeagueData(req.params.leagueId);
    console.log(`[SERVER] Loaded ${data.announcements?.length || 0} announcements for ${req.params.leagueId}`);
    
    // Log first announcement to verify data separation
    if (data.announcements?.[0]) {
      console.log(`[SERVER] First announcement preview: "${data.announcements[0].html?.substring(0, 50)}..."`);
    }
    
    res.json(data);
  } catch (error) {
    console.error(`[SERVER] Failed to load league data for ${req.params.leagueId}:`, error);
    res.status(500).json({ error: "Failed to load league data" });
  }
});

// League-specific announcements
app.post("/api/leagues/:leagueId/announcements", requireAdmin, async (req, res) => {
  try {
    const { html } = req.body;
    if (!html || !html.trim()) {
      return res.status(400).json({ error: "HTML content required" });
    }

  const data = await getLeagueData(req.params.leagueId);
    console.log('Loaded data file for league:', req.params.leagueId, 'announcements count:', data.announcements?.length || 0);
    const newAnnouncement = {
      id: nid(),
      html: html.trim(),
      createdAt: Date.now(),
      leagueId: req.params.leagueId  // Add league ID to track which league
    };
    
    data.announcements = data.announcements || [];
    data.announcements.unshift(newAnnouncement);
    await saveLeagueData(data, req.params.leagueId); 

    res.json({ success: true, announcement: newAnnouncement });
  } catch (error) {
    console.error('Failed to create announcement:', error);
    res.status(500).json({ error: "Failed to create announcement" });
  }
});

// Add similar league-specific routes for all your CRUD operations
app.delete("/api/leagues/:leagueId/announcements", requireAdmin, async (req, res) => {
  // Same logic as existing but with league context
  try {
    const { id } = req.body;
    if (!id) {
      return res.status(400).json({ error: "Announcement ID required" });
    }

  const data = await getLeagueData(req.params.leagueId); 
    data.announcements = (data.announcements || []).filter(a => a.id !== id);
    await saveLeagueData(data, req.params.leagueId); 

    res.json({ success: true });
  } catch (error) {
    console.error('Failed to delete announcement:', error);
    res.status(500).json({ error: "Failed to delete announcement" });
  }
});

// Continue adding routes for: /weekly, /members, /waivers, /trading, /settings, etc.
// Each following the same pattern: /api/leagues/:leagueId/[endpoint]


// =========================
// League-Specific API Routes (Multi-League System)
// =========================

// NOTE (2026-08-22): this section used to redefine GET /api/leagues/:leagueId/data,
// POST /api/leagues/:leagueId/announcements, and DELETE /api/leagues/:leagueId/announcements
// a second time. Express only ever runs the FIRST handler registered for a given route,
// so these copies never actually ran - the real, live versions are earlier in this file
// (and are correctly league-scoped; these dead copies were not). Removed as dead code.

// League-specific weekly challenges
app.post("/api/leagues/:leagueId/weekly", requireAdmin, async (req, res) => {
  try {
    const { entry } = req.body;
    if (!entry) {
      return res.status(400).json({ error: "Entry required" });
    }

    const data = await getLeagueData(req.params.leagueId);
    const newEntry = { 
      ...entry, 
      id: entry.id || nid(), 
      createdAt: entry.createdAt || Date.now(),
      leagueId: req.params.leagueId
    };
    
    data.weeklyList = data.weeklyList || [];
    data.weeklyList.unshift(newEntry);
    await saveLeagueData(data, req.params.leagueId);

    res.json({ success: true, entry: newEntry });
  } catch (error) {
    console.error('Failed to create weekly challenge:', error);
    res.status(500).json({ error: "Failed to create weekly challenge" });
  }
});

app.delete("/api/leagues/:leagueId/weekly", requireAdmin, async (req, res) => {
  try {
    const { id } = req.body;
    if (!id) {
      return res.status(400).json({ error: "Challenge ID required" });
    }

    const data = await getLeagueData(req.params.leagueId); 
    data.weeklyList = (data.weeklyList || []).filter(w => w.id !== id);
    await saveLeagueData(data, req.params.leagueId);  

    res.json({ success: true });
  } catch (error) {
    console.error('Failed to delete weekly challenge:', error);
    res.status(500).json({ error: "Failed to delete weekly challenge" });
  }
});

// Luck Index
app.post('/api/leagues/:leagueId/luck-index/:seasonId', async (req, res) => {
  try {
    const { leagueId, seasonId } = req.params;
    const { currentWeek } = req.query;
    
    const leagueConfigs = {
      'blitzzz': '226912',
      'sculpin': '58645'
    };
    
    const espnLeagueId = leagueConfigs[leagueId] || leagueId;
    
    console.log('[LUCK INDEX] Request:', { leagueId, espnLeagueId, seasonId, currentWeek });

    const nerdMarker = await pythonSaved(`nerdweek_${espnLeagueId}_${seasonId}`);
const nerdWeek = (nerdMarker && nerdMarker.data && nerdMarker.data.week) || parseInt(currentWeek) || 5;
const data = await pythonCached(`luck-index_${espnLeagueId}_${seasonId}_${nerdWeek}`, fetchLuckIndex(espnLeagueId, seasonId, nerdWeek));

    console.log('[LUCK INDEX] Python response:', data);
    res.json(data);
  } catch (err) {
    console.error('[LUCK INDEX] error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Streaming Analysis
app.get("/api/leagues/:leagueId/streaming-analysis/:seasonId", async (req, res) => {
  try {
    const { leagueId, seasonId } = req.params;
    const leagueConfigs = { 'blitzzz': '226912', 'sculpin': '58645' };
    const espnLeagueId = leagueConfigs[leagueId] || leagueId;
    
    // 2026-09-22: was hardcoded to localhost:5001 - see PYTHON_SERVICE_URL fix note below.
    const response = await pythonFetch(`${PYTHON_SERVICE_URL}/streaming-analysis?leagueId=${espnLeagueId}&year=${seasonId}`);
    const data = await response.json();
    res.json(data);
  } catch (error) {
    console.error('Streaming analysis failed:', error);
    res.status(500).json({ error: error.message });
  }
});

// Season Records
app.get("/api/leagues/:leagueId/season-records/:seasonId", async (req, res) => {
  try {
    const { leagueId } = req.params;
    const leagueConfigs = { 'blitzzz': '226912', 'sculpin': '58645' };
    const espnLeagueId = leagueConfigs[leagueId] || leagueId;
    
    // 2026-09-22: was hardcoded to localhost:5001, which never resolves
    // to the actual Python service on Render (it's a separate service
    // there, at PYTHON_SERVICE_URL) - this is why /#nerddata was blank
    // in production. This is the route the frontend actually calls
    // (with :seasonId); the earlier duplicate route above got the same fix.
    const data = await pythonCached(`season-records_${espnLeagueId}`, fetchSeasonRecords(espnLeagueId));
    res.json(data);
  } catch (error) {
    console.error('Season records failed:', error);
    res.status(500).json({ error: error.message });
  }
});

// Positional Records
app.get("/api/leagues/:leagueId/positional-records/:seasonId", async (req, res) => {
  try {
    const { leagueId } = req.params;
    const leagueConfigs = { 'blitzzz': '226912', 'sculpin': '58645' };
    const espnLeagueId = leagueConfigs[leagueId] || leagueId;
    
    // 2026-09-22: same PYTHON_SERVICE_URL fix as season-records above.
    const data = await pythonCached(`positional-records_${espnLeagueId}`, fetchPositionalRecords(espnLeagueId));
    res.json(data);
  } catch (error) {
    console.error('Positional records failed:', error);
    res.status(500).json({ error: error.message });
  }
});

// League-specific members
app.delete("/api/leagues/:leagueId/members", requireAdmin, async (req, res) => {
  try {
    const { id } = req.body;
    if (!id) {
      return res.status(400).json({ error: "Member ID required" });
    }

     const data = await getLeagueData(req.params.leagueId);
    data.members = (data.members || []).filter(m => m.id !== id);
    data.waivers = (data.waivers || []).filter(w => w.userId !== id);
    await saveLeagueData(data, req.params.leagueId); 

    res.json({ success: true });
  } catch (error) {
    console.error('Failed to delete member:', error);
    res.status(500).json({ error: "Failed to delete member" });
  }
});

// League-specific waivers
app.post("/api/leagues/:leagueId/waivers", requireAdmin, async (req, res) => {
  try {
    const { userId, player, date } = req.body;
    if (!userId || !player) {
      return res.status(400).json({ error: "User ID and player required" });
    }

    const data = await getLeagueData(req.params.leagueId);  
    const newWaiver = {
      id: nid(),
      userId,
      player: player.trim(),
      date: date || today(),
      leagueId: req.params.leagueId
    };
    
    data.waivers = data.waivers || [];
    data.waivers.unshift(newWaiver);
    await saveLeagueData(data, req.params.leagueId);

    res.json({ success: true, waiver: newWaiver });
  } catch (error) {
    console.error('Failed to add waiver:', error);
    res.status(500).json({ error: "Failed to add waiver" });
  }
});

app.delete("/api/leagues/:leagueId/waivers", requireAdmin, async (req, res) => {
  try {
    const { id } = req.body;
    if (!id) {
      return res.status(400).json({ error: "Waiver ID required" });
    }

    const data = await getLeagueData(req.params.leagueId); 
    data.waivers = (data.waivers || []).filter(w => w.id !== id);
    await saveLeagueData(data, req.params.leagueId); 

    res.json({ success: true });
  } catch (error) {
    console.error('Failed to delete waiver:', error);
    res.status(500).json({ error: "Failed to delete waiver" });
  }
});

app.post("/api/leagues/:leagueId/reset-waivers", requireAdmin, async (req, res) => {
  try {
    const data = await getLeagueData(req.params.leagueId); 
    data.waivers = [];
    data.announcements = [];
    await saveLeagueData(data, req.params.leagueId);
    res.json({ success: true });
  } catch (error) {
    console.error('Failed to reset waivers:', error);
    res.status(500).json({ error: "Failed to reset waivers" });
  }
});

// League-specific trading
app.post("/api/leagues/:leagueId/trading", requireAdmin, async (req, res) => {
  try {
    const { trade } = req.body;
    if (!trade) {
      return res.status(400).json({ error: "Trade data required" });
    }

    const data = await getLeagueData(req.params.leagueId); 
    const newTrade = { 
      ...trade, 
      id: nid(), 
      createdAt: Date.now(),
      leagueId: req.params.leagueId
    };
    
    data.tradeBlock = data.tradeBlock || [];
    data.tradeBlock.unshift(newTrade);
    await saveLeagueData(data, req.params.leagueId); 

    res.json({ success: true, trade: newTrade });
  } catch (error) {
    console.error('Failed to add trade:', error);
    res.status(500).json({ error: "Failed to add trade" });
  }
});

app.delete("/api/leagues/:leagueId/trading", requireAdmin, async (req, res) => {
  try {
    const { id } = req.body;
    if (!id) {
      return res.status(400).json({ error: "Trade ID required" });
    }

    const data = await getLeagueData(req.params.leagueId); 
    data.tradeBlock = (data.tradeBlock || []).filter(t => t.id !== id);
    await saveLeagueData(data, req.params.leagueId);

    res.json({ success: true });
  } catch (error) {
    console.error('Failed to delete trade:', error);
    res.status(500).json({ error: "Failed to delete trade" });
  }
});

// League-specific buy-ins
app.post("/api/leagues/:leagueId/buyins", requireAdmin, async (req, res) => {
  try {
    const { seasonKey, updates } = req.body;
    if (!seasonKey || !updates) {
      return res.status(400).json({ error: "Season key and updates required" });
    }

    const data = await getLeagueData(req.params.leagueId);
    data.buyins = data.buyins || {};
    data.buyins[seasonKey] = { ...data.buyins[seasonKey], ...updates };
    await saveLeagueData(data, req.params.leagueId); 

    res.json({ success: true });
  } catch (error) {
    console.error('Failed to update buy-ins:', error);
    res.status(500).json({ error: "Failed to update buy-ins" });
  }
});

// League-specific dues payments
app.post("/api/leagues/:leagueId/dues-payments", requireAdmin, async (req, res) => {
  try {
    const { seasonId, updates } = req.body;
    if (!seasonId || !updates) {
      return res.status(400).json({ error: "Season ID and updates required" });
    }

    const data = await getLeagueData(req.params.leagueId); 
    data.duesPayments = data.duesPayments || {};
    data.duesPayments[seasonId] = { ...data.duesPayments[seasonId], ...updates };
    await saveLeagueData(data, req.params.leagueId);  

    res.json({ success: true });
  } catch (error) {
    console.error('Failed to update dues payments:', error);
    res.status(500).json({ error: "Failed to update dues payments" });
  }
});

// League-specific settings
app.post("/api/leagues/:leagueId/settings", requireAdmin, async (req, res) => {
  try {
    const { html } = req.body;
    if (html === undefined || html === null) {
      return res.status(400).json({ error: "HTML content required" });
    }

    const data = await getLeagueData(req.params.leagueId); 
    data.leagueSettingsHtml = String(html).trim();
    await saveLeagueData(data, req.params.leagueId);  

    res.json({ success: true });
  } catch (error) {
    console.error('Failed to save league settings:', error);
    res.status(500).json({ error: "Failed to save league settings" });
  }
});

// League-specific team imports
app.post("/api/leagues/:leagueId/import-teams", requireAdmin, async (req, res) => {
  try {
    const { teams, seasonId, rosterData } = req.body;
    if (!Array.isArray(teams)) {
      return res.status(400).json({ error: "Teams array required" });
    }

    const data = await getLeagueData(req.params.leagueId); 
    const existingMembers = data.members || [];
    
    const membersByName = Object.fromEntries(existingMembers.map(m => [m.name, m]));
    
    data.members = teams.map(name => {
      const existing = membersByName[name];
      return existing ? existing : { id: nid(), name };
    });
    
    if (seasonId && rosterData) {
      data.rosters = data.rosters || {};
      data.rosters[seasonId] = {
        rosterData,
        lastUpdated: new Date().toISOString()
      };
    }
    
    await saveLeagueData(data, req.params.leagueId); 
    
    res.json({ success: true, imported: teams.length });
  } catch (error) {
    console.error('Failed to import teams:', error);
    res.status(500).json({ error: "Failed to import teams" });
  }
});

// League-specific rosters route
app.get("/api/leagues/:leagueId/rosters", async (req, res) => {
  try {
    const { seasonId } = req.query;
    if (!seasonId) {
      return res.status(400).json({ error: "Season ID required" });
    }

    const data = await getLeagueData(req.params.leagueId);
    const seasonRosters = data.rosters && data.rosters[seasonId];
    
    if (seasonRosters) {
      res.json(seasonRosters);
    } else {
      res.json({ rosterData: [], lastUpdated: null });
    }
  } catch (error) {
    console.error('Failed to load rosters:', error);
    res.status(500).json({ error: "Failed to load rosters" });
  }
});

// === ANNOUNCEMENTS ===
app.post("/api/league-data/announcements", requireAdmin, async (req, res) => {
  try {
    const { html } = req.body;
    if (!html || !html.trim()) {
      return res.status(400).json({ error: "HTML content required" });
    }

    const data = await getLeagueData();
    const newAnnouncement = {
      id: nid(),
      html: html.trim(),
      createdAt: Date.now()
    };
    
    data.announcements = data.announcements || [];
    data.announcements.unshift(newAnnouncement);
    await saveLeagueData(data);

    res.json({ success: true, announcement: newAnnouncement });
  } catch (error) {
    console.error('Failed to create announcement:', error);
    res.status(500).json({ error: "Failed to create announcement" });
  }
});

app.delete("/api/league-data/announcements", requireAdmin, async (req, res) => {
  try {
    const { id } = req.body;
    if (!id) {
      return res.status(400).json({ error: "Announcement ID required" });
    }

    const data = await getLeagueData();
    data.announcements = (data.announcements || []).filter(a => a.id !== id);
    await saveLeagueData(data);

    res.json({ success: true });
  } catch (error) {
    console.error('Failed to delete announcement:', error);
    res.status(500).json({ error: "Failed to delete announcement" });
  }
});

// === BUY-INS ===
app.post("/api/league-data/buyins", requireAdmin, async (req, res) => {
  try {
    const { seasonKey, updates } = req.body;
    if (!seasonKey || !updates) {
      return res.status(400).json({ error: "Season key and updates required" });
    }

    const data = await getLeagueData();
    data.buyins = data.buyins || {};
    data.buyins[seasonKey] = { ...data.buyins[seasonKey], ...updates };
    await saveLeagueData(data);

    res.json({ success: true });
  } catch (error) {
    console.error('Failed to update buy-ins:', error);
    res.status(500).json({ error: "Failed to update buy-ins" });
  }
});

// === WEEKLY CHALLENGES ===
app.post("/api/league-data/weekly", requireAdmin, async (req, res) => {
  try {
    const { entry } = req.body;
    if (!entry) {
      return res.status(400).json({ error: "Entry required" });
    }

    const data = await getLeagueData();
    const newEntry = { ...entry, id: entry.id || nid(), createdAt: entry.createdAt || Date.now() };
    
    data.weeklyList = data.weeklyList || [];
    data.weeklyList.unshift(newEntry);
    await saveLeagueData(data);

    res.json({ success: true, entry: newEntry });
  } catch (error) {
    console.error('Failed to create weekly challenge:', error);
    res.status(500).json({ error: "Failed to create weekly challenge" });
  }
});

app.delete("/api/league-data/weekly", requireAdmin, async (req, res) => {
  try {
    const { id } = req.body;
    if (!id) {
      return res.status(400).json({ error: "Challenge ID required" });
    }

    const data = await getLeagueData();
    data.weeklyList = (data.weeklyList || []).filter(w => w.id !== id);
    await saveLeagueData(data);

    res.json({ success: true });
  } catch (error) {
    console.error('Failed to delete weekly challenge:', error);
    res.status(500).json({ error: "Failed to delete weekly challenge" });
  }
});

// === MEMBERS ===
app.post("/api/league-data/members", requireAdmin, async (req, res) => {
  try {
    const { name } = req.body;
    if (!name || !name.trim()) {
      return res.status(400).json({ error: "Member name required" });
    }

    const data = await getLeagueData();
    const newMember = { id: nid(), name: name.trim() };
    
    data.members = data.members || [];
    data.members.push(newMember);
    await saveLeagueData(data);

    res.json({ success: true, member: newMember });
  } catch (error) {
    console.error('Failed to add member:', error);
    res.status(500).json({ error: "Failed to add member" });
  }
});

app.delete("/api/league-data/members", requireAdmin, async (req, res) => {
  try {
    const { id } = req.body;
    if (!id) {
      return res.status(400).json({ error: "Member ID required" });
    }

    const data = await getLeagueData();
    data.members = (data.members || []).filter(m => m.id !== id);
    data.waivers = (data.waivers || []).filter(w => w.userId !== id);
    await saveLeagueData(data);

    res.json({ success: true });
  } catch (error) {
    console.error('Failed to delete member:', error);
    res.status(500).json({ error: "Failed to delete member" });
  }
});

// === ROSTERS ===
app.post("/api/league-data/import-teams", requireAdmin, async (req, res) => {
  try {
    const { teams, seasonId, rosterData } = req.body;
    if (!Array.isArray(teams)) {
      return res.status(400).json({ error: "Teams array required" });
    }

    const data = await getLeagueData();
    const existingMembers = data.members || [];
    
    // Create a map of existing members by name to preserve IDs
    const membersByName = Object.fromEntries(existingMembers.map(m => [m.name, m]));
    
    // Import teams while preserving existing member IDs where possible
    data.members = teams.map(name => {
      const existing = membersByName[name];
      return existing ? existing : { id: nid(), name };
    });
    
    // Store roster data if provided
    if (seasonId && rosterData) {
      data.rosters = data.rosters || {};
      data.rosters[seasonId] = {
        rosterData,
        lastUpdated: new Date().toISOString()
      };
    }
    
    await saveLeagueData(data);
    
    res.json({ success: true, imported: teams.length });
  } catch (error) {
    console.error('Failed to import teams:', error);
    res.status(500).json({ error: "Failed to import teams" });
  }
});

app.get("/api/league-data/rosters", async (req, res) => {
  try {
    const { seasonId } = req.query;
    if (!seasonId) {
      return res.status(400).json({ error: "Season ID required" });
    }

    const data = await getLeagueData();
    const seasonRosters = data.rosters && data.rosters[seasonId];
    
    if (seasonRosters) {
      res.json(seasonRosters);
    } else {
      res.json({ rosterData: [], lastUpdated: null });
    }
  } catch (error) {
    console.error('Failed to load rosters:', error);
    res.status(500).json({ error: "Failed to load rosters" });
  }
});

// Capture weekly snapshot endpoint
app.post("/api/leagues/:leagueId/snapshot", requireAdmin, async (req, res) => {
  try {
    const { seasonId, weekNumber } = req.body;
    const { leagueId } = req.params;
    
    if (!seasonId || !weekNumber) {
      return res.status(400).json({ error: "Season ID and week number required" });
    }

    // Map frontend league ID to ESPN league ID
    const leagueConfigs = {
      'blitzzz': '226912',
      'sculpin': '58645'
    };
    
    const espnLeagueId = leagueConfigs[leagueId] || leagueId;

    const snapshot = await captureWeeklySnapshot({
      leagueId: espnLeagueId,
      seasonId,
      weekNumber,
      req
    });

    res.json({ success: true, snapshot });
  } catch (error) {
    console.error('Snapshot capture failed:', error);
    res.status(500).json({ error: error.message });
  }
});

// Get weekly snapshot
app.get("/api/leagues/:leagueId/snapshot/:seasonId/:weekNumber", async (req, res) => {
  try {
    const { leagueId, seasonId, weekNumber } = req.params;
    
    const leagueConfigs = {
      'blitzzz': '226912',
      'sculpin': '58645'
    };
    
    const espnLeagueId = leagueConfigs[leagueId] || leagueId;
    
    const snapshot = await getWeeklySnapshot(espnLeagueId, seasonId, parseInt(weekNumber));
    
    if (snapshot) {
      res.json(snapshot);
    } else {
      res.status(404).json({ error: "Snapshot not found" });
    }
  } catch (error) {
    console.error('Failed to retrieve snapshot:', error);
    res.status(500).json({ error: error.message });
  }
});

// Manual, one-off way to build the Trophy Case cache right now instead of
// waiting for the next scheduled background refresh (which normally
// happens automatically every ~30 minutes in-season). Handy right after
// deploying this feature for the first time, so you don't have to wait.
// This is completely safe to visit any time: it just calls the exact same
// refreshTrophyCaseCacheIfNeeded() function the automatic background job
// already calls on its own schedule - it can never get out of sync with
// it or "double build" anything. If the cache is already current for the
// latest completed week, it does nothing and just reports that. It only
// reads already-fetched ESPN data (via the weekly snapshots) and writes to
// the Trophy Case cache - it can't touch dues, transactions, rosters, or
// anything money-related. No admin login needed to visit it, same as the
// GET route right below it that just reads the cache.
app.get("/api/leagues/:leagueId/trophy-case-cache/:seasonId/rebuild", async (req, res) => {
  try {
    const { leagueId, seasonId } = req.params;

    const leagueConfigs = {
      'blitzzz': '226912',
      'sculpin': '58645'
    };

    const espnLeagueId = leagueConfigs[leagueId] || leagueId;

    // 2026-09-22: don't use leagueWeekOf() here - that relies on a cached
    // "week anchor" that only gets set/corrected during the normal
    // scheduled background refresh cycle (see __serverWeekAnchor in
    // runAutoRefreshForLeague). Calling this route on demand, right after a
    // fresh deploy before that cycle has run yet, meant the anchor was
    // still empty and leagueWeekOf() silently fell back to the old
    // "guess based on the calendar date" formula - which is exactly the
    // kind of guess this project moved away from elsewhere (see the "what
    // week is it" fix in the project notes). Ask ESPN directly instead,
    // the same authoritative field the Trophy Case page itself already
    // trusts (status.currentMatchupPeriod) - one cheap extra ESPN call,
    // but a correct one every time, deploy or no deploy.
    const settingsJson = await espnFetch({
      leagueId: espnLeagueId, seasonId, view: "mSettings", req: { headers: {} }, requireCookie: true
    });
    const currentWeekNum = Math.min(14, settingsJson?.status?.currentMatchupPeriod || 0);

    // 2026-09-22: repair any week whose SAVED data is missing or stuck
    // incomplete (e.g. captured too early, before its games were played)
    // before reading from it - otherwise this manual link just re-reads
    // the same stale data and reports nothing changed, instead of
    // actually fixing it the way the automatic background job eventually
    // would on its own (see ensureWeeklySnapshotsFresh above).
    const repairedWeeks = await ensureWeeklySnapshotsFresh(espnLeagueId, seasonId, currentWeekNum);

    const result = await refreshTrophyCaseCacheIfNeeded(espnLeagueId, seasonId, currentWeekNum);
    res.json({ ...result, currentWeekNum, repairedWeeks });
  } catch (error) {
    console.error('Manual Trophy Case cache rebuild failed:', error);
    res.status(500).json({ error: error.message });
  }
});

// Get the pre-computed Trophy Case cache for a season, if one has been
// built yet. This is what src/App.jsx's Trophy Case page reads FIRST,
// instead of recalculating every trophy from scratch on every page load -
// see computeTrophyCaseData()/refreshTrophyCaseCacheIfNeeded() below for how
// this cache actually gets built (automatically, in the background, once a
// week's games are all final - no page visit required to trigger it).
app.get("/api/leagues/:leagueId/trophy-case-cache/:seasonId", async (req, res) => {
  try {
    const { leagueId, seasonId } = req.params;

    const leagueConfigs = {
      'blitzzz': '226912',
      'sculpin': '58645'
    };

    const espnLeagueId = leagueConfigs[leagueId] || leagueId;

    const cache = await getTrophyCaseCache(espnLeagueId, seasonId);

    if (cache) {
      res.json(cache);
    } else {
      // Nothing computed yet (brand new season, or the very first auto-
      // refresh cycle hasn't run yet). The frontend falls back to computing
      // live from ESPN itself when it gets a 404 here, so this is safe.
      res.status(404).json({ error: "Trophy Case cache not built yet" });
    }
  } catch (error) {
    console.error('Failed to retrieve Trophy Case cache:', error);
    res.status(500).json({ error: error.message });
  }
});

// Get the saved Weekly Challenges cache for a season, if one has been
// built yet (see saveWeeklyChallengesCache()/getWeeklyChallengesCache()
// above). WeeklyView/HallOfFameView's Weekly Challenges section reads
// this FIRST and only falls back to recalculating live from the ESPN API
// when there's nothing here yet or the saved copy doesn't cover the
// weeks that are currently revealed.
app.get("/api/leagues/:leagueId/weekly-challenges-cache/:seasonId", async (req, res) => {
  try {
    const { leagueId, seasonId } = req.params;
    const leagueConfigs = { blitzzz: '226912', sculpin: '58645' };
    const espnLeagueId = leagueConfigs[leagueId] || leagueId;

    const cache = await getWeeklyChallengesCache(espnLeagueId, seasonId);

    if (cache) {
      res.json(cache);
    } else {
      // Nothing saved yet - the frontend computes live and posts it here
      // afterward, so this is safe.
      res.status(404).json({ error: "Weekly Challenges cache not built yet" });
    }
  } catch (error) {
    console.error('Failed to retrieve Weekly Challenges cache:', error);
    res.status(500).json({ error: error.message });
  }
});

// Save the computed Weekly Challenges winners for a season. Called by the
// browser right after it finishes computing them live, so the NEXT
// visitor (or this same browser on its next visit) can just read this
// saved copy instead of hitting the ESPN API and recalculating from
// scratch every time.
app.post("/api/leagues/:leagueId/weekly-challenges-cache/:seasonId", async (req, res) => {
  try {
    const { leagueId, seasonId } = req.params;
    const leagueConfigs = { blitzzz: '226912', sculpin: '58645' };
    const espnLeagueId = leagueConfigs[leagueId] || leagueId;

    const { winners, throughWeek } = req.body || {};
    if (!winners || typeof winners !== 'object') {
      return res.status(400).json({ error: "Missing 'winners' in request body" });
    }

    await saveWeeklyChallengesCache(espnLeagueId, seasonId, { winners, throughWeek: throughWeek || 0, savedAt: new Date().toISOString() });
    res.json({ ok: true });
  } catch (error) {
    console.error('Failed to save Weekly Challenges cache:', error);
    res.status(500).json({ error: error.message });
  }
});

// ---------------------------------------------------------
// Waiver Report Card snapshot (2026-10-27)
// The Waiver Report Card page calculates its report from ESPN (about 10
// seconds, a few dozen ESPN calls) once a week's games are final, then saves
// it here so every other visit - and every other visitor - just reads this
// saved copy instantly. Same idea as the Weekly Challenges cache above.
//
// Storage: reuses the generic espn_raw_cache table (get/saveEspnRawCache,
// defined further down) under its own cache key instead of weekly_snapshots,
// because the playoff odds / power rankings code reads EVERY row in
// weekly_snapshots for a season and expects real weekly data - a different
// table keeps this completely out of their way. Falls back to a JSON file
// when there's no database, like every other cache in this file.
// ---------------------------------------------------------
const WAIVER_REPORT_CACHE_KEY = "waiver-report-card";

app.get("/api/leagues/:leagueId/waiver-report-cache/:seasonId", async (req, res) => {
  try {
    const { leagueId, seasonId } = req.params;
    const leagueConfigs = { blitzzz: '226912', sculpin: '58645' };
    const espnLeagueId = leagueConfigs[leagueId] || leagueId;

    const cache = await getEspnRawCache(espnLeagueId, seasonId, WAIVER_REPORT_CACHE_KEY);
    if (cache) {
      res.json(cache);
    } else {
      // Nothing saved yet - the page calculates it live and posts it here afterward
      res.status(404).json({ error: "Waiver Report Card snapshot not built yet" });
    }
  } catch (error) {
    console.error('Failed to retrieve Waiver Report Card snapshot:', error);
    res.status(500).json({ error: error.message });
  }
});

app.post("/api/leagues/:leagueId/waiver-report-cache/:seasonId", async (req, res) => {
  try {
    const { leagueId, seasonId } = req.params;
    const leagueConfigs = { blitzzz: '226912', sculpin: '58645' };
    const espnLeagueId = leagueConfigs[leagueId] || leagueId;

    const { report } = req.body || {};
    // Make sure it really is a waiver report before saving, so a bad request
    // can never leave the page with something it can't draw.
    const looksRight =
      report && typeof report === "object" &&
      Number.isFinite(report.throughWeek) && report.throughWeek >= 0 &&
      Number.isFinite(report.pointsPerDollar) &&
      Array.isArray(report.rows) && report.rows.length <= 40 &&
      Array.isArray(report.awards) && report.awards.length <= 20 &&
      Array.isArray(report.winLog);
    if (!looksRight) {
      return res.status(400).json({ error: "Missing or invalid 'report' in request body" });
    }

    // Never let an older calculation overwrite a newer saved one.
    const existing = await getEspnRawCache(espnLeagueId, seasonId, WAIVER_REPORT_CACHE_KEY);
    if (existing && Number.isFinite(existing.throughWeek) && existing.throughWeek > report.throughWeek) {
      return res.json({ ok: true, skipped: true });
    }

    await saveEspnRawCache(espnLeagueId, seasonId, WAIVER_REPORT_CACHE_KEY, {
      report,
      throughWeek: report.throughWeek,
      savedAt: new Date().toISOString()
    });
    res.json({ ok: true });
  } catch (error) {
    console.error('Failed to save Waiver Report Card snapshot:', error);
    res.status(500).json({ error: error.message });
  }
});

// Get the pre-computed Power Rankings/Playoff Odds/Strength of Schedule
// cache for a season, if one has been built yet. This is what the Power
// Rankings page reads FIRST - see computePowerRankingsPageData()/
// refreshPowerRankingsCacheIfNeeded() above for how it gets built
// automatically, once a week's games are final.
app.get("/api/leagues/:leagueId/power-rankings-cache/:seasonId", async (req, res) => {
  try {
    const { leagueId, seasonId } = req.params;
    const leagueConfigs = { blitzzz: '226912', sculpin: '58645' };
    const espnLeagueId = leagueConfigs[leagueId] || leagueId;

    const cache = await getPowerRankingsCache(espnLeagueId, seasonId);

    if (cache) {
      res.json(cache);
    } else {
      res.status(404).json({ error: "Power Rankings cache not built yet" });
    }
  } catch (error) {
    console.error('Failed to retrieve Power Rankings cache:', error);
    res.status(500).json({ error: error.message });
  }
});

// Manual, one-off way to build the Power Rankings cache right now - same
// idea as the Trophy Case rebuild route above (safe to visit any time, no
// admin login needed, can't touch anything money-related).
app.get("/api/leagues/:leagueId/power-rankings-cache/:seasonId/rebuild", async (req, res) => {
  try {
    const { leagueId, seasonId } = req.params;
    const leagueConfigs = { blitzzz: '226912', sculpin: '58645' };
    const espnLeagueId = leagueConfigs[leagueId] || leagueId;

    const settingsJson = await espnFetch({
      leagueId: espnLeagueId, seasonId, view: "mSettings", req: { headers: {} }, requireCookie: true
    });
    const currentWeekNum = Math.min(14, settingsJson?.status?.currentMatchupPeriod || 0);

    const repairedWeeks = await ensureWeeklySnapshotsFresh(espnLeagueId, seasonId, currentWeekNum);

    const result = await refreshPowerRankingsCacheIfNeeded(espnLeagueId, seasonId, currentWeekNum);
    res.json({ ...result, currentWeekNum, repairedWeeks });
  } catch (error) {
    console.error('Manual Power Rankings cache rebuild failed:', error);
    res.status(500).json({ error: error.message });
  }
});

// Get all snapshots for a season
app.get("/api/leagues/:leagueId/snapshots/:seasonId", async (req, res) => {
  try {
    const { leagueId, seasonId } = req.params;
    
    const leagueConfigs = {
      'blitzzz': '226912',
      'sculpin': '58645'
    };
    
    const espnLeagueId = leagueConfigs[leagueId] || leagueId;
    
    const snapshots = await getSeasonSnapshots(espnLeagueId, seasonId);
    res.json({ snapshots });
  } catch (error) {
    console.error('Failed to retrieve snapshots:', error);
    res.status(500).json({ error: error.message });
  }
});

// Get team history
app.get("/api/leagues/:leagueId/team-history/:seasonId/:teamId", async (req, res) => {
  try {
    const { leagueId, seasonId, teamId } = req.params;
    
    const leagueConfigs = {
      'blitzzz': '226912',
      'sculpin': '58645'
    };
    
    const espnLeagueId = leagueConfigs[leagueId] || leagueId;
    
    const history = await getTeamHistory(espnLeagueId, seasonId, parseInt(teamId));
    res.json({ history });
  } catch (error) {
    console.error('Failed to retrieve team history:', error);
    res.status(500).json({ error: error.message });
  }
});


// Strength of schedule - PROXY TO PYTHON
app.get("/api/leagues/:leagueId/strength-of-schedule/:seasonId", async (req, res) => {
  try {
    const { leagueId, seasonId } = req.params;
    const currentWeek = parseInt(req.query.currentWeek) || 1;
    
    const leagueConfigs = { blitzzz: '226912', sculpin: '58645' };
    const espnLeagueId = leagueConfigs[leagueId] || leagueId;
    
    const espn_s2 = req.cookies?.espn_s2 || process.env.ESPN_S2;
    const swid = req.cookies?.swid || process.env.SWID;
    
    console.log(`[SOS] Calling Python service for league: ${espnLeagueId}, season: ${seasonId}, week: ${currentWeek}`);
    
    // Use the same helper as other endpoints
    const data = await callPythonService('/strength-of-schedule', {
      leagueId: espnLeagueId,
      seasonId: seasonId,
      currentWeek: currentWeek,
      espn_s2: espn_s2,
      swid: swid
    });
    
    res.json(data);
    
  } catch (error) {
    console.error('[SOS] Failed:', error);
    res.status(500).json({ 
      error: 'Failed to calculate strength of schedule',
      details: error.message 
    });
  }
});
app.post("/api/league-data/reset-waivers", requireAdmin, async (req, res) => {
  try {
    const data = await getLeagueData();
    data.waivers = [];
    data.announcements = [];
    await saveLeagueData(data);
    res.json({ success: true });
  } catch (error) {
    console.error('Failed to reset waivers:', error);
    res.status(500).json({ error: "Failed to reset waivers" });
  }
});

// === LEAGUE SETTINGS ===
app.post("/api/league-data/settings", requireAdmin, async (req, res) => {
  try {
    const { html } = req.body;
    if (html === undefined || html === null) {
      return res.status(400).json({ error: "HTML content required" });
    }

    const data = await getLeagueData();
    data.leagueSettingsHtml = String(html).trim();
    await saveLeagueData(data);

    res.json({ success: true });
  } catch (error) {
    console.error('Failed to save league settings:', error);
    res.status(500).json({ error: "Failed to save league settings" });
  }
});

// === TRADING BLOCK ===
app.post("/api/league-data/trading", requireAdmin, async (req, res) => {
  try {
    const { trade } = req.body;
    if (!trade) {
      return res.status(400).json({ error: "Trade data required" });
    }

    const data = await getLeagueData();
    const newTrade = { ...trade, id: nid(), createdAt: Date.now() };
    
    data.tradeBlock = data.tradeBlock || [];
    data.tradeBlock.unshift(newTrade);
    await saveLeagueData(data);

    res.json({ success: true, trade: newTrade });
  } catch (error) {
    console.error('Failed to add trade:', error);
    res.status(500).json({ error: "Failed to add trade" });
  }
});


app.delete("/api/league-data/trading", requireAdmin, async (req, res) => {
  try {
    const { id } = req.body;
    if (!id) {
      return res.status(400).json({ error: "Trade ID required" });
    }

    const data = await getLeagueData();
    data.tradeBlock = (data.tradeBlock || []).filter(t => t.id !== id);
    await saveLeagueData(data);

    res.json({ success: true });
  } catch (error) {
    console.error('Failed to delete trade:', error);
    res.status(500).json({ error: "Failed to delete trade" });
  }
});

// === DUES PAYMENTS ===
app.post("/api/league-data/dues-payments", requireAdmin, async (req, res) => {
  try {
    const { seasonId, updates } = req.body;
    if (!seasonId || !updates) {
      return res.status(400).json({ error: "Season ID and updates required" });
    }

    const data = await getLeagueData();
    data.duesPayments = data.duesPayments || {};
    data.duesPayments[seasonId] = { ...data.duesPayments[seasonId], ...updates };
    await saveLeagueData(data);

    res.json({ success: true });
  } catch (error) {
    console.error('Failed to update dues payments:', error);
    res.status(500).json({ error: "Failed to update dues payments" });
  }
});

// =========================
// Polls System
// =========================
async function loadPolls() {
  console.log('=== LOADPOLLS DEBUG ===');
  console.log('DATABASE_URL exists:', !!DATABASE_URL);
  
  if (DATABASE_URL) {
    try {
      console.log('Trying to load from database...');
      const client = await pool.connect();
      const result = await client.query('SELECT * FROM polls_data ORDER BY updated_at DESC LIMIT 1');
      client.release();
      
      console.log('Database query result:', result.rows.length, 'rows');
      if (result.rows.length > 0) {
        console.log('Database polls data:', result.rows[0].polls);
        console.log('Database votes data:', result.rows[0].votes);
        
        return {
          polls: result.rows[0].polls || {},
          votes: result.rows[0].votes || {},
          teamCodes: result.rows[0].team_codes || {}
        };
      }
    } catch (err) {
      console.error('Database polls load error:', err);
    }
  }
  
  console.log('Trying to load from file system...');
  const fileResult = await readJson("polls.json", { polls: {}, votes: {}, teamCodes: {} });
  console.log('File system polls data:', fileResult);
  console.log('=== END LOADPOLLS DEBUG ===');
  
  return fileResult;
}

async function savePolls(pollsState) {
  console.log('=== SAVEPOLLS DEBUG ===');
  console.log('Saving polls state:', pollsState);
  console.log('Polls object:', pollsState.polls);
  console.log('Polls type:', typeof pollsState.polls);
  console.log('Polls keys:', Object.keys(pollsState.polls || {}));
  
  if (DATABASE_URL) {
    try {
      const client = await pool.connect();
      
      // Delete any duplicate/empty rows first
      await client.query('DELETE FROM polls_data WHERE id > 1');
      
      // Update the first row (which has your existing data)
      const updateResult = await client.query(
        'UPDATE polls_data SET polls = $1, votes = $2, team_codes = $3, updated_at = CURRENT_TIMESTAMP WHERE id = 1',
        [JSON.stringify(pollsState.polls || {}), JSON.stringify(pollsState.votes || {}), JSON.stringify(pollsState.teamCodes || {})]
      );
      
      // If no row exists with id=1, insert it
      if (updateResult.rowCount === 0) {
        await client.query(
          'INSERT INTO polls_data (id, polls, votes, team_codes) VALUES (1, $1, $2, $3) ON CONFLICT (id) DO UPDATE SET polls = $1, votes = $2, team_codes = $3, updated_at = CURRENT_TIMESTAMP',
          [JSON.stringify(pollsState.polls || {}), JSON.stringify(pollsState.votes || {}), JSON.stringify(pollsState.teamCodes || {})]
        );
      }
      
      client.release();
      console.log('Saved to database');
    } catch (err) {
      console.error('Database polls save error:', err);
      // Fall back to file system
      await writeJson("polls.json", pollsState);
    }
  } else {
    console.log('Saving to file system...');
    await writeJson("polls.json", pollsState);
    console.log('Saved to file system');
  }
  console.log('=== END SAVEPOLLS DEBUG ===');
}

const FRIENDLY_WORDS = [
  "MANGO","FALCON","TIGER","ORCA","BISON","HAWK","PANDA","EAGLE","MAPLE","CEDAR","ONYX","ZINC",
  "SAPPHIRE","COBALT","QUARTZ","NEON","NOVA","COMET","BOLT","BLITZ","STORM","GLACIER","RAPTOR",
  "VIPER","COUGAR","WOLF","SHARK","LYNX","OTTER","MOOSE","BEAR","FOX","RAVEN","ROBIN","DRAGON",
  "PHOENIX","ORBIT","ROCKET","ATLAS","APEX","DELTA","OMEGA","THUNDER","SURGE","WAVE","EMBER",
  "FROST","POLAR","COSMIC","SHADOW","AQUA"
];
const randomFriendlyCode = () => FRIENDLY_WORDS[Math.floor(Math.random() * FRIENDLY_WORDS.length)];

app.post("/api/polls/issue-team-codes", async (req, res) => {
  const adminHeader = req.header("x-admin");
  const validPasswords = [ADMIN_PASSWORD, "cocoshouse", "temporary420"];  // ← Make sure this line exists
  if (!validPasswords.includes(adminHeader)) {
    return res.status(401).send("Unauthorized");
  }
  
  const { seasonId, teams } = req.body || {};
  if (!seasonId || !Array.isArray(teams)) return res.status(400).send("Missing seasonId or teams[]");
  
  // ... rest of the function stays the same  
  const pollsState = await loadPolls();
  const used = new Set(Object.values(pollsState.teamCodes || {}).map(v => v.code));
  const issued = [];
  
  for (const t of teams) {
    const key = `${seasonId}:${t.id}`;
    if (!pollsState.teamCodes[key]) {
      let code;
      do { code = randomFriendlyCode(); } while (used.has(code));
      used.add(code);
      pollsState.teamCodes[key] = { code, createdAt: Date.now() };
    }
    issued.push({ teamId: t.id, teamName: t.name, code: pollsState.teamCodes[key].code });
  }
  
  await savePolls(pollsState);
  res.json({ issued: issued.length, codes: issued });
});

app.post("/api/polls/vote", async (req, res) => {
  const { pollId, optionId, seasonId, teamCode } = req.body || {};
  if (!pollId || !optionId || !seasonId || !teamCode) return res.status(400).send("Missing fields");
  
  const pollsState = await loadPolls();
  let teamId = null;
  
  for (const [k,v] of Object.entries(pollsState.teamCodes)) {
    if (k.startsWith(`${seasonId}:`) && String(v.code).toUpperCase() === String(teamCode).toUpperCase()) { 
      teamId = Number(k.split(":")[1]); 
      break; 
    }
  }
  
  if (!teamId) return res.status(403).send("Invalid code");
  
  const poll = pollsState.polls[pollId];
  if (poll && poll.closed) return res.status(423).send("This poll is closed");
  
  pollsState.votes[pollId] = pollsState.votes[pollId] || {};
  pollsState.votes[pollId][teamId] = optionId;
  
  await savePolls(pollsState);
  res.json({ ok: true, byTeam: pollsState.votes[pollId] });
});

app.get("/api/polls", async (req, res) => {
  const seasonId = String(req.query?.seasonId || "");
  const leagueId = String(req.query?.leagueId || "default");  // ← ADD THIS
  const pollsState = await loadPolls();
  
  console.log('=== POLLS DEBUG ===');
  console.log('Request seasonId:', seasonId);
  console.log('Request leagueId:', leagueId);  // ← ADD THIS
  console.log('All polls in state:', Object.keys(pollsState.polls || {}));
  
  // Filter polls by league  ← ADD THIS FILTERING
  const leaguePolls = Object.values(pollsState.polls || {}).filter(p => 
    (p.leagueId || 'default') === leagueId
  );
  
  const out = leaguePolls.map(p => {  // ← CHANGE FROM Object.values to leaguePolls
    const byTeam = pollsState.votes?.[p.id] || {};
    const tally = {};
    Object.values(byTeam).forEach(opt => { tally[opt] = (tally[opt] || 0) + 1; });
    const codesTotal = seasonId
      ? Object.keys(pollsState.teamCodes || {}).filter(k => k.startsWith(`${seasonId}:`)).length
      : Object.keys(pollsState.teamCodes || {}).length;
    return {
      id: p.id, question: p.question, closed: !!p.closed,
      options: (p.options || []).map(o => ({ id: o.id, label: o.label, votes: tally[o.id] || 0 })),
      codesUsed: Object.keys(byTeam).length, codesTotal
    };
  });
  
  console.log('Filtered output for league:', leagueId, out.length, 'polls');
  console.log('=== END POLLS DEBUG ===');
  
  res.json({ polls: out });
});

app.post("/api/polls/create", async (req, res) => {
  const adminHeader = req.header("x-admin");
  const validPasswords = [ADMIN_PASSWORD, "cocoshouse", "temporary420"];
  if (!validPasswords.includes(adminHeader)) {
    return res.status(401).send("Unauthorized");
  }
  
  const { question, options, leagueId } = req.body || {};  // ← ADD leagueId
  if (!question || !Array.isArray(options) || options.length < 2) return res.status(400).send("Bad request");
  
  const pollsState = await loadPolls();
  const id = nid();
  pollsState.polls[id] = { 
    id, 
    question: String(question), 
    closed: false, 
    leagueId: leagueId || 'default',  // ← ADD THIS LINE
    options: options.map(label => ({ id: nid(), label: String(label) })) 
  };
  
  await savePolls(pollsState);
  res.json({ ok: true, pollId: id });
});

app.post("/api/polls/close", async (req, res) => {
  const adminHeader = req.header("x-admin");
  const validPasswords = [ADMIN_PASSWORD, "cocoshouse", "temporary420"];
  if (!validPasswords.includes(adminHeader)) {
    return res.status(401).send("Unauthorized");
  }
  const { pollId, closed } = req.body || {};
  
  const pollsState = await loadPolls();
  if (!pollId || !pollsState.polls[pollId]) return res.status(404).send("Not found");
  
  pollsState.polls[pollId].closed = !!closed;
  await savePolls(pollsState);
  res.json({ ok: true });
});

app.post("/api/polls/delete", async (req, res) => {
  const adminHeader = req.header("x-admin");
  const validPasswords = [ADMIN_PASSWORD, "cocoshouse", "temporary420"];
  if (!validPasswords.includes(adminHeader)) {
    return res.status(401).send("Unauthorized");
  }
  
  const { pollId } = req.body || {};  // ← ADD THIS LINE
  if (!pollId) return res.status(400).send("Missing pollId");
  
  const pollsState = await loadPolls();
  if (pollsState.polls[pollId]) delete pollsState.polls[pollId];
  if (pollsState.votes[pollId]) delete pollsState.votes[pollId];
  
  await savePolls(pollsState);
  res.json({ ok: true });
});

app.post("/api/polls/edit", async (req, res) => {
  const adminHeader = req.header("x-admin");
  const validPasswords = [ADMIN_PASSWORD, "cocoshouse", "temporary420"];
  if (!validPasswords.includes(adminHeader)) {
    return res.status(401).send("Unauthorized");
  }
  
  const { pollId, question, newOptions } = req.body || {};  // ← ADD THIS LINE
  if (!pollId || !question || !Array.isArray(newOptions)) return res.status(400).send("Bad request");
  
  const pollsState = await loadPolls();
  const poll = pollsState.polls[pollId];
  if (!poll) return res.status(404).send("Poll not found");
  
  poll.question = String(question);
  const existingOptionIds = new Set(poll.options.map(o => o.id));
  
  for (const newOption of newOptions) {
    if (!poll.options.find(o => o.label === newOption)) {
      poll.options.push({ id: nid(), label: String(newOption) });
    }
  }
  
  await savePolls(pollsState);
  res.json({ ok: true });
});
app.get("/api/polls/team-codes", async (req, res) => {
  const adminHeader = req.header("x-admin");
  const validPasswords = [ADMIN_PASSWORD, "cocoshouse", "temporary420"];  // ← UPDATE THIS LINE
  if (!validPasswords.includes(adminHeader)) {
    return res.status(401).send("Unauthorized");
  }
  
  const seasonId = req.query?.seasonId;
  if (!seasonId) return res.status(400).send("Missing seasonId");
  
  // ... rest of function unchanged  
  const pollsState = await loadPolls();
  const rows = [];
  
  for (const [k,v] of Object.entries(pollsState.teamCodes || {})) {
    if (k.startsWith(`${seasonId}:`)) {
      rows.push({ teamId: Number(k.split(":")[1]), code: v.code, createdAt: v.createdAt });
    }
  }
  
  res.json({ codes: rows });
});

// =========================
// Progress tracking for ESPN operations
// =========================
const jobProgress = new Map();
function setProgress(jobId, pct, msg) {
  if (!jobId) return;
  jobProgress.set(jobId, { 
    pct: Math.max(0, Math.min(100, Math.round(pct))), 
    msg: String(msg || ""), 
    t: Date.now() 
  });
}
app.get("/api/progress", (req, res) => {
  const { jobId } = req.query || {};
  res.json(jobProgress.get(jobId) || { pct: 0, msg: "" });
});

// =========================
// Week helpers
// =========================
const WEEK_START_DAY = 3;
const LEAGUE_TZ = "America/Los_Angeles";

// 2026-08-25: everything below this point that decides "what day/week is
// this" now explicitly converts to Pacific Time first via toPT(). Before
// this fix, these functions just used the SERVER's own clock - fine on a
// laptop set to Pacific, but this site runs on Render's cloud servers,
// which almost certainly run on UTC. A transaction at, say, 8:00 PM
// Tuesday in Los Angeles is already 3:00 AM Wednesday in UTC - so without
// this conversion, a pickup made late Tuesday night (still well within
// that week, by league rules) could get silently counted as NEXT week's
// transaction instead, exactly the kind of "why does the site show 3 adds
// when I only made 2" complaint this needs to never cause.
function toPT(d){ return new Date(new Date(d).toLocaleString("en-US", { timeZone: LEAGUE_TZ })); }

function fmtPT(dateLike){ return new Date(dateLike).toLocaleString("en-US", { timeZone: LEAGUE_TZ }); }
function normalizeEpoch(x){
  if (x == null) return Date.now();
  if (typeof x === "string") x = Number(x);
  
  // Handle very large timestamps (likely already in milliseconds but incorrect)
  if (x > 1e15) return Date.now(); // Use current time for corrupted timestamps
  
  // Check if it's already in milliseconds (13 digits) vs seconds (10 digits)
  if (x > 1e12) return x; // Already milliseconds
  if (x > 1e9 && x < 1e12) return x * 1000; // Convert seconds to milliseconds
  
  return x;
}

function isWithinWaiverWindow(dateLike){
  const z = toPT(dateLike);
  if (z.getDay() !== 4) return false; // Thursday
  const minutes = z.getHours()*60 + z.getMinutes();
  return minutes <= 4*60 + 30; // 4:30 AM (keep same early morning window)
}
function startOfLeagueWeek(date){
  const z = toPT(date);
  const base = new Date(z); base.setHours(0,0,0,0);
  const back = (base.getDay() - WEEK_START_DAY + 7) % 7;
  base.setDate(base.getDate() - back);
  if (z < base) base.setDate(base.getDate() - 7);
  return base;
}
function firstWednesdayOfSeptember(year){
  const d = toPT(new Date(year, 8, 1));
  const offset = (3 - d.getDay() + 7) % 7; // 3 = Wednesday
  d.setDate(d.getDate() + offset);
  d.setHours(0,0,0,0);
  return d;
}

// 2026-08-25: this used to be the ONLY way the server knew "when is week
// 1" for a season - it just assumed week 1 always starts the first
// Wednesday of September. That's wrong (2026's actual Week 1 kickoff is
// Sept 9, the SECOND Wednesday) and matters for real money here: this is
// what buckets waiver/free-agent transactions into a week for the
// "2 free adds, then $5 each" rule. Instead of guessing, we now ask ESPN
// directly what week it currently thinks the season is on (see the
// matching fix + full rationale in src/App.jsx), and use that as an
// anchor to count every other week from. This cache holds that answer
// once it's been fetched - buildOfficialReport() and the auto-refresh
// cycle below are what fill it in, since both already fetch ESPN's
// mSettings view anyway (no extra network call needed).
const __serverWeekAnchor = {}; // { [seasonYear]: { week, start } }

// The effective "week 1 start" date to count weeks from - derived from
// ESPN's own answer if we have one for this season, otherwise the old
// September-guess formula as a fallback (only used before ESPN's answer
// has loaded, or if that request failed).
function effectiveWeek1Start(seasonYear){
  const anchor = __serverWeekAnchor[seasonYear];
  if (anchor) {
    const w1 = new Date(anchor.start);
    w1.setDate(w1.getDate() - (anchor.week - 1) * 7);
    return w1;
  }
  return firstWednesdayOfSeptember(Number(seasonYear));
}

const DAY = 24*60*60*1000;
function weekBucket(date, seasonYear) {
  const z = toPT(date);
  const w1 = effectiveWeek1Start(seasonYear);
  
  // Calculate week number using UTC to avoid DST issues
  const zUTC = Date.UTC(z.getFullYear(), z.getMonth(), z.getDate());
  const w1UTC = Date.UTC(w1.getFullYear(), w1.getMonth(), w1.getDate());
  const diff = zUTC - w1UTC;
  let week = Math.floor(diff / (7 * 24 * 60 * 60 * 1000)) + 1;
  
  if (week < 1) week = 0;
  
  // Calculate start date by adding days, not milliseconds, to avoid DST issues
  const start = new Date(w1.getTime());
  start.setDate(w1.getDate() + (week - 1) * 7);
  start.setHours(0, 0, 0, 0);
  
  return { week, start };
}

function leagueWeekOf(date, seasonYear){
  const start = startOfLeagueWeek(date);
  const week1 = startOfLeagueWeek(effectiveWeek1Start(seasonYear));
  let week = Math.floor((start - week1) / (7*24*60*60*1000)) + 1;
  if (start < week1) week = 0;
  return { week, start };
}

function weekRangeLabelDisplay(start){
  const wed = new Date(start); 
  wed.setHours(0,0,0,0);
  
  const tue = new Date(wed.getTime()); // Use getTime() to avoid reference issues
  tue.setDate(wed.getDate() + 6); 
  tue.setHours(23,59,59,999); // Set to end of day
  
  const short = (d) => {
    const date = new Date(d);
    return date.toLocaleDateString(undefined, {month:"short", day:"numeric", timeZone: "America/Los_Angeles"});
  };
  
  return `${short(wed)}—${short(tue)} (cutoff Tue 11:59 PM PT)`;
}

//  STEP 3 - EXTRACT MOVES
// Enhanced method inference with better classification
//  Converts ESPN format to internal format (Classifies as PROCESS/EXECUTE/CANCEL)

function enhancedInferMethod(typeStr, typeNum, transaction, item) {
  const s = String(typeStr ?? "").toUpperCase();
  
  // Check for failed waiver indicators first
  if (transaction?.statusType === "ROSTER_UPDATE_FAILED" || 
      transaction?.statusType === "FAILED" ||
      (transaction?.status && String(transaction.status).includes("FAILED"))) {
    return "CANCEL";
  }
  
  // Handle ESPN's execution types directly
  if (transaction?.executionType) {
    const execType = String(transaction.executionType).toUpperCase();
    if (execType === "CANCEL") return "CANCEL";
    if (execType === "PROCESS") return "PROCESS"; // Waivers
    if (execType === "EXECUTE") return "EXECUTE"; // Free agents
  }
  
  // Fallback to string matching
  if (/CANCEL/i.test(s)) return "CANCEL";
  if (/PROCESS|WAIVER/i.test(s)) return "PROCESS";
  if (/EXECUTE/i.test(s)) return "EXECUTE";
  if (/DRAFT/i.test(s) || typeNum === 0) return "DRAFT";
  
  // Default fallback
  return "EXECUTE";
}

// Enhanced draft data fetching
async function fetchDraftData({ leagueId, seasonId, req, onProgress }) {
  onProgress?.(0, 1, "Fetching draft data...");
  
  try {
    const draftJson = await espnFetch({ 
      leagueId, seasonId, view: "mDraftDetail", req, requireCookie: true 
    });
    
    const picks = (draftJson?.draftDetail?.picks || []).map(pick => ({
      teamId: pick.teamId,
      playerId: pick.playerId || pick.player?.id,
      pickNumber: pick.pickNumber || pick.overallPickNumber,
      round: pick.roundId,
      executionDate: pick.date || draftJson?.draftDetail?.draftSettings?.date
    // Same pre-draft placeholder exclusion as the /api/draft route above
    // (corrected: the real placeholder value is -1, not -15999).
    })).filter(p => p.playerId && p.playerId !== -1 && p.teamId);
    
    console.log(`[DEBUG] Found ${picks.length} draft picks`);
    return picks;
  } catch (error) {
    console.error('[DEBUG] Failed to fetch draft data:', error.message);
    return [];
  }
}

// Enhanced transaction validation with draft awareness
function isGenuineAddWithDraftContext(move, series, draftPicks, seasonYear) {
  if (move.method === "DRAFT") return true;
  if (!move.playerId) return true;
  
  const teamId = move.teamIdRaw || move.teamId;
  const playerId = move.playerId; // Define playerId here
  
  const wasDrafted = draftPicks.some(pick => 
    pick.teamId === teamId && pick.playerId === playerId
  );
  
  if (wasDrafted) {
    console.log(`[DEBUG] Player ${playerId} was drafted by team ${teamId}, skipping add validation`);
    return false;
  }
  
  return isGenuineAddBySeries(move, series, seasonYear);
}

const isOwnerAtSomeSP = (series, pid, teamId, sp) => {
  const candidates = [sp, sp-1, sp+1].filter(x => x>=1 && x < series.roster.length);
  return candidates.some(s => series.roster?.[s]?.[teamId]?.has(pid));
};

//  STEP 4 - VALIDATE TRANSACTIONS
//  ✅ FILTERS OUT FAILED WAIVER BIDS
async function validateTransactions(transactions, series, draftPicks, seasonYear, { leagueId, seasonId, req }) {
  console.log(`[DEBUG] Starting roster-verified validation of ${transactions.length} raw transactions`);
  
  // Step 1: Only filter out CANCEL transactions
  let validTransactions = transactions.filter(t => t.method !== "CANCEL");
  console.log(`[DEBUG] After CANCEL filtering: ${validTransactions.length} transactions`);
  
  // Step 2: Build paired transactions by txId
  const txPairsByKey = new Map();
  
  for (const r of validTransactions) {
    const txId = r.eventId || `${r.teamIdRaw || r.teamId}-${Math.floor(new Date(r.date).getTime() / 1000)}`;
    const key = `${txId}|${r.teamIdRaw || r.teamId}`;
    
    let rec = txPairsByKey.get(key);
    if (!rec) {
      rec = { 
        txId, 
        ts: new Date(r.date).getTime(), 
        method: r.method, 
        sp: r.sp || weekBucket(r.date, seasonId).week,
        teamId: r.teamIdRaw || r.teamId,
        teamIdRaw: r.teamIdRaw || r.teamId,
        team: r.team,
        add: null, 
        drop: null,
        originalTransaction: r,
        bidAmount: r.bidAmount,
        executionType: r.executionType
      };
      txPairsByKey.set(key, rec);
    }
    
    if (r.action === "ADD") rec.add = r.playerId;
    if (r.action === "DROP") rec.drop = r.playerId;
  }
  
  const txPairs = [...txPairsByKey.values()].filter(x => x.add || x.drop);
  console.log(`[DEBUG] Built ${txPairs.length} transaction pairs`);
  
  // Build a map of all drops to detect later drops of added players
  const allDrops = new Map(); // playerId -> [{teamId, timestamp}, ...]
  for (const rec of txPairs) {
    if (rec.drop) {
      if (!allDrops.has(rec.drop)) allDrops.set(rec.drop, []);
      allDrops.get(rec.drop).push({ teamId: rec.teamId, ts: rec.ts });
    }
  }
  
  // Process transactions
  const kept = [];
  let processWinners = 0;
  let processLosers = 0;
  
  for (const rec of txPairs) {
    // Always keep standalone drops
    if (rec.drop && !rec.add) {
      kept.push(rec);
      continue;
    }

    // === WAIVER VALIDATION LOGIC (episode-aware) ===
    // Fixed 2026-09-09: this used to only run for rec.method === "PROCESS"
    // (ESPN-labeled waivers) - any add ESPN/our own method-guessing labeled
    // "EXECUTE" (free agent) was kept unconditionally with zero roster
    // verification, on the assumption that a free-agent add is always
    // instant. That assumption broke a real case: Hac placed a $0 FAAB bid
    // on a free agent (Jordyn Tyson) that was still sitting unprocessed in
    // ESPN's queue - ESPN's own Recent Activity page confirmed nothing had
    // happened yet - but enhancedInferMethod's fallback (nothing else
    // matched) defaulted it to "EXECUTE", so it sailed through here as if
    // already on the roster, and showed up on the site as a done deal.
    // Now EXECUTE adds get the exact same roster-verified check PROCESS
    // adds already did - if the player's actually on the team's roster (or
    // provably was, via an intervening drop), it's kept exactly as before;
    // if not, it's correctly treated as not-yet-real instead of trusted
    // blindly. This changes nothing for a genuinely-completed free-agent
    // add (it'll still show up on the roster and pass), it only stops
    // still-pending ones from being displayed as done.
    if ((rec.method === "PROCESS" || rec.method === "EXECUTE") && rec.add) {
  // Check for explicit failure status
  if (rec.originalTransaction?.statusType === "ROSTER_UPDATE_FAILED" ||
      rec.originalTransaction?.statusType === "FAILED" ||
      (rec.originalTransaction?.status && String(rec.originalTransaction.status).includes("FAILED"))) {
    console.log(`[DEBUG] Waiver explicitly marked as failed: Team ${rec.teamId} tried to add player ${rec.add}`);
    continue;
  }
  
  const playerId = rec.add;
  const teamId = rec.teamId;
  const waiverTimestamp = rec.ts;
  const waiverSp = rec.sp || weekBucket(new Date(waiverTimestamp), seasonId).week;

  // 1) Primary roster check (±1 SP window)
  const onRoster = isOwnerAtSomeSP(series, playerId, teamId, waiverSp);
  if (onRoster) {
    kept.push(rec);
    processWinners++;
    if (rec.bidAmount !== null && rec.bidAmount !== undefined) {
      console.log(`[DEBUG] Waiver winner (bid $${rec.bidAmount}): Team ${teamId} gets player ${playerId}`);
    }
    continue;
  }

  // Precompute later drops/adds by this team for this player
  const dropsForPlayer = allDrops.get(playerId) || [];
  const laterDrops = dropsForPlayer.filter(d => d.teamId === teamId && d.ts > waiverTimestamp);

  const laterAdds = txPairs.filter(t =>
    t.teamId === teamId &&
    t.add === playerId &&
    t.ts > waiverTimestamp &&
    (t.method === "PROCESS" || t.method === "EXECUTE")
  ).sort((a,b) => a.ts - b.ts);

  // 2) Intervening drop validates this waiver (ends the same ownership episode)
  // If there is ANY drop after the waiver and before any later add, that's proof this waiver succeeded.
  const firstLaterAddTs = laterAdds.length ? laterAdds[0].ts : Infinity;
  const hasInterveningDrop = laterDrops.some(d => d.ts < firstLaterAddTs);

  if (hasInterveningDrop) {
    kept.push(rec);
    processWinners++;
    if (rec.bidAmount !== null && rec.bidAmount !== undefined) {
      console.log(`[DEBUG] Waiver winner (validated by later drop): Team ${teamId} gets player ${playerId}`);
    }
    continue;
  }

  // 3) No validating drop → check if there is a later valid add in the SAME ownership run
  const laterValidAdd = laterAdds.some(laterTx => {
    const laterSp = laterTx.sp || weekBucket(new Date(laterTx.ts), seasonId).week;
    return isOwnerAtSomeSP(series, playerId, teamId, laterSp);
  });

  if (laterValidAdd) {
    processLosers++;
    console.log(`[DEBUG] Failed waiver bid: Team ${teamId} bid for ${playerId} but later successfully added them (no intervening drop)`);
    continue;
  }

  // 4) No roster match, no validating drop, no later valid add → loser
  if (rec.bidAmount !== null && rec.bidAmount !== undefined) {
    processLosers++;
    console.log(`[DEBUG] Failed waiver bid: Team ${teamId} bid $${rec.bidAmount} for ${playerId} but didn't get them`);
  } else {
    processLosers++;
    console.log(`[DEBUG] No roster match for PROCESS add pid=${playerId}, team=${teamId}, sp=${waiverSp}`);
  }
  continue;
}

    
    // Keep any other transactions
    kept.push(rec);
  }
  
  console.log(`[DEBUG] Add roster-verification: ${processWinners} confirmed, ${processLosers} not-yet-real filtered out (waivers + free agents)`);
  
  // Expand back to individual transactions
  const finalTransactions = [];
  
  for (const r of kept) {
    const baseTransaction = {
      date: new Date(r.ts),
      teamIdRaw: r.teamIdRaw,
      teamId: r.teamId,
      team: r.team,
      method: r.method,
      eventId: r.txId,
      src: r.originalTransaction.src || "validated",
      playerName: null,
      bidAmount: r.bidAmount
    };
    
    if (r.add) {
      finalTransactions.push({
        ...baseTransaction,
        action: "ADD",
        playerId: r.add
      });
    }
    
    if (r.drop) {
      finalTransactions.push({
        ...baseTransaction,
        action: "DROP",
        playerId: r.drop
      });
    }
  }
  
  // Final deduplication
  const seen = new Set();
  const dedupedFinal = finalTransactions.filter(r => {
    const k = `${r.date.getTime()}|${r.teamIdRaw}|${r.playerId}|${r.action}|${r.method}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  
  console.log(`[DEBUG] Final validation results: ${dedupedFinal.length} transactions`);
  
  // Debug logging for 4th Gen And Goal
  const fourthGenTransactions = dedupedFinal.filter(t => t.team === "4th Gen And Goal");
  console.log(`[DEBUG] 4th Gen And Goal transactions: ${fourthGenTransactions.length}`);
  fourthGenTransactions.forEach(t => {
    console.log(`  - ${t.action} ${t.playerId} on ${t.date.toISOString()} via ${t.method}${t.bidAmount ? ` ($${t.bidAmount})` : ''}`);
  });
  
  return dedupedFinal;
}

// =========================
// ESPN proxy
// =========================
// =========================
// ESPN proxy
// =========================
function buildCookie(req) {
  const hdr = req.headers["x-espn-cookie"];
  if (hdr) return String(hdr);
  const swid = process.env.SWID;
  const s2   = process.env.ESPN_S2 || process.env.S2;

  console.log("Building cookie - SWID:", swid ? "present" : "missing", "S2:", s2 ? "present" : "missing");

  // Fixed 2026-08-25: this was sending the cookie as "ESPN_S2" (all caps).
  // ESPN's own servers expect the cookie literally named "espn_s2"
  // (lowercase) - cookie names are matched exactly, so "ESPN_S2" just
  // wasn't recognized as the same cookie at all. Confirmed against the
  // espn_api Python library (the one behind this project's own historical
  // data imports, which reliably works against old completed seasons) -
  // it sends {'espn_s2': ..., 'SWID': ...}, lowercase espn_s2 / uppercase
  // SWID. This is very likely why authenticated ESPN requests were quietly
  // behaving as if only SWID were present: ESPN saw an incomplete/invalid
  // credential pair and, for older seasons at least, responded with a 404
  // instead of a clearer 401.
  if (swid && s2) return `SWID=${swid}; espn_s2=${s2}`;
  if (swid) return `SWID=${swid}`;  // Use just SWID
  if (process.env.ESPN_COOKIE) return process.env.ESPN_COOKIE;
  return "";
}

const BROWSER_HEADERS = {
  "x-fantasy-source": "kona",
  "x-fantasy-platform": "kona",
  "Accept": "application/json, text/plain, */*",
  "Accept-Language": "en-US,en;q=0.9",
  "Origin": "https://fantasy.espn.com",
  "Referer": "https://fantasy.espn.com/",
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122 Safari/537.36"
};

async function tryFetchJSON(url, requireCookie, req) {
  const headers = { ...BROWSER_HEADERS };
  if (requireCookie) {
    const ck = buildCookie(req);
    if (ck) headers.Cookie = ck;
  }
  const r = await fetch(url, { headers });
  const text = await r.text();
  // Fixed 2026-08-25: this used to only check whether the body parsed as
  // JSON, not whether ESPN actually returned a success status. ESPN often
  // returns a real error (401 Not Authorized, for example when a season is
  // too old for the request to be un-authenticated) as a *valid JSON body*
  // with an error status code - that was being treated as a successful,
  // if oddly-shaped, response. Callers would then silently see "no teams"
  // or "no data" instead of a clear error. Now a non-2xx status is treated
  // as a failure like a parse error would be, so it's surfaced properly
  // (and so espnFetch below still tries the other two ESPN URL variants
  // before giving up, same as it always has for a parse failure).
  if (!r.ok) {
    return { ok:false, status: r.status, snippet: text.slice(0,200).replace(/\s+/g," "), ct: r.headers.get("content-type") || "" };
  }
  try {
    return { ok:true, json: JSON.parse(text), status: r.status };
  } catch {
    return { ok:false, status: r.status, snippet: text.slice(0,200).replace(/\s+/g," "), ct: r.headers.get("content-type") || "" };
  }
}

async function espnFetch({ leagueId, seasonId, view, scoringPeriodId, req, requireCookie = false }) {
  if (!leagueId || !seasonId || !view) throw new Error("Missing leagueId/seasonId/view");
  const sp = scoringPeriodId ? `&scoringPeriodId=${scoringPeriodId}` : "";
  const bust = `&_=${Date.now()}`;
  // "view" can be a single string (view=mTeam) or, when the caller asked for
  // more than one ESPN view in the same request (e.g. ?view=mMatchup&view=mBoxscore),
  // Express hands it to us here as an array. Fixed 2026-08-25: this used to
  // always treat it as one string, which silently mangled multi-view requests
  // into a single bad "view=mMatchup,mBoxscore" param ESPN doesn't understand -
  // now it builds one "view=" param per requested view, matching what the
  // caller actually asked for.
  const viewList = Array.isArray(view) ? view : [view];
  const viewParams = viewList.map(v => `view=${encodeURIComponent(v)}`).join("&");

  // Added 2026-08-25: seasons before 2018 live at a completely different
  // ESPN endpoint - confirmed against the espn_api Python library, which is
  // where Blitzzz's own historical data (2015-2025) originally came from.
  // 2018-onward uses the normal .../seasons/{year}/segments/0/leagues/{id}
  // path (what this function always used); anything older 404s there no
  // matter what, and needs .../leagueHistory/{id}?seasonId={year} instead.
  // That endpoint also wraps its response in an array (ESPN returns every
  // stored snapshot for that season - there's normally just one), which is
  // unwrapped below after a successful fetch.
  const year = parseInt(seasonId, 10);
  const isPre2018 = Number.isFinite(year) && year < 2018;

  const urls = isPre2018 ? [
    `https://fantasy.espn.com/apis/v3/games/ffl/leagueHistory/${leagueId}?seasonId=${seasonId}&${viewParams}${bust}`,
    `https://lm-api-reads.fantasy.espn.com/apis/v3/games/ffl/leagueHistory/${leagueId}?seasonId=${seasonId}&${viewParams}${bust}`,
    `https://site.web.api.espn.com/apis/fantasy/v3/games/ffl/leagueHistory/${leagueId}?seasonId=${seasonId}&${viewParams}${bust}`
  ] : [
    `https://fantasy.espn.com/apis/v3/games/ffl/seasons/${seasonId}/segments/0/leagues/${leagueId}?${viewParams}${sp}${bust}`,
    `https://lm-api-reads.fantasy.espn.com/apis/v3/games/ffl/seasons/${seasonId}/segments/0/leagues/${leagueId}?${viewParams}${sp}${bust}`,
    `https://site.web.api.espn.com/apis/fantasy/v3/games/ffl/seasons/${seasonId}/segments/0/leagues/${leagueId}?${viewParams}${sp}${bust}`
  ];
  let last = null;
  for (const url of urls) {
    const res = await tryFetchJSON(url, requireCookie, req);
    if (res.ok) {
      // leagueHistory responses come back as an array - unwrap to the same
      // single-object shape every other view/endpoint in this app expects.
      return (isPre2018 && Array.isArray(res.json)) ? res.json[0] : res.json;
    }
    last = res;
  }
  throw new Error(`ESPN fetch failed for ${viewList.join("+")}${scoringPeriodId?` (SP ${scoringPeriodId})`:""}; status ${last?.status}; ct ${last?.ct}; snippet: ${last?.snippet}`);
}

app.get("/api/espn", async (req, res) => {
  try {
    const { leagueId, seasonId, view, scoringPeriodId, auth } = req.query;
    console.log(`[Server ESPN] Fetching ${view} for league ${leagueId}, season ${seasonId}${scoringPeriodId ? `, SP ${scoringPeriodId}` : ''}`);
    const startTime = Date.now();

    const json = await espnFetch({ leagueId, seasonId, view, scoringPeriodId, req, requireCookie: auth === "1" });

    const elapsed = Date.now() - startTime;
    console.log(`[Server ESPN] Success ${view}: ${elapsed}ms`);
    res.json(json);
  } catch (e) {
    console.error(`[Server ESPN] Failed ${req.query.view}:`, e.message);
    res.status(502).send(String(e.message || e));
  }
});

// 2026-09-22: permanent ESPN response cache for Hall of Fame's past,
// completed seasons - see the espn_raw_cache table above. Same request
// shape as /api/espn (leagueId, seasonId, view, scoringPeriodId, auth) plus
// this always assumes the caller only sends `permanent=1` for a season
// that's genuinely over (the client only does this from the Hall of Fame
// page, whose year picker already excludes the current season - see
// HallOfFameView's defaultYear/yearOptions comment in App.jsx). If it's
// cached, we skip ESPN entirely; otherwise we fetch live exactly like
// /api/espn and then save the result before responding, so every visit
// after the first one for that season is instant.
function espnCacheKey(view, scoringPeriodId) {
  const viewList = (Array.isArray(view) ? view : [view]).slice().sort();
  return `${viewList.join("+")}${scoringPeriodId ? `:sp${scoringPeriodId}` : ""}`;
}

async function getEspnRawCache(leagueId, seasonId, cacheKey) {
  if (DATABASE_URL) {
    const client = await pool.connect();
    try {
      const result = await client.query(
        'SELECT response_data FROM espn_raw_cache WHERE league_id = $1 AND season_id = $2 AND cache_key = $3',
        [leagueId, seasonId, cacheKey]
      );
      return result.rows.length > 0 ? result.rows[0].response_data : null;
    } finally {
      client.release();
    }
  } else {
    return await readJson(`espncache_${leagueId}_${seasonId}_${cacheKey.replace(/[^a-zA-Z0-9+_-]/g, "_")}.json`, null);
  }
}

async function saveEspnRawCache(leagueId, seasonId, cacheKey, data) {
  if (DATABASE_URL) {
    const client = await pool.connect();
    try {
      await client.query(`
        INSERT INTO espn_raw_cache (league_id, season_id, cache_key, response_data)
        VALUES ($1, $2, $3, $4)
        ON CONFLICT (league_id, season_id, cache_key)
        DO UPDATE SET response_data = $4, created_at = CURRENT_TIMESTAMP
      `, [leagueId, seasonId, cacheKey, JSON.stringify(data)]);
    } finally {
      client.release();
    }
  } else {
    await writeJson(`espncache_${leagueId}_${seasonId}_${cacheKey.replace(/[^a-zA-Z0-9+_-]/g, "_")}.json`, data);
  }
}

app.get("/api/espn-cached", async (req, res) => {
  const { leagueId, seasonId, view, scoringPeriodId, auth, permanent } = req.query;
  try {
    if (permanent !== "1") {
      // Safety net: without permanent=1 this route behaves exactly like
      // /api/espn (no caching) rather than silently caching something it
      // shouldn't.
      const json = await espnFetch({ leagueId, seasonId, view, scoringPeriodId, req, requireCookie: auth === "1" });
      return res.json(json);
    }

    const cacheKey = espnCacheKey(view, scoringPeriodId);
    const cached = await getEspnRawCache(leagueId, seasonId, cacheKey);
    if (cached) {
      console.log(`[ESPN Cache] Hit for league ${leagueId}, season ${seasonId}, ${cacheKey}`);
      return res.json(cached);
    }

    console.log(`[ESPN Cache] Miss for league ${leagueId}, season ${seasonId}, ${cacheKey} - fetching from ESPN`);
    const json = await espnFetch({ leagueId, seasonId, view, scoringPeriodId, req, requireCookie: auth === "1" });
    await saveEspnRawCache(leagueId, seasonId, cacheKey, json);
    res.json(json);
  } catch (e) {
    console.error(`[ESPN Cache] Failed ${req.query.view}:`, e.message);
    res.status(502).send(String(e.message || e));
  }
});

// =========================
// Transactions and Reports
// =========================
const REPORT_FILE = "report.json";
const teamName = (t) => (t.location && t.nickname) ? `${t.location} ${t.nickname}` : (t.name || `Team ${t.id}`);

function posIdToName(id) {
  const map = { 
    0: "QB", 1: "TQB", 2: "RB", 3: "WR", 4: "WR",
    5: "WR/TE", 6: "TE", 16: "DEF", 17: "K"
  };
  return map?.[id] || "—";
}

function slotIdToName(lineupSlotCounts) {
  const map = {
    0: "QB", 2: "RB", 3: "RB/WR", 4: "WR",
    6: "TE", 16: "D/ST", 17: "K", 20: "Bench",
    21: "IR", 23: "FLEX"
  };
  return new Proxy(map, {
    get: (target, prop) => target[prop] || "—"
  });
}

function inferMethod(typeStr, typeNum, t, it){
  const s = String(typeStr ?? "").toUpperCase();
  const ts = normalizeEpoch(t?.processDate ?? t?.proposedDate ?? t?.executionDate ?? t?.date ?? Date.now());
  if (/WAIVER|CLAIM/.test(s)) return "WAIVER";
  if ([5,7].includes(typeNum)) return "WAIVER";
  if (t?.waiverProcessDate || it?.waiverProcessDate) return "WAIVER";
  if (t?.bidAmount != null || t?.winningBid != null) return "WAIVER";
  if (isWithinWaiverWindow(ts)) return "WAIVER";
  return "FA";
}

const pickPlayerId = (it) => it?.playerId ?? it?.playerPoolEntry?.player?.id ?? it?.entityId ?? null;
const pickPlayerName = (it,t) => it?.playerPoolEntry?.player?.fullName || it?.player?.fullName || t?.playerPoolEntry?.player?.fullName || t?.player?.fullName || null;


//  STEP 2 - EXTRACT MOVES
//  Converts ESPN format to internal format

function extractMoves(json, src="tx"){
  console.log(`[DEBUG] extractMoves called with src="${src}", data keys:`, Object.keys(json || {}));
  console.log(`[DEBUG] Transaction count:`, json?.transactions?.length || 0);
  
// COMPREHENSIVE DEBUG - CHECK ALL UNDERACHIEVERS TRANSACTIONS
  if (json?.transactions) {
    const underachieverTransactions = json.transactions.filter(t => {
      // Check if any team ID matches The Underachievers (look for team 19 based on your data)
      return t.teamId === 19 || t.toTeamId === 19 || t.fromTeamId === 19 ||
             (t.items && t.items.some(item => item.toTeamId === 19 || item.fromTeamId === 19));
    });
    
    if (underachieverTransactions.length > 0) {
      console.log(`[DEBUG] Found ${underachieverTransactions.length} Underachievers transactions in ${src}:`);
      underachieverTransactions.forEach((t, i) => {
        const date = new Date((t.processDate || t.proposedDate || t.executionDate || t.date) * 1000);
        console.log(`[DEBUG] Underachievers Transaction ${i}:`);
        console.log(`  Date: ${date.toISOString()}`);
        console.log(`  Type: ${t.type}, ExecutionType: ${t.executionType}`);
        console.log(`  TeamId: ${t.teamId}, ToTeam: ${t.toTeamId}, FromTeam: ${t.fromTeamId}`);
        console.log(`  Items: ${t.items?.length || 0}`);
        
        if (t.items) {
          t.items.forEach((item, idx) => {
            console.log(`    Item ${idx}: playerId=${item.playerId}, type=${item.type}, toTeam=${item.toTeamId}, fromTeam=${item.fromTeamId}`);
          });
        }
      });
    }
    
    // Also check for Tyler Allgeier specifically (playerId 4373626)
    const allgeierTransactions = json.transactions.filter(t => {
      return t.playerId === 4373626 || 
             (t.items && t.items.some(item => item.playerId === 4373626));
    });
    
    if (allgeierTransactions.length > 0) {
      console.log(`[DEBUG] Found Tyler Allgeier transactions in ${src}:`);
      allgeierTransactions.forEach(t => {
        const date = new Date((t.processDate || t.proposedDate || t.executionDate || t.date) * 1000);
        console.log(`  Date: ${date.toISOString()}, Team: ${t.teamId}, Type: ${t.type}`);
      });
    }
  }
  // END NEW DEBUG

  if (json?.transactions?.length > 0) {
    console.log(`[DEBUG] Sample transaction:`, JSON.stringify(json.transactions[0], null, 2));
  }
  
  const rows =
    (Array.isArray(json?.transactions) && json.transactions) ||
    (Array.isArray(json?.events) && json.events) ||
    (Array.isArray(json?.messages) && json.messages) ||
    (Array.isArray(json) && json) ||
    (json?.transactions && typeof json.transactions === "object" ? Object.values(json.transactions) : null) ||
    (json?.events && typeof json.events === "object" ? Object.values(json.events) : null) ||
    (json && typeof json === "object" && !Array.isArray(json) ? Object.values(json) : null) ||
    [];

  // ADD DEBUG LOGGING FOR SEP 24 TRANSACTIONS - MOVED TO CORRECT LOCATION
  if (src === "tx") {
    for (const t of rows) {
      const processDate = t.processDate || t.proposedDate || t.executionDate || t.date || t.timestamp;
      if (processDate) {
        const when = new Date(normalizeEpoch(processDate));
        const dateStr = when.toISOString();
        
        if (dateStr.includes('2025-09-24') && (dateStr.includes('01:03') || dateStr.includes('05:03'))) {
          console.log('=== ESPN Sep 24 Transaction Debug ===');
          console.log('Transaction date string:', dateStr);
          console.log('Full transaction:', JSON.stringify(t, null, 2));
          console.log('=== End Debug ===');
        }
      }
    }
  }

  const out = [];
  for (const t of rows){
    const when = new Date(normalizeEpoch(t.processDate ?? t.proposedDate ?? t.executionDate ?? t.date ?? t.timestamp ?? Date.now()));

// ADD THIS DEBUG
if (src === "tx") {
  const rawDate = t.processDate ?? t.proposedDate ?? t.executionDate ?? t.date ?? t.timestamp;
  console.log(`[DEBUG] Raw timestamp: ${rawDate}, Normalized: ${normalizeEpoch(rawDate)}, Final date: ${when.toISOString()}`);
}
    const eventId = t.id ?? t.transactionId ?? t.proposedTransactionId ?? t.proposalId ?? null;
    // 2026-09-22: ESPN keeps a PENDING record for every waiver claim the
    // moment it's submitted, then adds a SEPARATE EXECUTED record once it
    // actually clears (plus FAILED_PLAYERALREADYDROPPED / FAILED_INVALID-
    // PLAYERSOURCE for claims that never went through). None of those are
    // real transactions - only EXECUTED is. Skip anything else so the same
    // claim doesn't show up twice with two different timestamps.
    const statusStr = t.status ?? t.statusType ?? null;
    if (statusStr && statusStr !== "EXECUTED") continue;
    const items = Array.isArray(t.items) ? t.items
               : Array.isArray(t.messages) ? t.messages
               : Array.isArray(t.changes) ? t.changes
               : (t.item ? [t.item] : []);
    const typeStr = t.type ?? t.moveType ?? t.status;
    const typeNum = Number.isFinite(t.type) ? t.type : null;
    
    if (!items.length) {
      const action = /DROP/i.test(typeStr) ? "DROP" : "ADD";
      const method = enhancedInferMethod(typeStr, typeNum, t, null);
      const teamId = t.toTeamId ?? t.teamId ?? t.forTeamId ?? t.targetTeamId ?? t.fromTeamId ?? null;
      if (teamId != null) {
        out.push({
          teamId, date:when, action, method, src, eventId,
          playerId: t.playerId ?? null, 
playerName: t.playerPoolEntry?.player?.fullName || t.player?.fullName || t.playerName || null
        });
      }
      continue;
    }
    
    for (const it of items){
      const iTypeStr = it.type ?? it.moveType ?? it.action;
      const iTypeNum = Number.isFinite(it.type) ? it.type : null;
      const method = enhancedInferMethod(iTypeStr ?? typeStr, iTypeNum ?? typeNum, t, it);
      
      if (/ADD|WAIVER|CLAIM/i.test(String(iTypeStr)) || [1,5,7].includes(iTypeNum)) {
        const toTeamId = it.toTeamId ?? it.teamId ?? it.forTeamId ?? t.toTeamId ?? t.teamId ?? null;
        if (toTeamId != null) {
          out.push({
            teamId: toTeamId, date:when, action:"ADD", method, src, 
            eventId: it.id ?? eventId ?? null,
            playerId: it?.playerId ?? it?.player?.id ?? it?.entityId ?? null,
playerName: it?.playerPoolEntry?.player?.fullName || 
           it?.player?.fullName || 
           t?.playerPoolEntry?.player?.fullName || 
           t?.player?.fullName || null,
executionType: t?.executionType,
bidAmount: t?.bidAmount,
waiverProcessDate: t?.waiverProcessDate || it?.waiverProcessDate,
statusType: t?.statusType || it?.statusType,
status: t?.status || it?.status
          });
        }
      }
      
      if (/DROP/i.test(String(iTypeStr)) || [2].includes(iTypeNum)) {
  const fromTeamId = it.fromTeamId ?? t.fromTeamId ?? it.teamId ?? null;
  if (fromTeamId != null) {
    out.push({
      teamId: fromTeamId, date:when, action:"DROP", method, src, 
      eventId: it.id ?? eventId ?? null,
      playerId: pickPlayerId(it), playerName: pickPlayerName(it,t)
    });
  }
}

// Handle DRAFT picks separately (for Recent Activity, but they won't count toward dues)
if (/DRAFT/i.test(String(iTypeStr)) || String(iTypeStr) === "DRAFT") {
  const toTeamId = it.toTeamId ?? t.teamId ?? null;
  if (toTeamId != null) {
    out.push({
      teamId: toTeamId, date:when, action:"ADD", method:"DRAFT", src, 
      eventId: it.id ?? eventId ?? null,
      playerId: pickPlayerId(it), playerName: pickPlayerName(it,t)
    });
  }
}
    }
  }
// Add this right after you build the `out` array, before the return statement:
if (src === "tx") {
  const sep24Transactions = out.filter(move => {
    const dateStr = move.date.toISOString();
    return dateStr.includes('2025-09-24') && dateStr.includes('08:03');
  });
  
  if (sep24Transactions.length > 0) {
    console.log(`[DEBUG] Sep 24 08:03 extracted moves (${sep24Transactions.length}):`, 
      sep24Transactions.map(m => `${m.action} ${m.playerId} by team ${m.teamId}`));
  }
}

// Add this at the end of extractMoves function, before return
console.log(`[DEBUG] extractMoves from ${src}: ${out.filter(o => o.action === "ADD").length} adds, ${out.filter(o => o.action === "DROP").length} drops`);
return out;
}

function extractMovesFromComm(json){
  const topics =
    (Array.isArray(json?.topics) && json.topics) ||
    (json?.topics && typeof json.topics === "object" ? Object.values(json.topics) : []) ||
    (Array.isArray(json) ? json : []);
  const out = [];
  for (const t of topics) {
    const msgs = (Array.isArray(t?.messages)) ? t.messages : (Array.isArray(t?.posts)) ? t.posts : [];
    for (const m of msgs) {
      const when = new Date(normalizeEpoch(m.date ?? m.timestamp ?? t.date ?? Date.now()));
      const acts = (Array.isArray(m.actions) && m.actions) || [];
      for (const a of acts) {
        const s = String(a.type ?? a.action ?? "").toUpperCase();
        const teamId = a.toTeamId ?? a.teamId ?? m.toTeamId ?? m.teamId ?? null;
        if (/ADD|WAIVER|CLAIM/.test(s) && teamId != null) {
          out.push({ teamId, date:when, action:"ADD", method:/WAIVER|CLAIM/.test(s) ? "WAIVER":"FA", src:"comm", playerId:a.playerId||null });
        }
        if (/DROP/.test(s) && teamId != null) {
          out.push({ teamId, date:when, action:"DROP", method:"FA", src:"comm", playerId:a.playerId||null });
        }
      }
    }
  }
  return out;
}

function dedupeMoves(events){
  const seen = new Set();
  const out = [];
  for (const e of events){
    const tMin = Math.floor(new Date(e.date).getTime() / 60000);
    const key = e.eventId
  ? `id:${e.eventId}|tm:${e.teamId}|p:${e.playerId||""}|a:${e.action}`
  : `tm:${e.teamId}|p:${e.playerId||""}|a:${e.action}|m:${tMin}`;
    if (seen.has(key)) continue;
    seen.add(key); 
    out.push(e);
  }
  return out;
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

//  STEP 1.
//  ESPN Fetch - Gets ALL transactions from ESPN

async function fetchSeasonMovesAllSources({ leagueId, seasonId, req, maxSp=25, onProgress }){
  const all = [];
  for (let sp=1; sp<=maxSp; sp++){
    // ADD DEBUG CODE HERE
    if (sp === 3 || sp === 4) {
      console.log(`[DEBUG] ===== CHECKING SCORING PERIOD ${sp} =====`);
    }
    
    onProgress?.(sp, maxSp, "Reading ESPN activity…");
    try { 
      const j = await espnFetch({ leagueId, seasonId, view:"mTransactions2", scoringPeriodId: sp, req, requireCookie:true }); 
      all.push(...extractMoves(j,"tx").map(e => ({ ...e, sp }))); 
    } catch {}
    try { 
      const j = await espnFetch({ leagueId, seasonId, view:"recentActivity", scoringPeriodId: sp, req, requireCookie:true }); 
      all.push(...extractMoves(j,"recent").map(e => ({ ...e, sp }))); 
    } catch {}
    try { 
      const j = await espnFetch({ leagueId, seasonId, view:"kona_league_communication", scoringPeriodId: sp, req, requireCookie:true }); 
      all.push(...extractMovesFromComm(j).map(e => ({ ...e, sp }))); 
    } catch {}
    await sleep(120 + Math.floor(Math.random() * 120));
  }
  return all.map(e => ({ ...e, date: e.date instanceof Date ? e.date : new Date(e.date) }))
            .sort((a,b)=> a.date - b.date);
}

async function fetchRosterSeries({ leagueId, seasonId, req, maxSp=25, onProgress }){
  const series = [];
  let lastGood = {};
  
  for (let sp=1; sp<=maxSp; sp++){
    onProgress?.(sp, maxSp, "Building roster timeline…");
    let byTeam = {};
    
    try {
      const r = await espnFetch({ leagueId, seasonId, view:"mRoster", scoringPeriodId: sp, req, requireCookie:true });
      for (const t of (r?.teams || [])) {
        const set = new Set();
        for (const e of (t.roster?.entries || [])) {
          const pid = e.playerPoolEntry?.player?.id;
          if (pid) set.add(pid);
        }
        byTeam[t.id] = set;
      }
      
      // If we got data, update lastGood
      if (Object.keys(byTeam).length > 0) {
        lastGood = { ...byTeam };
      }
    } catch (error) {
      console.log(`[DEBUG] Failed to fetch roster for SP ${sp}:`, error.message);
    }
    
    // Use current data if available, otherwise use lastGood
    series[sp] = Object.keys(byTeam).length > 0 ? byTeam : { ...lastGood };
  }
  
  console.log(`[DEBUG] Roster series built for ${maxSp} weeks`);
console.log(`[DEBUG] Series structure:`, { 
  length: series.length, 
  hasData: Object.keys(series).length > 0,
  sample: series[1] ? Object.keys(series[1]) : 'no data' 
});
return { roster: series }; // <- ADD THIS WRAPPER
}

const isOnRoster = (series, sp, teamId, playerId) => !!(playerId && series?.[sp]?.[teamId]?.has(playerId));
const spFromDate = (dateLike, seasonYear) => Math.max(1, Math.min(25, (leagueWeekOf(new Date(dateLike), seasonYear).week || 1)));

function isGenuineAddBySeries(row, series, seasonYear){
  if (!row.playerId) return true; // Can't verify without player ID
  
  const sp = spFromDate(row.date, seasonYear);
  const teamId = row.teamIdRaw;
  const playerId = row.playerId;
  
  // Check 2-3 weeks before the transaction
  const beforeChecks = [Math.max(1, sp - 2), Math.max(1, sp - 1)];
  const wasBefore = beforeChecks.some(weekSp => 
    isOnRoster(series, weekSp, teamId, playerId)
  );
  
  // Check 2-3 weeks after the transaction
  const afterChecks = [sp, sp + 1, sp + 2].filter(n => n < series.length);
  const appearsAfter = afterChecks.some(weekSp => 
    isOnRoster(series, weekSp, teamId, playerId)
  );
  
  console.log(`[DEBUG] Genuine add check - Player ${playerId}, Team ${teamId}, Week ${sp}: wasBefore=${wasBefore}, appearsAfter=${appearsAfter}`);
  
  return !wasBefore && appearsAfter;
}

function isExecutedDropBySeries(row, series, seasonYear){
  if (!row.playerId) return true; // Can't verify without player ID, assume valid
  
  const sp = spFromDate(row.date, seasonYear);
  const teamId = row.teamIdRaw;
  const playerId = row.playerId;
  
  // Just check if the player was on the roster at some point before the drop
  // Don't be too strict about exact timing
  const beforeChecks = [Math.max(1, sp - 2), Math.max(1, sp - 1), sp];
  const wasOnRoster = beforeChecks.some(weekSp => 
    isOnRoster(series, weekSp, teamId, playerId)
  );
  
  // If we can't verify from roster data, assume the drop is valid
  // (ESPN wouldn't report a drop if the player wasn't on the team)
  if (!wasOnRoster && sp > 1) {
    console.log(`[DEBUG] Could not verify roster ownership for drop - Player ${playerId}, Team ${teamId}, Week ${sp} - allowing drop`);
    return true;
  }
  
  console.log(`[DEBUG] Drop verification - Player ${playerId}, Team ${teamId}, Week ${sp}: wasOnRoster=${wasOnRoster}`);
  return true; // Be more permissive with drops
}

async function buildPlayerMap({ leagueId, seasonId, req, ids, maxSp=25, onProgress }){
  const need = new Set((ids||[]).filter(Boolean));
  const map = {}; 
  if (need.size===0) return map;
  
  console.log(`[DEBUG] Resolving ${need.size} player names via ESPN API`);
  
  // Get NFL teams for proper D/ST names
  let nflTeamById = {};
  try {
    const teamsResponse = await fetch("https://site.api.espn.com/apis/site/v2/sports/football/nfl/teams");
    if (teamsResponse.ok) {
      const teamsData = await teamsResponse.json();
      for (const e of (teamsData.sports?.[0]?.leagues?.[0]?.teams || [])) {
        const t = e.team;
        nflTeamById[t.id] = t.displayName || t.name || t.abbreviation;
      }
    }
  } catch (error) {
    console.log('[DEBUG] Failed to fetch NFL teams, using fallback names');
  }

  const dstName = (negId) => {
    const teamId = Math.abs(negId) - 16000; // ESPN D/ST ids are -16000 - proTeamId
    const team = nflTeamById[teamId] || `Team ${teamId}`;
    return `${team} D/ST`;
  };
  
  // Separate positive IDs (real players) from negative IDs (D/ST)
  const posIds = [...need].filter(id => id > 0);
  const negIds = [...need].filter(id => id < 0);
  
  // Resolve D/ST names using real NFL team names
  negIds.forEach(id => { map[id] = dstName(id); });
  
  // Enhanced positive ID resolution (keep existing logic)
  const BATCH_SIZE = 40;
  for (let i = 0; i < posIds.length; i += BATCH_SIZE) {
    const batch = posIds.slice(i, i + BATCH_SIZE);
    onProgress?.(i, posIds.length, `Resolving player names (${i + 1}-${Math.min(i + BATCH_SIZE, posIds.length)} of ${posIds.length})...`);
    
    await Promise.all(batch.map(async id => {
      try {
        const url = `https://sports.core.api.espn.com/v2/sports/football/leagues/nfl/athletes/${id}`;
        const response = await fetch(url);
        if (response.ok) {
  const athlete = await response.json();
  const name = athlete.fullName || athlete.displayName || athlete.name || `Player ${id}`;
  const position = athlete.position?.abbreviation || "";
  map[id] = position ? `${name} (${position})` : name;
} else {
          map[id] = `Player ${id}`;
        }
      } catch (error) {
        console.log(`[DEBUG] Failed to resolve player ${id}:`, error.message);
        map[id] = `Player ${id}`;
      }
    }));
    
    await sleep(120);
  }
  
  console.log(`[DEBUG] Resolved ${Object.keys(map).length} player names`);
  return map;
}

//  STEP 5 - BUILD OFFICIAL REPORT
//  Uses validated transactions for dues

async function buildOfficialReport({ leagueId, seasonId, req }){
  // Fixed 2026-09-08: this was requireCookie:false. ESPN was lenient about
  // auth for the current season while it only had placeholder/pre-draft
  // teams, but the moment the 2026 draft actually completed and real
  // rosters existed, ESPN started 404-ing this same unauthenticated mTeam
  // request for the live league too - not just old completed seasons like
  // the "old seasons were silently unauthenticated" bug found on 2026-08-25.
  // Same fix: always send ESPN's cookies for real league data.
  const mTeam = await espnFetch({ leagueId, seasonId, view:"mTeam", req, requireCookie:true });
  const idToName = Object.fromEntries((mTeam?.teams || []).map(t => [t.id, teamName(t)]));

  // 2026-08-25: fetch ESPN's own "what week is it" answer up front, before
  // any transaction gets bucketed into a week further down (weekBucket()
  // calls inside validateTransactions and below) - this is what decides
  // which week's 2-free-adds-then-$5-each count a given waiver/free-agent
  // pickup lands in, so it has to be set BEFORE that bucketing happens,
  // not after. Reused again below for the playoff-weeks calculation, so
  // this doesn't cost an extra ESPN request.
  let settingsData = null;
  // 2026-09-07: fetchSeasonMovesAllSources/fetchRosterSeries below used to
  // always run with maxSp:25 (every one of a full 25-week season), no matter
  // how far the season has actually progressed - meaning every refresh (this
  // runs both from the automatic background job every 3-12 hours AND every
  // manual "Update Official Snapshot" click) re-pulled ESPN transaction and
  // roster data for weeks that haven't happened yet, every single time.
  // Render bills for outbound calls this server makes to third-party APIs
  // like ESPN's (confirmed via Render's own Aug 2025 bandwidth-pricing
  // change), so this was real, needless, recurring traffic - most
  // dramatically right now in preseason/Week 1, where at most 1-2 scoring
  // periods have any real data to return, not 25. effectiveMaxSp below caps
  // the loop to ESPN's own reported current week (+1 week of buffer) instead,
  // and falls back to the old always-safe 25 if that signal isn't available
  // for any reason. Deliberately independent of the scoringPeriodId-gated
  // anchor logic just below (that gate is only about when to trust "current
  // week" for real-money fee bucketing) - a future scoring period can't have
  // any transactions yet regardless of whether the season has "really"
  // started, so it's always safe to skip fetching it.
  let effectiveMaxSp = 25;
  try {
    settingsData = await espnFetch({ leagueId, seasonId, view: "mSettings", req, requireCookie: true });
    const currentMatchupPeriod = settingsData?.status?.currentMatchupPeriod;
    const scoringPeriodId = settingsData?.scoringPeriodId;
    if (typeof currentMatchupPeriod === "number" && currentMatchupPeriod > 0) {
      effectiveMaxSp = Math.min(25, currentMatchupPeriod + 1);
    }
    // 2026-08-26: only trust this as a real anchor once the season has
    // actually started - ESPN reports currentMatchupPeriod=1 for the WHOLE
    // pre-season gap (confirmed against the still-not-started 2026 season),
    // so anchoring during that gap would tie "week 1" to whatever week we
    // happened to check, drifting forward every time this refreshes rather
    // than a stable real date. scoringPeriodId stays 0 for the entire
    // pre-season gap and only goes positive once games are actually being
    // played - that's the signal currentMatchupPeriod has become meaningful.
    // Until then this deliberately leaves the old date-estimate fallback in
    // place (see effectiveWeek1Start above).
    if (typeof currentMatchupPeriod === "number" && currentMatchupPeriod > 0 && scoringPeriodId > 0) {
      const isTuesdayPT = toPT(new Date()).getDay() === 2;
      __serverWeekAnchor[seasonId] = {
        week: isTuesdayPT ? currentMatchupPeriod - 1 : currentMatchupPeriod,
        start: startOfLeagueWeek(new Date()),
      };
    }
  } catch (anchorErr) {
    console.error('[WEEK ANCHOR] Failed to fetch ESPN current week - falling back to date estimate:', anchorErr.message);
  }

// Add this right after the line: const idToName = Object.fromEntries((mTeam?.teams || []).map(t => [t.id, teamName(t)]));

console.log('[DEBUG] Team ID to Name mapping:', idToName);

// Get draft data for baseline
const draftPicks = await fetchDraftData({ leagueId, seasonId, req });
  const all = await fetchSeasonMovesAllSources({ leagueId, seasonId, req, maxSp: effectiveMaxSp });
  console.log(`[DEBUG] Total moves extracted from all sources: ${all.length}`);
  console.log(`[DEBUG] Sample moves:`, all.slice(0, 3));
  

console.log('[DEBUG] About to build roster series');
  const series = await fetchRosterSeries({ leagueId, seasonId, req, maxSp: effectiveMaxSp });
console.log('[DEBUG] Roster building completed:', {
  rosterExists: !!series.roster,
  rosterLength: series.roster?.length || 0,
  firstFewEntries: series.roster?.slice(0, 3)
});

  const deduped = dedupeMoves(all).map(e => ({ 
    ...e, 
    teamIdRaw: e.teamId, 
    team: idToName[e.teamId] || `Team ${e.teamId}`, 
    player: e.playerName || null 
  }));
  
  // Debug logging for raw transaction breakdown
  console.log(`[DEBUG] Raw transaction breakdown:`);
  console.log(`- Total deduped transactions: ${deduped.length}`);
  console.log(`- ADD transactions: ${deduped.filter(r => r.action === "ADD").length}`);
  console.log(`- DROP transactions: ${deduped.filter(r => r.action === "DROP").length}`);

  // Log some sample drops to see what we're working with
  const sampleDrops = deduped.filter(r => r.action === "DROP").slice(0, 5);
  console.log(`[DEBUG] Sample DROP transactions:`, sampleDrops);
  
// Simplified filtering - just exclude CANCEL transactions
const validatedTransactions = await validateTransactions(deduped, series, draftPicks, seasonId, { 
  leagueId, 
  seasonId, 
  req 
});


const billableAdds = validatedTransactions.filter(r => 
  r.action === "ADD" && r.method !== "DRAFT" && r.week > 0  
);
const allAdds = validatedTransactions.filter(r => 
  r.action === "ADD" && r.method !== "DRAFT"  // No week filter - includes Week 0
);
const drops = validatedTransactions.filter(r => r.action === "DROP");

console.log(`[DEBUG] After simple filtering: ${billableAdds.length} billable adds, ${drops.length} drops`);
console.log(`[DEBUG] Excluded CANCEL transactions, kept PROCESS and EXECUTE`);

// Enhanced filtering to surface players â€œaddedâ€ by multiple teams (likely failed bids)
const playerAddCounts = billableAdds.reduce((acc, r) => {
  const key = r.playerId ?? r.player; // prefer id
  if (!key) return acc;
  acc[key] = (acc[key] || 0) + 1;
  return acc;
}, {});

Object.entries(playerAddCounts).forEach(([playerId, count]) => {
  if (count > 1) {
    console.log(`[DEBUG] Player ${playerId} was "added" by ${count} teams`);
  }
});

// Resolve missing player names
const needIds = [...new Set(
  [...allAdds, ...drops]  // â† Use allAdds instead of billableAdds
    .map(r => (r.player ? null : r.playerId))
    .filter(Boolean)
)];

const pmap = await buildPlayerMap({ leagueId, seasonId, req, ids: needIds, maxSp: 25 });

for (const r of [...allAdds, ...drops]) {  // â† Use allAdds instead of billableAdds
  if (!r.player && r.playerId) r.player = pmap[r.playerId] || `#${r.playerId}`;
} 

// Detect if this is a FAAB league by checking if any waiver has a bid amount > 0
const isFAABLeague = [...allAdds, ...drops].some(r => 
  r.method === "PROCESS" && r.bidAmount != null && r.bidAmount > 0
);
console.log(`[DEBUG] FAAB League detected: ${isFAABLeague}`);

// First, identify paired transactions
const pairedTransactions = new Set();
[...allAdds, ...drops].forEach((transaction, index, allTransactions) => {
  if (transaction.method === "EXECUTE") {
    // Check if there's a matching transaction (opposite action, same team, same time)
    const hasMatch = allTransactions.some(other => 
      other.team === transaction.team &&
      other.action !== transaction.action &&
      Math.abs(new Date(other.date).getTime() - new Date(transaction.date).getTime()) < 1000 && // Within 1 second
      other.method === "EXECUTE"
    );
    if (hasMatch) {
      const key = `${transaction.team}-${new Date(transaction.date).getTime()}`;
      pairedTransactions.add(key);
    }
  }
});

let rawMoves = [...allAdds, ...drops].map(r => {
    const wb = weekBucket(r.date, seasonId);
    const transactionKey = `${r.team}-${new Date(r.date).getTime()}`;
    const isPaired = pairedTransactions.has(transactionKey) && r.method === "EXECUTE";
    
    // Format method with bid amount for waivers
let displayMethod = r.method === "PROCESS" ? "Waivers" : r.method === "EXECUTE" ? "Free Agent" : r.method;
let bidAmount = null;

// Only include bid amounts if this is a FAAB league
if (displayMethod === "Waivers" && isFAABLeague) {
  bidAmount = r.bidAmount != null ? r.bidAmount : 0;
} else if (displayMethod === "Waivers" && !isFAABLeague) {
  bidAmount = undefined; // Use undefined instead of null
}    
    return {
      date: fmtPT(r.date),
      ts: new Date(r.date).getTime(),
      week: wb.week,
      range: weekRangeLabelDisplay(wb.start),
      team: r.team,
      player: r.player || (r.playerId ? `#${r.playerId}` : "—"),
      action: r.action,
      method: displayMethod,
      isPaired: isPaired,
      source: r.src,
      playerId: r.playerId || null,
      bidAmount: r.bidAmount // Keep raw amount too if needed
    };
  }).sort((a,b)=> (a.week - b.week) || (new Date(a.date) - new Date(b.date)));  
  const DEDUPE_WINDOW_MS = 5 * 60 * 1000; // Increased to 5 minutes
  const dedupedMoves = [];
  const lastByKey = new Map();
  
  for (const m of rawMoves) {
    const key = `${m.team}|${m.playerId || m.player}|${m.action}`;
    
    if (m.action === "DROP") {
      const prev = lastByKey.get(key);
      if (prev && prev.action === "DROP" && Math.abs(m.ts - prev.ts) <= DEDUPE_WINDOW_MS) {
        console.log(`[DEBUG] Skipping duplicate DROP: ${m.team} dropping ${m.player}`);
        continue;
      }
      lastByKey.set(key, { action: "DROP", ts: m.ts });
    } else if (m.action === "ADD") {
      const prev = lastByKey.get(key);
      if (prev && prev.action === "ADD" && Math.abs(m.ts - prev.ts) <= DEDUPE_WINDOW_MS) {
        console.log(`[DEBUG] Skipping duplicate ADD: ${m.team} adding ${m.player}`);
        continue;
      }
      lastByKey.set(key, { action: "ADD", ts: m.ts });
    }
    dedupedMoves.push(m);
  }
  
  rawMoves = dedupedMoves.map(({ ts, ...rest }) => rest);
  
  console.log(`[DEBUG] Final transaction counts after all processing: ${rawMoves.filter(r => r.action === "ADD").length} adds, ${rawMoves.filter(r => r.action === "DROP").length} drops`);
  
// Playoff weeks are free (no waiver fee charged). The regular-season length is pulled from
// ESPN's league settings instead of being hardcoded to a 14-week season, so this correctly
// shifts if the season length ever changes. This still assumes the standard 3-week playoff
// bracket (matches ESPN's default, and matches the old hardcoded [15,16,17]) - if the playoff
// format itself ever moves to 2 or 4 weeks, this needs another look.
// (settingsData was already fetched near the top of this function, for
// the week-anchor fix above - no need to fetch it again here.)
let playoffWeeks = [15, 16, 17];
const regSeasonWeeks = settingsData?.settings?.scheduleSettings?.matchupPeriodCount;
if (regSeasonWeeks) {
  playoffWeeks = [regSeasonWeeks + 1, regSeasonWeeks + 2, regSeasonWeeks + 3];
}

// 2026-08-26: week 0 is the "preseason" bucket - every ADD that happened
// after the draft but before ESPN's real Week 1 kickoff (weekBucket()
// clamps any date before the anchor to week 0). This USED to be skipped
// entirely here ("week <= 0 -> continue"), which silently treated all
// preseason adds as free/uncounted. Per league rule, preseason adds are
// NOT free - they get the same "2 free, then $5 each" treatment as any
// other week, just tallied in their own bucket instead of being merged
// into Week 1. So week 0 now flows through this same counting loop like
// any other week.
const perWeek = new Map();
for (const r of rawMoves) {
  if (r.action !== "ADD") continue;
  if (!perWeek.has(r.week)) perWeek.set(r.week, new Map());
  const m = perWeek.get(r.week);
  m.set(r.team, (m.get(r.team) || 0) + 1);
}

const weekRows = [];
const totals = new Map();
const rangeByWeek = {};
for (const r of rawMoves) {
  // Week 0 doesn't have a real Wed-Tue calendar range (it's "everything
  // before kickoff"), so it gets a plain label instead of the computed
  // date range, which would otherwise show a misleading single week.
  if (!rangeByWeek[r.week]) rangeByWeek[r.week] = r.week === 0 ? "Preseason (before Week 1 kickoff)" : r.range;
}

for (const w of [...perWeek.keys()].sort((a,b)=>a-b)) {
  const entries = [];
  const m = perWeek.get(w);
  for (const [team, count] of m.entries()) {
    // If it's a playoff week, no charges apply
    const owes = playoffWeeks.includes(w) ? 0 : Math.max(0, count - 2) * 5;
    // 2026-09-24: "billable" adds are just owes/5 - the actual adds that
    // cost the team $5 each, per the "first two free per week, then $5
    // each" rule. This is separate from the plain add COUNT (which
    // includes the free ones too, and previously was what got mislabeled
    // "billable adds" on the Dues page - see App.jsx's Billable Adds
    // column/mobile card for where this is displayed).
    const billable = owes / 5;
    entries.push({ name: team, count, owes, billable });      const t = totals.get(team) || { adds:0, owes:0, billable:0 };
      t.adds += count;
      t.owes += owes;
      t.billable += billable;
      totals.set(team, t);
    }
    entries.sort((a,b)=> a.name.localeCompare(b.name));
    weekRows.push({ week:w, range: rangeByWeek[w] || "", entries });
  }
  
  // Ensure all teams appear in totals, even with 0 adds/owes
  const allTeamNames = Object.values(idToName);
  const totalsRows = allTeamNames.map(teamName => {
    const existing = totals.get(teamName);
    return {
      name: teamName,
      adds: existing ? existing.adds : 0,
      owes: existing ? existing.owes : 0,
      billable: existing ? existing.billable : 0
    };
  }).sort((a,b)=> b.owes - a.owes || a.name.localeCompare(b.name));
      
return { 
  lastSynced: fmtPT(new Date()), 
  totalsRows, 
  weekRows, 
  rawMoves,
  draftSummary: {
    totalPicks: draftPicks.length,
    teamCounts: draftPicks.reduce((acc, pick) => {
      const teamName = idToName[pick.teamId] || `Team ${pick.teamId}`;
      acc[teamName] = (acc[teamName] || 0) + 1;
      return acc;
    }, {})
  }
};

}

// Report routes
app.get("/api/report", async (req, res) => {
  try {
    let seasonId = req.query?.seasonId;
    const leagueId = req.query?.leagueId; // Add league ID parameter
    
    // If no specific season requested, use the server's current display season
    if (!seasonId) {
      const displaySetting = await readJson("current_display_season.json", { season: "2025" });
      seasonId = displaySetting.season;
    }
    
    const leagueKey = leagueId || 'default';
    
    if (DATABASE_URL) {
      const client = await pool.connect();
      const result = await client.query('SELECT report_data FROM reports WHERE season_id = $1', [`${leagueKey}_${seasonId}`]);
      client.release();
      if (result.rows.length > 0) {
        return res.json(result.rows[0].report_data);
      }
    }
    
    const preferred = await readJson(`report_${leagueKey}_${seasonId}.json`, null);
    if (preferred) return res.json(preferred);
    
    return res.status(404).json({ error: "No report found for season " + seasonId });
  } catch (error) {
    console.error('Failed to load report:', error);
    res.status(500).json({ error: "Failed to load report" });
  }
});

// Add this new route for setting which season to display by default
app.post("/api/report/set-display-season", requireAdmin, async (req, res) => {
  try {
    const { seasonId } = req.body;
    if (!seasonId) {
      return res.status(400).json({ error: "Season ID required" });
    }

    // 2026-08-26: this route used to accept the request and say "success"
    // without actually saving anything anywhere - so it never changed what
    // GET /api/report/default-season returns, which is what every visitor's
    // browser reads on page load to decide which season to show. Found
    // because Hac updated his own browser to 2026 but his phone (a fresh
    // page load) still showed 2025. This is the fix: actually persist it,
    // using the same storage (database if configured, otherwise a file)
    // every other read of current_display_season.json already uses.
    await writeJson("current_display_season.json", { season: String(seasonId) });

    res.json({ success: true, defaultSeason: seasonId });
  } catch (error) {
    console.error('Failed to set display season:', error);
    res.status(500).json({ error: "Failed to set display season" });
  }
});

// Get the default season - improved version
app.get("/api/report/default-season", async (req, res) => {
  try {
    console.log('[API] Getting default season...');
    
    let seasonData = null;
    
    // Try database first if available
    if (DATABASE_URL) {
      try {
        const client = await pool.connect();
        const result = await client.query(
          'SELECT data_value FROM league_data WHERE data_type = $1 ORDER BY updated_at DESC LIMIT 1',
          ['current_display_season']
        );
        client.release();
        
        if (result.rows.length > 0) {
          seasonData = result.rows[0].data_value;
          console.log('[API] Found season in database:', seasonData);
        }
      } catch (dbError) {
        console.error('[API] Database read error:', dbError);
      }
    }
    
    // Fallback to file system
    if (!seasonData) {
      try {
        seasonData = await readJson("current_display_season.json", { season: "2025" });
        console.log('[API] Found season in file:', seasonData);
      } catch (fileError) {
        console.error('[API] File read error:', fileError);
        seasonData = { season: "2025" };
      }
    }
    
    // Extract and validate season
    let season = seasonData?.season || "2025";
    season = String(season).trim();
    
    // Ensure it's a valid year-like string
    if (!/^\d{4}$/.test(season)) {
      console.warn('[API] Invalid season format:', season, 'using 2025');
      season = "2025";
    }
    
    console.log('[API] Returning season:', season);
    res.json({ season });
    
  } catch (error) {
    console.error('[API] Failed to get default season:', error);
    res.json({ season: "2025" });
  }
});

app.get("/api/report/", async (req, res) => {
  try {
    const setting = await readJson("current_display_season.json", { season: "2025" });
    res.json({ season: setting.season }); // Use consistent property name
  } catch (error) {
    res.json({ season: "2025" });
  }
});

// Get current season setting for rosters/components
app.get("/api/report/current-season", async (req, res) => {
  try {
    const setting = await readJson("current_display_season.json", { season: new Date().getFullYear().toString() });
    res.json({ season: setting.season });
  } catch (error) {
    res.json({ season: new Date().getFullYear().toString() });
  }
});

// Weekly awards (Trophy Case)
app.get("/api/leagues/:leagueId/weekly-awards/:seasonId", async (req, res) => {
  try {
    const { leagueId, seasonId } = req.params;
    const { week } = req.query;

    const leagueConfigs = { blitzzz: '226912', sculpin: '58645' };
    const espnLeagueId = leagueConfigs[leagueId] || leagueId;

    const espn_s2 = req.cookies?.espn_s2 || process.env.ESPN_S2;
    const swid = req.cookies?.swid || process.env.SWID;

    const data = await callPythonService('/weekly-awards', { 
      leagueId: espnLeagueId, 
      year: parseInt(seasonId), 
      week: parseInt(week) || 1, 
      espn_s2, 
      swid 
    });
    
    res.json(data);
  } catch (err) {
    console.error('Weekly awards failed:', err);
    res.status(500).json({ error: err.message });
  }
});
app.post("/api/report/update", async (req, res) => {
  const adminHeader = req.header("x-admin");
const validPasswords = [ADMIN_PASSWORD, "cocoshouse", "temporary420"];
if (!validPasswords.includes(adminHeader)) {
  return res.status(401).send("Unauthorized");
}
  const { leagueId, seasonId, currentLeagueId } = req.body || {}; // Add currentLeagueId
  if (!leagueId || !seasonId) return res.status(400).send("Missing leagueId or seasonId");
  const jobId = (req.query?.jobId || `job_${Date.now()}`);
  
  try {
    // 2026-09-07: this used to fetch the ENTIRE season's ESPN transaction and
    // roster history right here (mTeam, then a full fetchSeasonMovesAllSources
    // + fetchRosterSeries pass) purely to animate this progress bar with
    // real sp/max percentages - then throw all of it away and fetch the exact
    // same data again inside buildOfficialReport() below, which is the only
    // place any of it actually got used. That doubled every manual "Update
    // Official Snapshot" click's ESPN API traffic (and roughly doubled how
    // long the click took, between the real network calls and the
    // 120-240ms sleep between each of up to 25 scoring periods, twice).
    // Removed the throwaway pre-fetch; buildOfficialReport() does the one
    // real fetch now (and, as of the same date, caps it to the current week
    // instead of always 25 - see the comment above effectiveMaxSp in that
    // function), and this just shows coarser progress around that single
    // real pass instead of a live per-week percentage.
    setProgress(jobId, 10, "Fetching ESPN data (transactions, rosters)…");
    setProgress(jobId, 60, "Validating transactions…");
    const report = await buildOfficialReport({ leagueId, seasonId, req });
    const snapshot = { seasonId, leagueId, ...report };
    
    // Save with league-specific key based on currentLeagueId (blitzzz/sculpin)
    const leagueKey = currentLeagueId || 'default'; // Use the frontend league ID
    
    // Save to database if available
    if (DATABASE_URL) {
      const client = await pool.connect();
      await client.query(`
        INSERT INTO reports (season_id, report_data, updated_at) 
        VALUES ($1, $2, CURRENT_TIMESTAMP)
        ON CONFLICT (season_id) DO UPDATE SET 
        report_data = $2, updated_at = CURRENT_TIMESTAMP
      `, [`${leagueKey}_${seasonId}`, JSON.stringify(snapshot)]);
      client.release();
    }
    
    // Save to file with league-specific filename
    await writeJson(`report_${leagueKey}_${seasonId}.json`, snapshot);
    
    setProgress(jobId, 100, "Snapshot complete");
    res.json({ ok: true, weeks: (report?.weekRows || []).length });
  } catch (err) {
    console.error('Report update failed:', err);
    setProgress(jobId, 100, "Failed");
    res.status(502).send(err?.message || String(err));
  }
});

async function captureWeeklySnapshot({ leagueId, seasonId, weekNumber, req }) {
  console.log(`[SNAPSHOT] Capturing Week ${weekNumber} for league ${leagueId}, season ${seasonId}`);
  
  try {
    // Fetch all necessary data for this week
    // Fixed 2026-09-08: same auth fix as buildOfficialReport above - these
    // four were all requireCookie:false and started 404-ing as soon as the
    // 2026 draft completed and the league had real data to protect.
    const [teamData, matchupData, boxscoreData, rosterData] = await Promise.all([
      espnFetch({ leagueId, seasonId, view: "mTeam", req, requireCookie: true }),
      espnFetch({ leagueId, seasonId, view: "mMatchup", scoringPeriodId: weekNumber, req, requireCookie: true }),
      espnFetch({ leagueId, seasonId, view: "mBoxscore", scoringPeriodId: weekNumber, req, requireCookie: true }),
      espnFetch({ leagueId, seasonId, view: "mRoster", scoringPeriodId: weekNumber, req, requireCookie: true })
    ]);

    const teamNames = {};
    const teamStats = {};
    
    // Build team name map
    if (teamData.teams) {
      teamData.teams.forEach(team => {
        const name = team.location && team.nickname 
          ? `${team.location} ${team.nickname}` 
          : team.name || `Team ${team.id}`;
        teamNames[team.id] = name;
        
        teamStats[team.id] = {
          teamId: team.id,
          teamName: name,
          pointsFor: 0,
          pointsAgainst: 0,
          wins: 0,
          losses: 0,
          ties: 0,
          weeklyScore: 0,
          opponentScore: 0,
          roster: []
        };
      });
    }

    // Process matchup data for this week
    if (matchupData.schedule) {
      matchupData.schedule.forEach(matchup => {
        if (matchup.matchupPeriodId === weekNumber) {
          const homeId = matchup.home?.teamId;
          const awayId = matchup.away?.teamId;
          const homeScore = matchup.home?.totalPoints || 0;
          const awayScore = matchup.away?.totalPoints || 0;

          if (homeId && teamStats[homeId]) {
            teamStats[homeId].weeklyScore = homeScore;
            teamStats[homeId].opponentScore = awayScore;
            teamStats[homeId].pointsFor += homeScore;
            teamStats[homeId].pointsAgainst += awayScore;
            
            if (homeScore > awayScore) teamStats[homeId].wins++;
            else if (homeScore < awayScore) teamStats[homeId].losses++;
            else teamStats[homeId].ties++;
          }

          if (awayId && teamStats[awayId]) {
            teamStats[awayId].weeklyScore = awayScore;
            teamStats[awayId].opponentScore = homeScore;
            teamStats[awayId].pointsFor += awayScore;
            teamStats[awayId].pointsAgainst += homeScore;
            
            if (awayScore > homeScore) teamStats[awayId].wins++;
            else if (awayScore < homeScore) teamStats[awayId].losses++;
            else teamStats[awayId].ties++;
          }
        }
      });
    }

    // Process roster data
    if (rosterData.teams) {
      rosterData.teams.forEach(team => {
        const teamId = team.id;
        if (teamStats[teamId]) {
          teamStats[teamId].roster = (team.roster?.entries || []).map(entry => {
            const player = entry.playerPoolEntry?.player;
            return {
              playerId: player?.id,
              playerName: player?.fullName,
              position: player?.defaultPositionId,
              lineupSlot: entry.lineupSlotId,
              points: entry.playerPoolEntry?.appliedStatTotal || 0
            };
          });
        }
      });
    }

    // Create snapshot object
    const snapshot = {
      leagueId,
      seasonId,
      weekNumber,
      capturedAt: new Date().toISOString(),
      teams: Object.values(teamStats),
      rawMatchupData: matchupData,
      rawBoxscoreData: boxscoreData
    };

    // Save to database
    if (DATABASE_URL) {
      const client = await pool.connect();
      
      try {
        // Save weekly snapshot
        await client.query(`
          INSERT INTO weekly_snapshots (league_id, season_id, week_number, snapshot_data)
          VALUES ($1, $2, $3, $4)
          ON CONFLICT (league_id, season_id, week_number) 
          DO UPDATE SET snapshot_data = $4, created_at = CURRENT_TIMESTAMP
        `, [leagueId, seasonId, weekNumber, JSON.stringify(snapshot)]);

        // Save individual team stats
        for (const team of Object.values(teamStats)) {
          await client.query(`
            INSERT INTO team_stats_history 
              (league_id, season_id, week_number, team_id, team_name, 
               points_for, points_against, wins, losses, ties, roster_data)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
            ON CONFLICT (league_id, season_id, week_number, team_id)
            DO UPDATE SET 
              points_for = $6, points_against = $7, wins = $8, 
              losses = $9, ties = $10, roster_data = $11,
              created_at = CURRENT_TIMESTAMP
          `, [
            leagueId, seasonId, weekNumber, team.teamId, team.teamName,
            team.pointsFor, team.pointsAgainst, team.wins, team.losses, team.ties,
            JSON.stringify(team.roster)
          ]);
        }

        console.log(`[SNAPSHOT] Successfully saved Week ${weekNumber} snapshot to database`);
      } finally {
        client.release();
      }
    } else {
      // Fallback to file system
      await writeJson(`snapshot_${leagueId}_${seasonId}_week${weekNumber}.json`, snapshot);
      console.log(`[SNAPSHOT] Successfully saved Week ${weekNumber} snapshot to file`);
    }

    return snapshot;

  } catch (error) {
    console.error(`[SNAPSHOT] Failed to capture Week ${weekNumber}:`, error);
    throw error;
  }
}

async function getWeeklySnapshot(leagueId, seasonId, weekNumber) {
  if (DATABASE_URL) {
    const client = await pool.connect();
    try {
      const result = await client.query(
        'SELECT snapshot_data FROM weekly_snapshots WHERE league_id = $1 AND season_id = $2 AND week_number = $3',
        [leagueId, seasonId, weekNumber]
      );
      client.release();
      return result.rows.length > 0 ? result.rows[0].snapshot_data : null;
    } catch (err) {
      client.release();
      throw err;
    }
  } else {
    return await readJson(`snapshot_${leagueId}_${seasonId}_week${weekNumber}.json`, null);
  }
}

// True only when a stored weekly snapshot has real, decided scores for
// every matchup in that week - not just "a snapshot object exists". See
// the 2026-09-22 note in runAutoRefreshForLeague's snapshot-capture loop
// for why this matters: an early/partial capture (taken before that
// week's games were actually played) looks like valid JSON but every
// score sits at 0-0 with winner "UNDECIDED" forever unless this check
// catches it and triggers a re-fetch.
function isWeeklySnapshotComplete(snap, week) {
  const sched = snap?.rawMatchupData?.schedule || [];
  const matchups = sched.filter(m => m.matchupPeriodId === week && m.home && m.away);
  return matchups.length > 0 && matchups.every(m =>
    m.home?.totalPoints > 0 && m.away?.totalPoints > 0 && m.winner !== 'UNDECIDED'
  );
}

// Re-fetches any week (1..currentWeekNum) whose stored snapshot is missing
// or incomplete (see isWeeklySnapshotComplete above) - the same repair the
// scheduled background job does on its own every ~30 minutes, pulled out
// so the manual "rebuild now" links below can trigger it immediately
// instead of the caller having to wait for that next scheduled cycle.
async function ensureWeeklySnapshotsFresh(espnLeagueId, seasonId, currentWeekNum) {
  const repaired = [];
  for (let week = 1; week <= currentWeekNum; week++) {
    const existing = await getWeeklySnapshot(espnLeagueId, seasonId, week);
    if (existing && isWeeklySnapshotComplete(existing, week)) continue;
    try {
      await captureWeeklySnapshot({ leagueId: espnLeagueId, seasonId, weekNumber: week, req: { headers: {} } });
      repaired.push(week);
    } catch (err) {
      console.error(`[ensureWeeklySnapshotsFresh] Week ${week} re-capture failed:`, err.message);
    }
  }
  return repaired;
}

async function getSeasonSnapshots(leagueId, seasonId) {
  if (DATABASE_URL) {
    const client = await pool.connect();
    try {
      const result = await client.query(
        'SELECT week_number, snapshot_data FROM weekly_snapshots WHERE league_id = $1 AND season_id = $2 ORDER BY week_number',
        [leagueId, seasonId]
      );
      client.release();
      return result.rows.map(row => ({
        week: row.week_number,
        data: row.snapshot_data
      }));
    } catch (err) {
      client.release();
      throw err;
    }
  } else {
    // File system fallback - would need directory scanning
    return [];
  }
}

/* =========================================================
   Trophy Case server-side cache
   =========================================================
   Why this exists: the Trophy Case page used to recalculate every trophy
   (High Score, Blow Out, Overachiever, etc.) from scratch, live, in every
   visitor's own browser, every single time they opened the page - lots of
   redundant ESPN-derived work for data that's actually final and unchanging
   once a week's games are over. Since a week's trophies can't change once
   Monday Night Football ends, we compute them ONCE here in the background
   (piggybacking on the auto-refresh cycle that already runs every 30
   minutes in-season) and save the result. The frontend then just fetches
   this saved copy instead of recalculating anything.

   Storage: reuses the existing weekly_snapshots table with the sentinel
   week_number = 0 (a real week is always >= 1, so this can never collide
   with an actual week's snapshot) - no new database table/migration
   needed. Falls back to a JSON file on disk when there's no database
   configured, exactly like every other snapshot function in this file.
   ========================================================= */

async function saveTrophyCaseCache(leagueId, seasonId, cache) {
  if (DATABASE_URL) {
    const client = await pool.connect();
    try {
      await client.query(`
        INSERT INTO weekly_snapshots (league_id, season_id, week_number, snapshot_data)
        VALUES ($1, $2, 0, $3)
        ON CONFLICT (league_id, season_id, week_number)
        DO UPDATE SET snapshot_data = $3, created_at = CURRENT_TIMESTAMP
      `, [leagueId, seasonId, JSON.stringify(cache)]);
    } finally {
      client.release();
    }
  } else {
    await writeJson(`trophycase_${leagueId}_${seasonId}.json`, cache);
  }
}

async function getTrophyCaseCache(leagueId, seasonId) {
  if (DATABASE_URL) {
    const client = await pool.connect();
    try {
      const result = await client.query(
        'SELECT snapshot_data FROM weekly_snapshots WHERE league_id = $1 AND season_id = $2 AND week_number = 0',
        [leagueId, seasonId]
      );
      return result.rows.length > 0 ? result.rows[0].snapshot_data : null;
    } finally {
      client.release();
    }
  } else {
    return await readJson(`trophycase_${leagueId}_${seasonId}.json`, null);
  }
}

/* =========================================================
   WEEKLY CHALLENGES CACHE (2026-09-22, item 4 of Hac's batch)
   The Weekly Challenge winner-determination logic itself stays exactly
   where it was (client-side, in App.jsx) - it's ~1300 lines across a
   dozen functions and the safest way to avoid changing who wins what is
   to not touch that math at all. Instead: once a browser computes the
   winners for a season, it POSTs the result here so every OTHER visitor
   (and future page loads) can just read the saved copy instead of
   recalculating from the ESPN API every single time.

   Storage: reuses the existing weekly_snapshots table with sentinel
   week_number = -2 (real weeks are always >= 1, Trophy Case uses 0,
   Power Rankings/Playoff Odds/SOS uses -1 - so -2 can't collide with
   any of those). Falls back to a JSON file on disk when there's no
   database configured, same as every other cache in this file.
   ========================================================= */

async function saveWeeklyChallengesCache(leagueId, seasonId, cache) {
  if (DATABASE_URL) {
    const client = await pool.connect();
    try {
      await client.query(`
        INSERT INTO weekly_snapshots (league_id, season_id, week_number, snapshot_data)
        VALUES ($1, $2, -2, $3)
        ON CONFLICT (league_id, season_id, week_number)
        DO UPDATE SET snapshot_data = $3, created_at = CURRENT_TIMESTAMP
      `, [leagueId, seasonId, JSON.stringify(cache)]);
    } finally {
      client.release();
    }
  } else {
    await writeJson(`weeklychallenges_${leagueId}_${seasonId}.json`, cache);
  }
}

async function getWeeklyChallengesCache(leagueId, seasonId) {
  if (DATABASE_URL) {
    const client = await pool.connect();
    try {
      const result = await client.query(
        'SELECT snapshot_data FROM weekly_snapshots WHERE league_id = $1 AND season_id = $2 AND week_number = -2',
        [leagueId, seasonId]
      );
      return result.rows.length > 0 ? result.rows[0].snapshot_data : null;
    } finally {
      client.release();
    }
  } else {
    return await readJson(`weeklychallenges_${leagueId}_${seasonId}.json`, null);
  }
}

// Same projection helpers as src/App.jsx's ht_projectedForWeek/
// ht_teamProjection (kept deliberately identical in logic - see the long
// comment on the client-side version for why we sum each starter's frozen
// pre-game projected stat line instead of trusting ESPN's live-updating
// team-level projection field).
function ht_isBenchSlot(slotId) { return slotId === 20 || slotId === 21; }

function ht_projectedForWeek(playerObj, week) {
  const stats = playerObj?.stats;
  if (!Array.isArray(stats)) return 0;
  const row = stats.find(
    s => s?.scoringPeriodId === week && s?.statSourceId === 1 && s?.statSplitTypeId === 1
  );
  return Number(row?.appliedTotal ?? 0);
}

function ht_teamProjection(teamSideObj, week) {
  const entries =
    teamSideObj?.rosterForCurrentScoringPeriod?.entries ||
    teamSideObj?.roster?.entries ||
    [];

  if (entries.length > 0) {
    let sum = 0;
    let counted = 0;
    for (const e of entries) {
      if (ht_isBenchSlot(e?.lineupSlotId)) continue;
      const player = e?.playerPoolEntry?.player;
      sum += ht_projectedForWeek(player, week);
      counted++;
    }
    if (counted > 0) return sum;
  }

  const teamLevel =
    teamSideObj?.totalProjectedPoints ??
    teamSideObj?.totalProjectedPointsLive ??
    null;
  if (teamLevel != null && isFinite(teamLevel)) return Number(teamLevel);

  return 0;
}

// Same optimal-lineup calculation as src/App.jsx's calculateOptimalScore -
// kept in lockstep with that version since this is what "Best/Worst
// Manager" (bench points left, % of optimal score) is based on.
function calculateOptimalScore(teamData) {
  if (!teamData?.rosterForCurrentScoringPeriod?.entries) return teamData?.totalPoints || 0;

  const entries = teamData.rosterForCurrentScoringPeriod.entries;
  const playersByPosition = { QB: [], RB: [], WR: [], TE: [], K: [], DEF: [] };

  entries.forEach(entry => {
    const pos = entry.playerPoolEntry?.player?.defaultPositionId;
    const score = entry.playerPoolEntry?.appliedStatTotal || 0;
    const playerId = entry.playerPoolEntry?.player?.id || Math.random();

    let position;
    switch (pos) {
      case 1: position = 'QB'; break;
      case 2: position = 'RB'; break;
      case 3: position = 'WR'; break;
      case 4: position = 'TE'; break;
      case 6: position = 'TE'; break;
      case 5: position = 'K'; break;
      case 16: position = 'DEF'; break;
      default: return;
    }

    playersByPosition[position].push({ score, playerId });
  });

  Object.keys(playersByPosition).forEach(pos => {
    playersByPosition[pos].sort((a, b) => b.score - a.score);
  });

  let optimal = 0;
  const usedPlayerIds = new Set();

  const takeNext = (list) => {
    for (const player of list) {
      if (!usedPlayerIds.has(player.playerId)) {
        usedPlayerIds.add(player.playerId);
        return player.score;
      }
    }
    return 0;
  };

  optimal += takeNext(playersByPosition.QB);
  optimal += takeNext(playersByPosition.K);
  optimal += takeNext(playersByPosition.DEF);
  optimal += takeNext(playersByPosition.TE);
  optimal += takeNext(playersByPosition.RB);
  optimal += takeNext(playersByPosition.RB);
  optimal += takeNext(playersByPosition.WR);
  optimal += takeNext(playersByPosition.WR);

  const rbWrCombined = [...playersByPosition.RB, ...playersByPosition.WR].sort((a, b) => b.score - a.score);
  optimal += takeNext(rbWrCombined);

  const flexCombined = [...playersByPosition.RB, ...playersByPosition.WR, ...playersByPosition.TE].sort((a, b) => b.score - a.score);
  optimal += takeNext(flexCombined);

  return optimal;
}

// Builds one week's trophies exactly like src/App.jsx's processWeek did,
// but reading from the weekly_snapshots data that captureWeeklySnapshot()
// already stores (see the auto-refresh loop above) instead of re-fetching
// ESPN again - this week's data was just fetched a few lines up in
// refreshTrophyCaseCacheIfNeeded(), so no extra ESPN calls happen here.
function buildWeekTrophies(weekNum, teamNames, matchupSchedule, boxscoreSchedule) {
  const boxByTeamId = {};
  for (const row of (boxscoreSchedule || [])) {
    if (row?.matchupPeriodId !== weekNum) continue;
    if (row.home?.teamId != null) boxByTeamId[row.home.teamId] = row.home;
    if (row.away?.teamId != null) boxByTeamId[row.away.teamId] = row.away;
  }

  const matchups = (matchupSchedule || []).filter(m => m.matchupPeriodId === weekNum && m.home && m.away);
  if (matchups.length === 0) return null;

  const allGamesComplete = matchups.every(m =>
    m.home?.totalPoints > 0 && m.away?.totalPoints > 0 && m.winner !== 'UNDECIDED'
  );
  if (!allGamesComplete) return null;

  const weekTrophies = { week: weekNum, matchups: [], trophies: [] };

  let highScore = { team: "", score: 0 };
  let lowScore = { team: "", score: Infinity };
  let biggestBlowout = { winner: "", loser: "", margin: 0 };
  let closestWin = { winner: "", loser: "", margin: Infinity };
  let bestManager = { teams: [], percentage: -1 };
  let worstManager = { teams: [], percentage: 100, benchPoints: 0 };
  let luckiestWin = null;
  let unluckyLoss = null;
  let __overT = { team: "", delta: -Infinity, actual: 0, proj: 0 };
  let __underT = { team: "", delta: Infinity, actual: 0, proj: 0 };

  const teamScores = [];
  const teamOptimalScores = {};

  matchups.forEach(matchup => {
    const homeScore = matchup.home.totalPoints || 0;
    const awayScore = matchup.away.totalPoints || 0;
    const homeTeam = teamNames[matchup.home.teamId];
    const awayTeam = teamNames[matchup.away.teamId];

    const homeBox = boxByTeamId[matchup.home.teamId] || matchup.home;
    const awayBox = boxByTeamId[matchup.away.teamId] || matchup.away;

    const homeOptimal = calculateOptimalScore(homeBox);
    const awayOptimal = calculateOptimalScore(awayBox);
    teamOptimalScores[matchup.home.teamId] = homeOptimal;
    teamOptimalScores[matchup.away.teamId] = awayOptimal;

    weekTrophies.matchups.push({
      home: homeTeam, away: awayTeam,
      homeScore: homeScore.toFixed(2), awayScore: awayScore.toFixed(2)
    });

    const homeProj = ht_teamProjection(homeBox, weekNum);
    const awayProj = ht_teamProjection(awayBox, weekNum);
    const homeDelta = homeScore - homeProj;
    const awayDelta = awayScore - awayProj;

    if (homeDelta > __overT.delta) __overT = { team: homeTeam, delta: homeDelta, actual: homeScore, proj: homeProj };
    if (awayDelta > __overT.delta) __overT = { team: awayTeam, delta: awayDelta, actual: awayScore, proj: awayProj };
    if (homeDelta < __underT.delta) __underT = { team: homeTeam, delta: homeDelta, actual: homeScore, proj: homeProj };
    if (awayDelta < __underT.delta) __underT = { team: awayTeam, delta: awayDelta, actual: awayScore, proj: awayProj };

    [{ team: homeTeam, score: homeScore }, { team: awayTeam, score: awayScore }].forEach(({ team, score }) => {
      if (score > highScore.score) highScore = { team, score };
      if (score < lowScore.score && score > 0) lowScore = { team, score };
    });

    const winner = homeScore > awayScore ? homeTeam : awayTeam;
    const loser = homeScore > awayScore ? awayTeam : homeTeam;
    const margin = Math.abs(homeScore - awayScore);
    if (margin > biggestBlowout.margin) biggestBlowout = { winner, loser, margin };
    if (margin < closestWin.margin) closestWin = { winner, loser, margin };

    teamScores.push({ team: homeTeam, score: homeScore, won: homeScore > awayScore });
    teamScores.push({ team: awayTeam, score: awayScore, won: awayScore > homeScore });
  });

  // Lucky/Unlucky: all-play record for the week
  const teamsThisWeek = teamScores.length;
  const allPlay = teamScores.map(t => {
    const wouldBeat = teamScores.reduce((acc, o) => acc + (t.score > o.score ? 1 : 0), 0);
    const wouldLose = (teamsThisWeek - 1) - wouldBeat;
    return { ...t, wouldBeat, wouldLose };
  });

  const winners = allPlay.filter(t => t.won);
  const losers = allPlay.filter(t => !t.won);

  const luckyWinners = winners.filter(w => w.wouldBeat < w.wouldLose);
  if (luckyWinners.length > 0) {
    const luckiest = luckyWinners.sort((a, b) => a.wouldBeat - b.wouldBeat)[0];
    luckiestWin = { team: luckiest.team, wouldBeat: luckiest.wouldBeat, wouldLose: luckiest.wouldLose };
  } else if (winners.length > 0) {
    const allWinning = winners.sort((a, b) => {
      if (a.wouldBeat !== b.wouldBeat) return a.wouldBeat - b.wouldBeat;
      return a.score - b.score;
    })[0];
    luckiestWin = { team: allWinning.team, wouldBeat: allWinning.wouldBeat, wouldLose: allWinning.wouldLose, score: allWinning.score, allWinning: true };
  }

  const unluckyLosers = losers.filter(l => l.wouldBeat > l.wouldLose);
  if (unluckyLosers.length > 0) {
    const unluckiest = unluckyLosers.sort((a, b) => b.wouldBeat - a.wouldBeat)[0];
    unluckyLoss = { team: unluckiest.team, wouldBeat: unluckiest.wouldBeat, wouldLose: unluckiest.wouldLose };
  } else if (losers.length > 0) {
    const bestLoser = losers.sort((a, b) => {
      if (b.wouldBeat !== a.wouldBeat) return b.wouldBeat - a.wouldBeat;
      return b.score - a.score;
    })[0];
    unluckyLoss = { team: bestLoser.team, wouldBeat: bestLoser.wouldBeat, wouldLose: bestLoser.wouldLose, score: bestLoser.score, allLosing: true };
  }

  // Best/Worst Manager: bench points left on the table
  Object.entries(teamOptimalScores).forEach(([teamId, optimal]) => {
    const box = boxByTeamId[teamId];
    const actual = Number(box?.totalPoints || 0);
    if (!(optimal > 0)) return;
    const percentage = (actual / optimal) * 100;
    const benchPoints = Math.max(0, optimal - actual);
    const team = teamNames[teamId];

    if (percentage > bestManager.percentage) {
      bestManager = { teams: [team], percentage };
    } else if (percentage === bestManager.percentage) {
      bestManager.teams.push(team);
    }

    if (percentage < worstManager.percentage) {
      worstManager = { teams: [team], percentage, benchPoints };
    } else if (percentage === worstManager.percentage) {
      worstManager.teams.push(team);
    }
  });

  const sentence = (team, rest) => ({ team, value: `${team} ${rest}` });

  if (highScore.team) weekTrophies.trophies.push({ emoji: "👑", title: "High score", ...sentence(highScore.team, `with ${highScore.score.toFixed(2)} points`) });
  if (lowScore.score < Infinity) weekTrophies.trophies.push({ emoji: "💩", title: "Low score", ...sentence(lowScore.team, `with ${lowScore.score.toFixed(2)} points`) });
  if (biggestBlowout.margin > 0) weekTrophies.trophies.push({ emoji: "😱", title: "Blow out", team: biggestBlowout.winner, value: `${biggestBlowout.winner} blew out ${biggestBlowout.loser} by ${biggestBlowout.margin.toFixed(2)} points` });
  if (closestWin.margin < Infinity) weekTrophies.trophies.push({ emoji: "😅", title: "Close win", team: closestWin.winner, value: `${closestWin.winner} barely beat ${closestWin.loser} by ${closestWin.margin.toFixed(2)} points` });

  if (luckiestWin) {
    const value = luckiestWin.allWinning
      ? `All winning teams had a winning record vs the league, but ${luckiestWin.team} had the worst record (${luckiestWin.wouldBeat}-${luckiestWin.wouldLose}) and scored only ${luckiestWin.score.toFixed(2)} points`
      : `${luckiestWin.team} was ${luckiestWin.wouldBeat}-${luckiestWin.wouldLose} against the league, but still got the win`;
    weekTrophies.trophies.push({ emoji: "🍀", title: "Lucky", team: luckiestWin.team, value });
  }

  if (unluckyLoss) {
    const value = unluckyLoss.allLosing
      ? `All losing teams had a losing record vs the league, but ${unluckyLoss.team} had the best record (${unluckyLoss.wouldBeat}-${unluckyLoss.wouldLose}) and scored ${unluckyLoss.score.toFixed(2)} points`
      : `${unluckyLoss.team} was ${unluckyLoss.wouldBeat}-${unluckyLoss.wouldLose} against the league, but still took an L`;
    weekTrophies.trophies.push({ emoji: "😡", title: "Unlucky", team: unluckyLoss.team, value });
  }

  if (__overT.team) weekTrophies.trophies.push({ emoji: "📈", title: "Overachiever", team: __overT.team, value: `${__overT.team} was ${__overT.delta.toFixed(2)} points over their projection (${__overT.actual.toFixed(2)} vs ${__overT.proj.toFixed(2)})` });
  if (__underT.team) weekTrophies.trophies.push({ emoji: "📉", title: "Underachiever", team: __underT.team, value: `${__underT.team} was ${Math.abs(__underT.delta).toFixed(2)} points under their projection (${__underT.actual.toFixed(2)} vs ${__underT.proj.toFixed(2)})` });

  if (bestManager.percentage > 0 && bestManager.teams.length > 0) {
    const teamList = bestManager.teams.length === 1 ? bestManager.teams[0] : bestManager.teams.slice(0, -1).join(', ') + ' and ' + bestManager.teams[bestManager.teams.length - 1];
    weekTrophies.trophies.push({ emoji: "🤖", title: "Best Manager", team: bestManager.teams, value: `${teamList} scored ${bestManager.percentage.toFixed(1)}% of their optimal score!` });
  }
  if (worstManager.benchPoints > 0 && worstManager.teams.length > 0) {
    const teamList = worstManager.teams.length === 1 ? worstManager.teams[0] : worstManager.teams.slice(0, -1).join(', ') + ' and ' + worstManager.teams[worstManager.teams.length - 1];
    weekTrophies.trophies.push({ emoji: "🤡", title: "Worst Manager", team: worstManager.teams, value: `${teamList} left ${worstManager.benchPoints.toFixed(2)} points on their bench. Only scoring ${worstManager.percentage.toFixed(1)}% of their optimal score.` });
  }

  // 2026-09-22: the Naughty List (starters who didn't play/scored 0) used to
  // only exist as its own live /weekly-awards lookup (python-stats-service's
  // get_weekly_awards) that the client called separately per week - so even
  // after the rest of Trophy Case got cached, this part still hit ESPN live
  // every time. Ported that same logic here (identical rule: a starting
  // slot, i.e. lineupSlotId < 20 or the FLEX slot 23, with no points scored
  // this week = inactive) so it's computed once, from the same boxscore
  // snapshot already sitting in memory for the trophies above, and gets
  // saved as part of this week's cached data instead of being fetched again
  // on every page load.
  weekTrophies.naughtyList = buildNaughtyList(weekNum, teamNames, boxscoreSchedule);

  return weekTrophies;
}

function buildNaughtyList(weekNum, teamNames, boxscoreSchedule) {
  const naughtyList = [];
  for (const matchup of (boxscoreSchedule || [])) {
    if (matchup?.matchupPeriodId !== weekNum) continue;
    for (const side of ["home", "away"]) {
      const teamData = matchup[side];
      if (!teamData) continue;
      const teamId = teamData.teamId;
      const roster = teamData?.rosterForCurrentScoringPeriod?.entries || [];
      const inactivePlayers = [];
      for (const entry of roster) {
        const slotId = entry?.lineupSlotId;
        if (slotId == null || (slotId >= 20 && slotId !== 23)) continue; // bench/IR, except FLEX (23)
        const player = entry?.playerPoolEntry?.player || {};
        const playerName = player.fullName || "Unknown";
        const stats = Array.isArray(player.stats) ? player.stats : [];
        const scoredPoints = stats.some(s => s?.scoringPeriodId === weekNum && Number(s?.appliedTotal || 0) > 0);
        if (!scoredPoints) {
          inactivePlayers.push({ name: playerName, status: "Did not play" });
        }
      }
      if (inactivePlayers.length > 0) {
        naughtyList.push({
          teamId,
          teamName: teamNames[teamId] || `Team ${teamId}`,
          inactivePlayers,
          inactiveCount: inactivePlayers.length
        });
      }
    }
  }
  naughtyList.sort((a, b) => b.inactiveCount - a.inactiveCount);
  return naughtyList;
}

// Recomputes the whole season's Trophy Case data (all completed weeks) and
// aggregates the season-long trophy counts/leader stats, exactly matching
// the logic in src/App.jsx's loadTrophies (post the 2026-09-22 fix where
// counting uses each trophy's plain-text `team` field instead of trying to
// read it back out of rendered text).
async function computeTrophyCaseData(espnLeagueId, seasonId, teamNames, throughWeek) {
  const trophiesData = [];

  for (let week = 1; week <= throughWeek; week++) {
    const snap = await getWeeklySnapshot(espnLeagueId, seasonId, week);
    if (!snap) continue; // not captured yet - will pick it up next cycle
    const wt = buildWeekTrophies(week, teamNames, snap.rawMatchupData?.schedule, snap.rawBoxscoreData?.schedule);
    if (wt) trophiesData.push(wt);
  }

  trophiesData.sort((a, b) => a.week - b.week);

  const trophyCounts = {};
  const seasonStats = {
    totalPoints: {}, blowoutMargins: {}, closeWinMargins: {},
    luckyUnluckyRecords: {}, managerStats: {},
    overTotals: {}, underTotals: {}, overCounts: {}, underCounts: {}
  };

  Object.values(teamNames).forEach(team => {
    trophyCounts[team] = { "👑": 0, "💩": 0, "😱": 0, "😅": 0, "🍀": 0, "😡": 0, "📈": 0, "📉": 0, "🤖": 0, "🤡": 0 };
    seasonStats.totalPoints[team] = 0;
    seasonStats.blowoutMargins[team] = [];
    seasonStats.closeWinMargins[team] = [];
    seasonStats.luckyUnluckyRecords[team] = { wins: 0, losses: 0, vsW: 0, vsL: 0 };
    seasonStats.managerStats[team] = { benchPoints: 0, percentages: [] };
    seasonStats.overTotals[team] = 0;
    seasonStats.underTotals[team] = 0;
    seasonStats.overCounts[team] = 0;
    seasonStats.underCounts[team] = 0;
  });

  for (const week of trophiesData) {
    for (const t of (week.trophies || [])) {
      const names = Array.isArray(t.team) ? t.team : (t.team ? [t.team] : []);
      for (const name of names) {
        if (name && trophyCounts[name] && t.emoji) {
          if (t.emoji in trophyCounts[name]) trophyCounts[name][t.emoji] += 1;
        }
      }
    }

    for (const mu of (week.matchups || [])) {
      const home = mu.home, away = mu.away;
      const hs = parseFloat(mu.homeScore || 0);
      const as = parseFloat(mu.awayScore || 0);
      if (seasonStats.totalPoints[home] != null) seasonStats.totalPoints[home] += hs;
      if (seasonStats.totalPoints[away] != null) seasonStats.totalPoints[away] += as;

      const margin = Math.abs(hs - as);
      if (hs > as) {
        seasonStats.blowoutMargins[home]?.push(margin);
        seasonStats.closeWinMargins[home]?.push(margin);
      } else if (as > hs) {
        seasonStats.blowoutMargins[away]?.push(margin);
        seasonStats.closeWinMargins[away]?.push(margin);
      }
    }

    const weekScores = [];
    for (const mu of (week.matchups || [])) {
      const hs = parseFloat(mu.homeScore || 0);
      const as = parseFloat(mu.awayScore || 0);
      weekScores.push({ team: mu.home, points: hs, won: hs > as });
      weekScores.push({ team: mu.away, points: as, won: as > hs });
    }
    const teamsThisWeek = weekScores.length;
    for (const t of weekScores) {
      const wouldBeat = weekScores.reduce((acc, o) => acc + (t.points > o.points ? 1 : 0), 0);
      const wouldLose = (teamsThisWeek - 1) - wouldBeat;
      const rec = seasonStats.luckyUnluckyRecords[t.team];
      if (!rec) continue;
      rec.vsW += wouldBeat;
      rec.vsL += wouldLose;
      if (t.won) rec.wins += 1; else rec.losses += 1;
    }

    // Over/Under totals + manager stats, re-derived from the same stored
    // snapshot's boxscore data used to build this week's trophies above.
    const snap = await getWeeklySnapshot(espnLeagueId, seasonId, week.week);
    const boxRows = snap?.rawBoxscoreData?.schedule || [];
    for (const r of boxRows) {
      if (r?.matchupPeriodId !== week.week) continue;
      for (const side of ["home", "away"]) {
        const s = r[side];
        if (!s) continue;
        const teamNameForSide = teamNames[s.teamId] || `Team ${s.teamId}`;
        const actual = Number(s.totalPoints || 0);
        const proj = ht_teamProjection(s, week.week);
        const delta = actual - proj;
        if (delta > 0) {
          seasonStats.overTotals[teamNameForSide] = (seasonStats.overTotals[teamNameForSide] || 0) + delta;
          seasonStats.overCounts[teamNameForSide] = (seasonStats.overCounts[teamNameForSide] || 0) + 1;
        }
        if (delta < 0) {
          seasonStats.underTotals[teamNameForSide] = (seasonStats.underTotals[teamNameForSide] || 0) + (-delta);
          seasonStats.underCounts[teamNameForSide] = (seasonStats.underCounts[teamNameForSide] || 0) + 1;
        }

        const optimal = calculateOptimalScore(s);
        const bench = Math.max(0, optimal - actual);
        if (seasonStats.managerStats[teamNameForSide]) {
          seasonStats.managerStats[teamNameForSide].benchPoints += bench;
          if (optimal > 0) seasonStats.managerStats[teamNameForSide].percentages.push((actual / optimal) * 100);
        }
      }
    }
  }

  return {
    trophiesData,
    seasonStats,
    trophyCounts,
    throughWeek: trophiesData.length,
    cacheVersion: TROPHY_CASE_CACHE_VERSION,
    computedAt: new Date().toISOString()
  };
}

// 2026-09-22: bumped whenever what gets computed/stored in the Trophy Case
// cache changes shape (e.g. adding the Naughty List to it below) - forces
// one recompute so already-cached seasons pick up the change immediately,
// the same trick POWER_RANKINGS_FORMULA_VERSION uses for that cache.
// Without this, a season that was already cached before some future change
// would keep serving its old cached shape until its next real week
// finished (or someone happened to hit the manual rebuild link).
const TROPHY_CASE_CACHE_VERSION = 2;

// Shared by both the Trophy Case cache and the Power Rankings/Playoff
// Odds/Strength of Schedule cache below: finds the true number of
// completed weeks by checking which weeks already have a captured snapshot
// with all games decided (not a calendar-based guess), using data that's
// already been fetched/stored earlier in this same refresh cycle (see
// captureWeeklySnapshot calls in runAutoRefreshForLeague), so this adds no
// extra ESPN requests. Also builds the teamId -> teamName map straight off
// whichever snapshot's own stored team list we find first. Pulling this
// into one shared function (instead of two separate copies) means both
// caches always agree on "what week is it" and can't quietly drift apart.
async function findLatestCompletedWeek(espnLeagueId, seasonId, currentWeekNum) {
  let latestCompletedWeek = 0;
  let teamNames = null;
  const weekDiagnostics = [];
  for (let week = 1; week <= currentWeekNum; week++) {
    const snap = await getWeeklySnapshot(espnLeagueId, seasonId, week);
    if (!teamNames && Array.isArray(snap?.teams)) {
      teamNames = Object.fromEntries(snap.teams.map(t => [t.teamId, t.teamName]));
    }
    const sched = snap?.rawMatchupData?.schedule || [];
    const matchups = sched.filter(m => m.matchupPeriodId === week && m.home && m.away);
    const complete = matchups.length > 0 && matchups.every(m =>
      m.home?.totalPoints > 0 && m.away?.totalPoints > 0 && m.winner !== 'UNDECIDED'
    );
    // Temporary diagnostic (2026-09-22): shows exactly why a given week
    // isn't counted "complete" yet, instead of guessing - hasSnapshot
    // false means captureWeeklySnapshot never successfully ran for that
    // week; matchupCount 0 with hasSnapshot true means the snapshot
    // exists but its stored matchup data is empty/wrong shape.
    // Temporary (2026-09-22): when a week looks incomplete, show exactly
    // which matchup(s) are stuck and why, instead of just the yes/no
    // "complete" flag - this is how we caught captureWeeklySnapshot()
    // locking in an early, partial capture of a week forever (see its
    // "skip if a snapshot already exists" logic in runAutoRefreshForLeague).
    const stuckMatchups = complete ? [] : matchups.map(m => ({
      home: m.home?.teamId, homeScore: m.home?.totalPoints,
      away: m.away?.teamId, awayScore: m.away?.totalPoints,
      winner: m.winner
    }));
    weekDiagnostics.push({ week, hasSnapshot: !!snap, matchupCount: matchups.length, complete, stuckMatchups });
    if (complete) latestCompletedWeek = week;
  }
  return { latestCompletedWeek, teamNames, weekDiagnostics };
}

// Called once per league per auto-refresh cycle (see runAutoRefreshForLeague
// below). Cheap no-op most of the time: it only does the real work of
// rebuilding the Trophy Case cache when there's a genuinely new completed
// week available that the cache doesn't have yet - so in practice this
// actually recomputes roughly once a week (right after that week's last
// game finishes), not on some fixed clock.
async function refreshTrophyCaseCacheIfNeeded(espnLeagueId, seasonId, currentWeekNum) {
  const cached = await getTrophyCaseCache(espnLeagueId, seasonId);
  const { latestCompletedWeek, teamNames, weekDiagnostics } = await findLatestCompletedWeek(espnLeagueId, seasonId, currentWeekNum);

  if (!teamNames) return { recomputed: false, reason: "no team data available yet", weekDiagnostics };
  if (latestCompletedWeek === 0) return { recomputed: false, reason: "no completed weeks yet", weekDiagnostics };
  if (cached && cached.throughWeek === latestCompletedWeek && cached.cacheVersion === TROPHY_CASE_CACHE_VERSION) {
    return { recomputed: false, reason: "already up to date", weekDiagnostics };
  }

  const fresh = await computeTrophyCaseData(espnLeagueId, seasonId, teamNames, latestCompletedWeek);
  await saveTrophyCaseCache(espnLeagueId, seasonId, fresh);
  return { recomputed: true, throughWeek: fresh.throughWeek, weekDiagnostics };
}

/* =========================================================
   Power Rankings / Playoff Odds / Strength of Schedule cache
   =========================================================
   Same idea as the Trophy Case cache above: these three tables only
   change once a week's games are final (Playoff Odds re-runs a full
   10,000-iteration Monte Carlo simulation every time it's asked for), so
   there's no reason to redo any of that live on every Power Rankings page
   load. Computed once in the background per completed week and saved;
   the page reads the saved copy first. Reuses the weekly_snapshots table
   again, with a different sentinel week_number (-1) so it can never
   collide with a real week (>=1) or the Trophy Case cache (0).
   ========================================================= */

async function savePowerRankingsCache(leagueId, seasonId, cache) {
  if (DATABASE_URL) {
    const client = await pool.connect();
    try {
      await client.query(`
        INSERT INTO weekly_snapshots (league_id, season_id, week_number, snapshot_data)
        VALUES ($1, $2, -1, $3)
        ON CONFLICT (league_id, season_id, week_number)
        DO UPDATE SET snapshot_data = $3, created_at = CURRENT_TIMESTAMP
      `, [leagueId, seasonId, JSON.stringify(cache)]);
    } finally {
      client.release();
    }
  } else {
    await writeJson(`powerrankingscache_${leagueId}_${seasonId}.json`, cache);
  }
}

async function getPowerRankingsCache(leagueId, seasonId) {
  if (DATABASE_URL) {
    const client = await pool.connect();
    try {
      const result = await client.query(
        'SELECT snapshot_data FROM weekly_snapshots WHERE league_id = $1 AND season_id = $2 AND week_number = -1',
        [leagueId, seasonId]
      );
      return result.rows.length > 0 ? result.rows[0].snapshot_data : null;
    } finally {
      client.release();
    }
  } else {
    return await readJson(`powerrankingscache_${leagueId}_${seasonId}.json`, null);
  }
}

// Calls the same three Python-service endpoints the Power Rankings page
// itself calls (power-rankings, playoff-odds, strength-of-schedule), with
// the real completed-week number, and bundles the three results into one
// saved object. Uses the league's ESPN credentials straight from the
// environment (same as every other background/scheduled ESPN call in this
// file - see buildCookie()'s note on this being safe outside a real
// request too), since there's no incoming browser request to read cookies
// from here.
// Bumped whenever the underlying power-rankings/playoff-odds math changes
// (see stats_service.py's power_points() normalization fix and
// calculate_playoff_odds()'s shrinkage fix, 2026-09-22) so a cache saved
// under the OLD formula gets recomputed once, automatically, even though
// the completed-week number itself hasn't changed. Without this, a stale
// cache would otherwise keep serving pre-fix numbers until the next real
// week finished.
// 2026-09-24: bumped again for calculate_playoff_odds()'s new avgScore
// shrinkage (early-season scoring averages regressed toward the league
// mean) - same reasoning as above.
const POWER_RANKINGS_FORMULA_VERSION = 5;

async function computePowerRankingsPageData(espnLeagueId, seasonId, throughWeek) {
  const espn_s2 = process.env.ESPN_S2;
  const swid = process.env.SWID;

  const [rankingsRes, playoffRes, sosRes] = await Promise.all([
    callPythonService('/power-rankings', { leagueId: espnLeagueId, year: parseInt(seasonId), currentWeek: throughWeek, espn_s2, swid }),
    callPythonService('/playoff-odds', { leagueId: espnLeagueId, year: parseInt(seasonId), currentWeek: throughWeek, numSimulations: 10000, espn_s2, swid }),
    callPythonService('/strength-of-schedule', { leagueId: espnLeagueId, seasonId, currentWeek: throughWeek, espn_s2, swid })
  ]);

  const rankings = (rankingsRes?.rankings || []).map((team, index) => ({ ...team, rank: index + 1 }));
  const playoffOdds = playoffRes?.playoffOdds || [];

  return {
    rankings,
    playoffOdds,
    finalStandingsOdds: playoffOdds.map(team => ({ name: team.teamName, positions: team.positions })),
    strengthOfSchedule: sosRes?.strengthOfSchedule || [],
    throughWeek,
    formulaVersion: POWER_RANKINGS_FORMULA_VERSION,
    computedAt: new Date().toISOString()
  };
}

// Same "only do real work when there's a genuinely new completed week"
// pattern as refreshTrophyCaseCacheIfNeeded above - most cycles this is a
// fast no-op, and the two caches always agree on the completed week
// because they both call the same findLatestCompletedWeek() helper. Also
// recomputes (once) whenever formulaVersion is out of date, independent
// of the completed week - see POWER_RANKINGS_FORMULA_VERSION above.
async function refreshPowerRankingsCacheIfNeeded(espnLeagueId, seasonId, currentWeekNum) {
  const cached = await getPowerRankingsCache(espnLeagueId, seasonId);
  const { latestCompletedWeek } = await findLatestCompletedWeek(espnLeagueId, seasonId, currentWeekNum);

  if (latestCompletedWeek === 0) return { recomputed: false, reason: "no completed weeks yet" };
  if (cached && cached.throughWeek === latestCompletedWeek && cached.formulaVersion === POWER_RANKINGS_FORMULA_VERSION) {
    await refreshNerdDataSafely(espnLeagueId, seasonId, latestCompletedWeek);
    return { recomputed: false, reason: "already up to date" };
  }

  const fresh = await computePowerRankingsPageData(espnLeagueId, seasonId, latestCompletedWeek);
  await savePowerRankingsCache(espnLeagueId, seasonId, fresh);
  await refreshNerdDataSafely(espnLeagueId, seasonId, latestCompletedWeek);
  return { recomputed: true, throughWeek: fresh.throughWeek };
}

async function getTeamHistory(leagueId, seasonId, teamId) {
  if (DATABASE_URL) {
    const client = await pool.connect();
    try {
      const result = await client.query(
        'SELECT * FROM team_stats_history WHERE league_id = $1 AND season_id = $2 AND team_id = $3 ORDER BY week_number',
        [leagueId, seasonId, teamId]
      );
      client.release();
      return result.rows;
    } catch (err) {
      client.release();
      throw err;
    }
  } else {
    return [];
  }
}

// DoritoStats Power Ranking Calculations
function calculateDoritoStatsPowerRankings(seasonSnapshots, currentWeek) {
  if (!seasonSnapshots || seasonSnapshots.length === 0) {
    throw new Error('No historical data available for power rankings');
  }

  // Aggregate season stats from all weeks
  const teamSeasonStats = {};
  
  seasonSnapshots.forEach(snapshot => {
    if (snapshot.data && snapshot.data.teams) {
      snapshot.data.teams.forEach(team => {
        if (!teamSeasonStats[team.teamId]) {
          teamSeasonStats[team.teamId] = {
            teamId: team.teamId,
            teamName: team.teamName,
            weeklyScores: [],
            weeklyOpponentScores: [],
            totalPointsFor: 0,
            totalPointsAgainst: 0,
            wins: 0,
            losses: 0,
            ties: 0,
            gamesPlayed: 0
          };
        }
        
        const stats = teamSeasonStats[team.teamId];
        if (team.weeklyScore > 0) {
          stats.weeklyScores.push(team.weeklyScore);
          stats.weeklyOpponentScores.push(team.opponentScore || 0);
          stats.totalPointsFor += team.weeklyScore;
          stats.totalPointsAgainst += (team.opponentScore || 0);
          stats.wins += team.wins || 0;
          stats.losses += team.losses || 0;
          stats.ties += team.ties || 0;
          stats.gamesPlayed++;
        }
      });
    }
  });

  // Calculate each component for each team
  const rankings = Object.values(teamSeasonStats).map(team => {
    const avgPointsFor = team.totalPointsFor / team.gamesPlayed;
    const avgPointsAgainst = team.totalPointsAgainst / team.gamesPlayed;
    
    // DOMINANCE: Based on DoritoStats formula
    // Dom = 0.18 * (2*PF + PA)
    const dominance = 0.18 * ((2 * team.totalPointsFor) + team.totalPointsAgainst);
    
    // CONSISTENCY: Based on inverse of score variability
    // Cons = 130 / (StdDev + 12)
    const mean = avgPointsFor;
    const variance = team.weeklyScores.reduce((sum, score) => {
      return sum + Math.pow(score - mean, 2);
    }, 0) / team.gamesPlayed;
    const stdDev = Math.sqrt(variance);
    const consistency = 130 / (stdDev + 12);
    
    // LUCK: All-play wins vs actual wins differential
    // Calculate all-play record for each week
    let allPlayWins = 0;
    let allPlayLosses = 0;
    
    seasonSnapshots.forEach(snapshot => {
      if (snapshot.data && snapshot.data.teams) {
        const weekScores = snapshot.data.teams
          .filter(t => t.weeklyScore > 0)
          .map(t => ({ teamId: t.teamId, score: t.weeklyScore }));
        
        const thisTeamWeek = weekScores.find(t => t.teamId === team.teamId);
        if (thisTeamWeek) {
          // Count how many teams this team would beat
          weekScores.forEach(opponent => {
            if (opponent.teamId !== team.teamId) {
              if (thisTeamWeek.score > opponent.score) {
                allPlayWins++;
              } else if (thisTeamWeek.score < opponent.score) {
                allPlayLosses++;
              }
            }
          });
        }
      }
    });
    
    const allPlayWinPct = (allPlayWins + allPlayLosses) > 0 
      ? allPlayWins / (allPlayWins + allPlayLosses) 
      : 0;
    const actualWinPct = team.gamesPlayed > 0 
      ? team.wins / team.gamesPlayed 
      : 0;
    
    // Luck is the difference (scaled to 0-100)
    const luck = (actualWinPct - allPlayWinPct) * 100;
    
    // COMPREHENSIVE POWER SCORE: DoritoStats formula
    // Power = (0.8 * Dom) + (0.15 * Luck) + (0.05 * Cons)
    const comprehensivePowerScore = (0.8 * dominance) + (0.15 * luck) + (0.05 * consistency);
    
    // Simple power score (your original)
    const winPct = actualWinPct;
    const medianWins = allPlayWins; // Approximate using all-play wins
    const medianWinPct = allPlayWinPct;
    const simplePowerScore = (team.totalPointsFor * 2) + 
                            (team.totalPointsFor * winPct) + 
                            (team.totalPointsFor * medianWinPct);
    
    return {
      teamId: team.teamId,
      teamName: team.teamName,
      comprehensivePowerScore: Math.round(comprehensivePowerScore * 100) / 100,
      simplePowerScore: Math.round(simplePowerScore * 100) / 100,
      dominance: Math.round(dominance * 100) / 100,
      consistency: Math.round(consistency * 100) / 100,
      luck: Math.round(luck * 100) / 100,
      totalPointsFor: Math.round(team.totalPointsFor * 100) / 100,
      totalPointsAgainst: Math.round(team.totalPointsAgainst * 100) / 100,
      wins: team.wins,
      losses: team.losses,
      ties: team.ties,
      allPlayRecord: `${allPlayWins}-${allPlayLosses}`
    };
  });
  
  // Sort by comprehensive power score
  rankings.sort((a, b) => b.comprehensivePowerScore - a.comprehensivePowerScore);
  
  return rankings;
}

// DoritoStats Playoff Odds Simulation
async function calculatePlayoffOdds({ leagueId, seasonId, currentWeek, numSimulations = 10000, req }) {
  console.log(`[PLAYOFF ODDS] Starting ${numSimulations} simulations for week ${currentWeek}`);
  
  const snapshots = await getSeasonSnapshots(leagueId, seasonId);
  if (snapshots.length === 0) {
    throw new Error('No historical data available for playoff odds');
  }
  
  // Get schedule data
  // Fixed 2026-09-08: was requireCookie:false - see buildOfficialReport fix
  // above for why this now needs to always send ESPN's cookies.
  const scheduleData = await espnFetch({
    leagueId,
    seasonId,
    view: "mMatchup",
    req,
    requireCookie: true
  });

  // Pull the real playoff format from ESPN's league settings instead of hardcoding it - this
  // used to always assume 6 playoff spots / 14 weeks no matter what the league was actually
  // configured for. Falls back to those same defaults only if the settings fetch fails or the
  // field is missing. (This function is only a fallback anyway - the primary path calls the
  // Python stats service, which has the same fix.)
  let totalWeeks = 14;
  let playoffSpots = 6;
  try {
    const settingsData = await espnFetch({
      leagueId,
      seasonId,
      view: "mSettings",
      req,
      requireCookie: true
    });
    const scheduleSettings = settingsData?.settings?.scheduleSettings || {};
    totalWeeks = scheduleSettings.matchupPeriodCount || totalWeeks;
    playoffSpots = scheduleSettings.playoffTeamCount || playoffSpots;
    console.log(`[PLAYOFF ODDS] Using totalWeeks=${totalWeeks}, playoffSpots=${playoffSpots} (from ESPN league settings)`);
  } catch (settingsError) {
    console.error('[PLAYOFF ODDS] Failed to fetch league settings, using defaults (6 spots / 14 weeks):', settingsError.message);
  }

  // Build team stats from completed weeks only
  const teamStats = {};
  const teamIds = [];
  
  snapshots.forEach(snapshot => {
    if (snapshot.week > currentWeek) return; // Only use completed weeks
    
    snapshot.data.teams.forEach(team => {
      if (!teamStats[team.teamId]) {
        teamStats[team.teamId] = {
          teamId: team.teamId,
          teamName: team.teamName,
          weeklyScores: [],
          currentWins: 0,
          currentLosses: 0,
          currentTies: 0,
          currentPointsFor: 0
        };
        teamIds.push(team.teamId);
      }
      
      const stats = teamStats[team.teamId];
      if (team.weeklyScore > 0) {
        stats.weeklyScores.push(team.weeklyScore);
        stats.currentPointsFor += team.weeklyScore;
        stats.currentWins = team.wins || 0;
        stats.currentLosses = team.losses || 0;
        stats.currentTies = team.ties || 0;
      }
    });
  });
  
  // Calculate mean and std dev for each team
  Object.values(teamStats).forEach(team => {
    const scores = team.weeklyScores;
    const mean = scores.reduce((sum, s) => sum + s, 0) / scores.length;
    const variance = scores.reduce((sum, s) => sum + Math.pow(s - mean, 2), 0) / scores.length;
    team.avgScore = mean;
    team.stdDev = Math.sqrt(variance);
    
    // Initialize simulation counters
    team.playoffCount = 0;
    team.positionCounts = Array(teamIds.length).fill(0);
    team.projectedWins = 0;
    team.projectedLosses = 0;
    team.projectedTies = 0;
    team.projectedPointsFor = 0;
  });
  
  // Build remaining schedule
  const remainingMatchups = [];
  if (scheduleData.schedule) {
    for (let week = currentWeek + 1; week <= totalWeeks; week++) {
      const weekMatchups = scheduleData.schedule.filter(m => m.matchupPeriodId === week);
      weekMatchups.forEach(matchup => {
        if (matchup.home?.teamId && matchup.away?.teamId) {
          remainingMatchups.push({
            week,
            homeTeamId: matchup.home.teamId,
            awayTeamId: matchup.away.teamId
          });
        }
      });
    }
  }
  
  console.log(`[PLAYOFF ODDS] Simulating ${remainingMatchups.length} remaining games across ${numSimulations} simulations`);
  
  // Run Monte Carlo simulations
  for (let sim = 0; sim < numSimulations; sim++) {
    const simStandings = {};
    
    // Copy current records
    teamIds.forEach(teamId => {
      const team = teamStats[teamId];
      simStandings[teamId] = {
        wins: team.currentWins,
        losses: team.currentLosses,
        ties: team.currentTies,
        pointsFor: team.currentPointsFor
      };
    });
    
    // Simulate each remaining game using normal distribution
    remainingMatchups.forEach(matchup => {
      const homeTeam = teamStats[matchup.homeTeamId];
      const awayTeam = teamStats[matchup.awayTeamId];
      
      if (homeTeam && awayTeam) {
        // Generate scores from normal distribution (Box-Muller transform)
        const u1 = Math.random();
        const u2 = Math.random();
        const z0 = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
        const z1 = Math.sqrt(-2 * Math.log(u1)) * Math.sin(2 * Math.PI * u2);
        
        const homeScore = homeTeam.avgScore + (z0 * homeTeam.stdDev);
        const awayScore = awayTeam.avgScore + (z1 * awayTeam.stdDev);
        
        // Update standings
        if (Math.abs(homeScore - awayScore) < 0.1) { // Tie threshold
          simStandings[matchup.homeTeamId].ties++;
          simStandings[matchup.awayTeamId].ties++;
        } else if (homeScore > awayScore) {
          simStandings[matchup.homeTeamId].wins++;
          simStandings[matchup.awayTeamId].losses++;
        } else {
          simStandings[matchup.awayTeamId].wins++;
          simStandings[matchup.homeTeamId].losses++;
        }
        
        simStandings[matchup.homeTeamId].pointsFor += homeScore;
        simStandings[matchup.awayTeamId].pointsFor += awayScore;
      }
    });
    
    // Rank teams by wins, then points
    const finalStandings = teamIds
      .map(teamId => ({ teamId, ...simStandings[teamId] }))
      .sort((a, b) => {
        if (b.wins !== a.wins) return b.wins - a.wins;
        return b.pointsFor - a.pointsFor;
      });
    
    // Record results
    finalStandings.forEach((standing, index) => {
      const team = teamStats[standing.teamId];
      
      if (index < playoffSpots) {
        team.playoffCount++;
      }
      team.positionCounts[index]++;
      
      // Accumulate for averages
      team.projectedWins += standing.wins;
      team.projectedLosses += standing.losses;
      team.projectedTies += standing.ties;
      team.projectedPointsFor += standing.pointsFor;
    });
  }
  
  // Calculate final percentages and averages
  const results = teamIds.map(teamId => {
    const team = teamStats[teamId];
    
    return {
      teamName: team.teamName,
      currentRecord: `${team.currentWins}-${team.currentLosses}${team.currentTies > 0 ? `-${team.currentTies}` : ''}`,
      projectedWins: Math.round((team.projectedWins / numSimulations) * 10) / 10,
      projectedLosses: Math.round((team.projectedLosses / numSimulations) * 10) / 10,
      projectedTies: Math.round((team.projectedTies / numSimulations) * 10) / 10,
      projectedPointsFor: Math.round((team.projectedPointsFor / numSimulations) * 10) / 10,
      playoffOdds: Math.round((team.playoffCount / numSimulations) * 1000) / 10,
      positions: team.positionCounts.map((count, index) => ({
        position: index + 1,
        probability: Math.round((count / numSimulations) * 1000) / 10
      }))
    };
  });
  
  // Sort by playoff odds
  results.sort((a, b) => b.playoffOdds - a.playoffOdds);
  
  return results;
}

// =========================
// Enhanced Auto-refresh system - Multi-League Version
// =========================
let autoRefreshInterval = null;
let isRefreshing = false;
let lastRefreshAttempt = 0;
let consecutiveFailures = 0;
const MAX_CONSECUTIVE_FAILURES = 3;

// Determine refresh interval based on time of year
// 2026-09-07: bumped from 3hr/12hr to 30min/3hr now that a single cycle
// pulls far less ESPN data than it used to (see effectiveMaxSp in
// buildOfficialReport, and the skip-if-already-captured check in the
// weekly-snapshot loop above) - both of those savings scale with how often
// this runs, so a more aggressive cadence costs much less than it would
// have before those fixes. Recalculated fresh every cycle (see
// startAutoRefresh below), so this takes effect immediately, no redeploy
// needed if it's tuned again later.
function getSeasonAwareInterval() {
  const month = new Date().getMonth(); // 0-11

// September - January: In-season (more frequent)
  if (month >= 8 || month <= 0) {
    return 30 * 60 * 1000; // 30 minutes during season
  }

// February - August: Off-season (less frequent)
  return 3 * 60 * 60 * 1000; // 3 hours off-season
}

// 2026-09-07: this used to be calculated ONCE here, when the server process
// starts, then reused for the entire lifetime of that process (see the old
// setInterval(runCycle, BASE_REFRESH_INTERVAL) below). That was fine when
// the server restarted often (Render spinning it down and back up), since
// each restart re-ran this and picked up the current month - but now that
// the keep-alive ping (see .github/workflows/keep-alive.yml) keeps the
// server running for weeks or months at a stretch, a server that happened
// to start in-season could keep refreshing every 3 hours straight through
// the off-season, or vice versa, until the next actual deploy. Removed the
// one-time constant - startAutoRefresh() below now calls
// getSeasonAwareInterval() fresh every single cycle instead, so it adjusts
// itself automatically the moment the calendar crosses the
// September/February boundaries, no redeploy required.


// Define which leagues the auto-refresh cycle pulls from ESPN in the
// background. Sculpin is inactive for the season (2026-08-25, same change
// as hiding its league selector/Switch League button in App.jsx) - there's
// no reason to keep pulling its ESPN data automatically every few hours.
// Its entry is commented out, not deleted, so re-enabling it later (if
// Sculpin comes back) is just a matter of uncommenting this one line.
const LEAGUES_TO_REFRESH = [
  { id: 'blitzzz', espnId: '226912' },
  // { id: 'sculpin', espnId: '58645' },
];

// Enhanced logging
function logRefresh(message, level = 'info') {
  const timestamp = new Date().toISOString();
  const prefix = `[AUTO-REFRESH] ${timestamp}`;
  
  if (level === 'error') {
    console.error(`${prefix} - ERROR: ${message}`);
  } else {
    console.log(`${prefix} - ${message}`);
  }
}

async function runAutoRefreshForLeague(leagueConfig) {
  const startTime = Date.now();
  logRefresh(`Starting refresh for league: ${leagueConfig.id}`);
  
  try {
    // Add connection test first
    if (DATABASE_URL) {
      try {
        const client = await pool.connect();
        await client.query('SELECT 1');
        client.release();
      } catch (dbError) {
        throw new Error(`Database connection failed: ${dbError.message}`);
      }
    }

    const displaySetting = await readJson("current_display_season.json", { season: "2025" });
    const seasonId = displaySetting.season;
    
    if (!leagueConfig.espnId || !seasonId) {
      throw new Error(`Missing ESPN ID (${leagueConfig.espnId}) or season (${seasonId}) for ${leagueConfig.id}`);
    }

    logRefresh(`Refreshing data for league ${leagueConfig.id}, season ${seasonId}`);

    // === ADD: Import Teams First ===
    logRefresh(`Importing teams for ${leagueConfig.id}...`);
    try {
      // Fetch team and roster data
      const [teamJson, rosJson, setJson] = await Promise.all([
        espnFetch({ leagueId: leagueConfig.espnId, seasonId, view: "mTeam", req: { headers: {} }, requireCookie: true }),
        espnFetch({ leagueId: leagueConfig.espnId, seasonId, view: "mRoster", req: { headers: {} }, requireCookie: true }),
        espnFetch({ leagueId: leagueConfig.espnId, seasonId, view: "mSettings", req: { headers: {} }, requireCookie: true }),
      ]);

      // 2026-08-25: piggyback on this already-fetched mSettings response to
      // keep the week-anchor cache warm (see effectiveWeek1Start above) -
      // this cycle runs every few hours, so it's a good place to keep the
      // "what week is it" answer fresh without any extra ESPN requests.
      const refreshCurrentMatchupPeriod = setJson?.status?.currentMatchupPeriod;
      const refreshScoringPeriodId = setJson?.scoringPeriodId;
      // Same pre-season gate as buildOfficialReport above - don't anchor
      // until the season has actually started (scoringPeriodId > 0).
      if (typeof refreshCurrentMatchupPeriod === "number" && refreshCurrentMatchupPeriod > 0 && refreshScoringPeriodId > 0) {
        const isTuesdayPT = toPT(new Date()).getDay() === 2;
        __serverWeekAnchor[seasonId] = {
          week: isTuesdayPT ? refreshCurrentMatchupPeriod - 1 : refreshCurrentMatchupPeriod,
          start: startOfLeagueWeek(new Date()),
        };
      }

      const teams = teamJson?.teams || [];
      if (teams.length > 0) {
        const names = [...new Set(teams.map(t => teamName(t)))];
        const teamsById = Object.fromEntries(teams.map(t => [t.id, teamName(t)]));
        const slotMap = slotIdToName(setJson?.settings?.rosterSettings?.lineupSlotCounts || {});
        
        // Build roster data
        const rosterData = (rosJson?.teams || []).map(t => {
          const entries = (t.roster?.entries || []).map(e => {
  const p = e.playerPoolEntry?.player;
  const fullName = p?.fullName || "Player";
  const slot = slotMap[e.lineupSlotId] || "—";
  
// ADD THE CONSOLE.LOG HERE:

 let position = "";
const slotId = e.lineupSlotId;

if (slotId === 20 || slotId === 21) { // Bench or IR (2026-09-24: leagues added
  // an IR slot this season - IR players need the same "figure out their real
  // position from eligibleSlots" treatment bench players already got, or
  // they'd show up with no position tag)
  const eligible = p?.eligibleSlots || [];
  
  // RB check FIRST (slot 2)
  if (eligible.includes(2)) {
    position = "RB";
  }
  // Then check for pure TE (has slot 6 but NOT slots 3 or 4)
  else if (eligible.includes(6) && !eligible.includes(3) && !eligible.includes(4)) {
    position = "TE";
  }
  // WR check
  else if (eligible.includes(3) || eligible.includes(4)) {
    position = "WR";
  }
  // QB check
  else if (eligible.includes(0)) {
    position = "QB";
  }
  // D/ST check
  else if (eligible.includes(16)) {
    position = "D/ST";
  }
  // K check
  else if (eligible.includes(17)) {
    position = "K";
  }
  // Fallback
  else if (p?.defaultPositionId) {
    position = posIdToName(p.defaultPositionId);
  }
} else {
  position = slot;
}
  
  return { 
    name: fullName.replace(/\s*\([^)]*\)\s*/g, '').trim(), 
    slot, 
    position
  };
});

          // Sort starters, bench, and IR.
          // 2026-09-24: IR players used to fall through the cracks here -
          // this only ever split entries into "starters" (everything not
          // Bench) and "bench" (slot === "Bench"), so an IR-slot player
          // was neither a recognized starter position (starterOrderWithCounts
          // below has no "IR" entry, so it never got pulled into
          // sortedStarters) nor counted as bench - it just vanished from
          // the roster entirely. IR is now split out into its own group
          // and appended after the bench, the same way bench players are.
          const starters = entries.filter(e => e.slot !== "Bench" && e.slot !== "IR");
          const bench = entries.filter(e => e.slot === "Bench");
          const ir = entries.filter(e => e.slot === "IR");
          
          const starterOrderWithCounts = [
            { pos: "QB", max: 1 },
            { pos: "RB", max: 2 }, 
            { pos: "RB/WR", max: 1 },
            { pos: "WR", max: 2 },
            { pos: "TE", max: 1 },
            { pos: "FLEX", max: 1 },
            { pos: "D/ST", max: 1 },
            { pos: "K", max: 1 }
          ];

          const sortedStarters = [];
          starterOrderWithCounts.forEach(({ pos, max }) => {
            const playersInPosition = starters.filter(p => p.slot === pos);
            for (let i = 0; i < max; i++) {
              if (playersInPosition[i]) {
                sortedStarters.push(playersInPosition[i]);
              }
            }
          });

          const sortedBench = bench
            .sort((a, b) => a.name.localeCompare(b.name))
            .map(p => ({
              name: p.position ? `${p.name} (${p.position})` : p.name,
              slot: p.slot
            }));

          const sortedIr = ir
            .sort((a, b) => a.name.localeCompare(b.name))
            .map(p => ({
              name: p.position ? `${p.name} (${p.position})` : p.name,
              slot: p.slot
            }));

          const finalEntries = [
            ...sortedStarters.map(p => ({ name: p.name, slot: p.slot })),
            ...sortedBench,
            ...sortedIr
          ];
          
          return { 
            teamName: teamsById[t.id] || `Team ${t.id}`, 
            entries: finalEntries 
          };
        });
        
        // Save rosters to database/file
        const data = await getLeagueData(leagueConfig.id);
        data.members = names.map(name => {
          const existing = data.members?.find(m => m.name === name);
          return existing || { id: nid(), name };
        });
        
        data.rosters = data.rosters || {};
        data.rosters[seasonId] = {
          rosterData,
          lastUpdated: new Date().toISOString()
        };
        
        await saveLeagueData(data, leagueConfig.id);
        logRefresh(`Imported ${names.length} teams with rosters for ${leagueConfig.id}`);
      }
    } catch (importError) {
      logRefresh(`Failed to import teams for ${leagueConfig.id}: ${importError.message}`, 'error');
      // Don't throw - continue with report update even if import fails
    }

    // Create a race condition with timeout
    const timeoutPromise = new Promise((_, reject) => 
      setTimeout(() => reject(new Error('Refresh timeout after 4 minutes')), 240000)
    );

    const refreshPromise = buildOfficialReport({ 
      leagueId: leagueConfig.espnId, 
      seasonId, 
      req: { headers: {} }
    });

    const report = await Promise.race([refreshPromise, timeoutPromise]);
    
// Capture weekly snapshots for completed weeks
const now = new Date();
const currentWeekNum = leagueWeekOf(now, seasonId).week || 0;

// 2026-09-07: this used to unconditionally re-fetch EVERY week from 1
// through the current week from ESPN on every single refresh cycle - so by
// midseason, a routine 3-hour refresh would re-pull full matchup/boxscore/
// roster data for a dozen-plus already-finished weeks that can never change
// again, every single time, forever. Only the current (still in-progress,
// still-updating) week actually needs a fresh ESPN pull each cycle - once a
// past week is captured, it's done. Skip re-fetching any past week that
// already has a stored snapshot; still fetch the current week every cycle
// (its scores are still live), and still fetch any past week that's somehow
// missing one (e.g. the very first refresh after a gap, or a week that
// failed to capture last time).
for (let week = 1; week <= currentWeekNum; week++) {
  try {
    if (week < currentWeekNum) {
      const existing = await getWeeklySnapshot(leagueConfig.espnId, seasonId, week);
      // 2026-09-22: found via the Trophy Case cache diagnostics - this used
      // to skip re-fetching a past week just because SOME snapshot object
      // existed for it, with no check that the snapshot actually has real
      // data in it. A week whose very first capture happened to run before
      // its games were played (e.g. right after a fresh deploy, or a gap
      // in the refresh cycle) gets saved with every score sitting at 0-0
      // and every matchup UNDECIDED - and then, because "existing" was
      // truthy, it got skipped forever afterward and never fixed itself,
      // even though the real scores had long since finished on ESPN. Now
      // only skips when the stored snapshot is actually complete; an
      // early/partial capture keeps getting retried every cycle until it
      // succeeds, same as a week that's missing a snapshot entirely.
      const existingIsComplete = isWeeklySnapshotComplete(existing, week);
      if (existing && existingIsComplete) {
        logRefresh(`Week ${week} snapshot for ${leagueConfig.id} already captured - skipping re-fetch`);
        continue;
      }
      if (existing && !existingIsComplete) {
        logRefresh(`Week ${week} snapshot for ${leagueConfig.id} exists but looks incomplete (0-0/undecided) - re-fetching`);
      }
    }
    await captureWeeklySnapshot({
      leagueId: leagueConfig.espnId,
      seasonId,
      weekNumber: week,
      req: { headers: {} }
    });
    logRefresh(`Captured Week ${week} snapshot for ${leagueConfig.id}`);
  } catch (snapErr) {
    logRefresh(`Failed to capture Week ${week} snapshot: ${snapErr.message}`, 'error');
  }
}

// Trophy Case cache: only actually does real work when a new week's
// worth of games just finished (see refreshTrophyCaseCacheIfNeeded above) -
// most cycles this is a fast no-op.
try {
  const tcResult = await refreshTrophyCaseCacheIfNeeded(leagueConfig.espnId, seasonId, currentWeekNum);
  if (tcResult.recomputed) {
    logRefresh(`Trophy Case cache rebuilt for ${leagueConfig.id} through week ${tcResult.throughWeek}`);
  }
} catch (tcErr) {
  logRefresh(`Trophy Case cache refresh failed for ${leagueConfig.id}: ${tcErr.message}`, 'error');
}

// Power Rankings / Playoff Odds / Strength of Schedule cache: same
// only-when-needed pattern as Trophy Case above.
try {
  const prResult = await refreshPowerRankingsCacheIfNeeded(leagueConfig.espnId, seasonId, currentWeekNum);
  if (prResult.recomputed) {
    logRefresh(`Power Rankings cache rebuilt for ${leagueConfig.id} through week ${prResult.throughWeek}`);
  }
} catch (prErr) {
  logRefresh(`Power Rankings cache refresh failed for ${leagueConfig.id}: ${prErr.message}`, 'error');
}

    if (report && report.totalsRows && report.totalsRows.length > 0) {
      const snapshot = { seasonId, leagueId: leagueConfig.espnId, ...report };
      
      // Save to database with retry logic
      if (DATABASE_URL) {
        let saveSuccess = false;
        for (let attempt = 1; attempt <= 3; attempt++) {
          try {
            const client = await pool.connect();
            await client.query(`
              INSERT INTO reports (season_id, report_data, updated_at) 
              VALUES ($1, $2, CURRENT_TIMESTAMP)
              ON CONFLICT (season_id) DO UPDATE SET 
              report_data = $2, updated_at = CURRENT_TIMESTAMP
            `, [`${leagueConfig.id}_${seasonId}`, JSON.stringify(snapshot)]);
            client.release();
            saveSuccess = true;
            break;
          } catch (dbError) {
            logRefresh(`Database save attempt ${attempt} failed for ${leagueConfig.id}: ${dbError.message}`, 'error');
            if (attempt === 3) throw dbError;
            await new Promise(resolve => setTimeout(resolve, 1000 * attempt));
          }
        }
        
        if (!saveSuccess) {
          throw new Error('Failed to save to database after 3 attempts');
        }
      }
      
      // Always save to file as backup
      try {
        await writeJson(`report_${leagueConfig.id}_${seasonId}.json`, snapshot);
      } catch (fileError) {
        logRefresh(`File save failed for ${leagueConfig.id}: ${fileError.message}`, 'error');
      }
      
      const elapsed = Date.now() - startTime;
      logRefresh(`Successfully updated ${leagueConfig.id} (${elapsed}ms) - ${report.totalsRows.length} teams, ${report.rawMoves?.length || 0} transactions`);
      
      consecutiveFailures = 0;
      return true;
    } else {
      throw new Error('Report generated but contained no data');
    }

  } catch (error) {
    const elapsed = Date.now() - startTime;
    logRefresh(`Failed for league ${leagueConfig.id} after ${elapsed}ms: ${error.message}`, 'error');
    consecutiveFailures++;
    return false;
  }
}

async function runAutoRefresh() {
  // Add time-of-day check here
  const hour = new Date().getHours();
  if (hour < 6 || hour >= 24) {
    logRefresh('Skipping refresh - outside active hours (6 AM - midnight)');
    return;
  }

  if (isRefreshing) {
    logRefresh('Refresh already in progress, skipping this cycle');
    return;
  }

  const now = Date.now();
  if (now - lastRefreshAttempt < 60000) { // Prevent too frequent attempts
    logRefresh('Last refresh attempt was less than 1 minute ago, skipping');
    return;
  }

  isRefreshing = true;
  lastRefreshAttempt = now;
  
  logRefresh('Starting background refresh cycle for all leagues...');
  
  let successCount = 0;
  let failureCount = 0;
  
  // Refresh each league sequentially to avoid overwhelming ESPN API
  for (const leagueConfig of LEAGUES_TO_REFRESH) {
    const success = await runAutoRefreshForLeague(leagueConfig);
    
    if (success) {
      successCount++;
    } else {
      failureCount++;
    }
    
    // Wait between leagues only if not the last one
    if (LEAGUES_TO_REFRESH.indexOf(leagueConfig) < LEAGUES_TO_REFRESH.length - 1) {
      logRefresh('Waiting 45 seconds before next league...');
      await new Promise(resolve => setTimeout(resolve, 45000));
    }
  }
  
  const totalElapsed = Date.now() - now;
  logRefresh(`Refresh cycle completed: ${successCount} successes, ${failureCount} failures (${totalElapsed}ms total)`);
  
  isRefreshing = false;
}

// Start auto-refresh cycle with enhanced error handling
function startAutoRefresh() {
  if (autoRefreshInterval) {
    clearTimeout(autoRefreshInterval);
    logRefresh('Cleared existing refresh timer');
  }

  logRefresh('Starting auto-refresh cycle (season-aware interval, recalculated fresh every cycle)');

  const runCycle = async () => {
    try {
      await runAutoRefresh();
    } catch (error) {
      logRefresh(`Cycle failed with unhandled error: ${error.message}`, 'error');
      consecutiveFailures++;
    } finally {
      // 2026-09-07: this used to run on a fixed setInterval tick, so the
      // 3-hour-in-season / 12-hour-off-season choice was locked in once at
      // server startup and never revisited for the life of that process -
      // fine when Render restarted the process often, but the keep-alive
      // ping can now keep it running for months straight, so a process that
      // happened to start in-season could keep refreshing every 3 hours
      // clear through the off-season (or vice versa) until the next deploy.
      // Recomputing getSeasonAwareInterval() here, fresh before scheduling
      // each next run, means it adjusts itself the moment the calendar
      // crosses the September/February boundary - no redeploy needed. This
      // also makes the "back off after repeated failures" doubling below
      // actually take effect for the first time - it used to just compute a
      // number and never use it, since the old fixed setInterval couldn't
      // change its own tick rate once started.
      let nextInterval = getSeasonAwareInterval();
      if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
        nextInterval *= 2;
        logRefresh(`Increasing refresh interval to ${nextInterval / 60000} minutes due to consecutive failures`);
      }
      autoRefreshInterval = setTimeout(runCycle, nextInterval);
    }
  };

  // Run first cycle after 2 minutes instead of immediately; runCycle's own
  // finally-block above takes over scheduling every cycle after this one.
  autoRefreshInterval = setTimeout(() => {
    logRefresh('Running initial refresh cycle');
    runCycle();
  }, 120000);

  // Enhanced process handlers
  const handleExit = (signal) => {
    logRefresh(`Received ${signal}, cleaning up auto-refresh`);
    if (autoRefreshInterval) {
      clearTimeout(autoRefreshInterval);
      autoRefreshInterval = null;
    }
    if (signal !== 'SIGTERM') {
      process.exit(0);
    }
  };

  process.removeAllListeners('SIGINT');
  process.removeAllListeners('SIGTERM');
  process.removeAllListeners('uncaughtException');
  process.removeAllListeners('unhandledRejection');

  process.on('SIGINT', () => handleExit('SIGINT'));
  process.on('SIGTERM', () => handleExit('SIGTERM'));
  
  process.on('uncaughtException', (error) => {
    logRefresh(`Uncaught exception: ${error.message}`, 'error');
    logRefresh(`Stack: ${error.stack}`, 'error');
    // Don't restart immediately on uncaught exceptions
    setTimeout(() => {
      if (!autoRefreshInterval) {
        logRefresh('Restarting auto-refresh after uncaught exception');
        startAutoRefresh();
      }
    }, 30000);
  });

  process.on('unhandledRejection', (reason, promise) => {
    logRefresh(`Unhandled rejection: ${reason}`, 'error');
    // Log but don't restart - these are usually recoverable
  });
}

// Enhanced status endpoint
app.get("/api/auto-refresh/status", (req, res) => {
  res.json({
    status: "running",
    interval: autoRefreshInterval ? "active" : "inactive",
    timestamp: new Date().toISOString(),
    nextRun: `Every ${getSeasonAwareInterval() / (60 * 1000)} minutes`,  // Recalculated live, not fixed at server startup
    isRefreshing: isRefreshing,
    lastRefreshAttempt: lastRefreshAttempt ? new Date(lastRefreshAttempt).toISOString() : null,
    consecutiveFailures: consecutiveFailures,
    leagues: LEAGUES_TO_REFRESH.length
  });
});

// =========================
// Weekly Challenge Text Announcements (2026-09-17)
// Powers the automated Tuesday-morning group text: who won this week's
// challenge, and what next week's challenge is. Tasker hits these two GET
// routes and gets back ready-to-send plain text - no manual typing, no
// manual lookup.
//
// Ported from the same WEEKLY_CHALLENGES list and winner-detection logic
// in src/App.jsx (WeeklyView / determineWeeklyWinner and friends), but
// running here with requireCookie:true via the existing espnFetch() - so,
// as a side benefit, this doesn't have the same "unauthenticated ESPN
// fetch" issue flagged as a known open item for determineWeeklyWinner()
// in the project notes (2026-08-25).
//
// NOTE: WEEKLY_CHALLENGES below is a duplicate of the one in App.jsx - if
// the challenge order/names/wording ever changes, update BOTH copies.
// =========================

const WEEKLY_CHALLENGES = [
  { week: 1, title: "Hot Start", text: "Highest overall team score (starters)" },
  { week: 2, title: "MVP", text: "Highest scoring individual player, team defense included. (starters)" },
  { week: 3, title: "Bulls-Eye", text: "Team closest to their projected point total" },
  { week: 4, title: "Highest Scoring WR/RB", text: "Highest Scoring WR/RB (in starting lineup)" },
  { week: 5, title: "Photo Finish", text: "Team with closest margin of victory" },
  { week: 6, title: "Highest Scoring TE", text: "Highest Scoring TE (in starting lineup)" },
  { week: 7, title: "Biggest Blow out", text: "Largest margin of victory" },
  { week: 8, title: "Best Loser", text: "Highest scoring losing team" },
  { week: 9, title: "Highest Scoring D/ST", text: "Highest Scoring D/ST (in starting lineup)" },
  { week: 10, title: "Over-Achiever", text: "Team with most points over their weekly projection" },
  { week: 11, title: "Dirty 30", text: "Team with the starting player closest to 30 points (under OR over)" },
  { week: 12, title: "Bench Warmer", text: "Team with highest scoring bench player" },
  { week: 13, title: "Hero to Zero", text: "Biggest NEGATIVE team points differential from the prior week to this week" },
];

function wtGetPositionName(positionId) {
  const positions = { 0:"QB",1:"TQB",2:"RB",3:"RB/WR",4:"WR",5:"WR/TE",6:"TE",7:"OP",16:"D/ST",17:"K",20:"Bench" };
  return positions[positionId] || "Unknown";
}

async function wtGetTeamNames(leagueId, seasonId, req) {
  const teamData = await espnFetch({ leagueId, seasonId, view: "mTeam", req, requireCookie: true });
  const teamNames = {};
  (teamData.teams || []).forEach(team => {
    teamNames[team.id] = (team.location && team.nickname)
      ? `${team.location} ${team.nickname}`
      : (team.name || team.abbrev || `Team ${team.id}`);
  });
  return teamNames;
}

const wtIsBenchSlot = (slotId) => slotId === 20 || slotId === 21;

function wtProjectedForWeek(playerObj, week) {
  const stats = playerObj?.stats;
  if (!Array.isArray(stats)) return 0;
  const row = stats.find(s => s?.scoringPeriodId === week && s?.statSourceId === 1 && s?.statSplitTypeId === 1);
  return Number(row?.appliedTotal ?? 0);
}

function wtTeamProjection(teamSideObj, week) {
  const teamLevel = teamSideObj?.totalProjectedPointsLive ?? teamSideObj?.totalProjectedPoints ?? null;
  if (teamLevel != null && isFinite(teamLevel)) return Number(teamLevel);
  const entries = teamSideObj?.rosterForCurrentScoringPeriod?.entries || teamSideObj?.roster?.entries || [];
  let sum = 0;
  for (const e of entries) {
    if (wtIsBenchSlot(e?.lineupSlotId)) continue;
    sum += wtProjectedForWeek(e?.playerPoolEntry?.player, week);
  }
  return sum;
}

// Week 1: Hot Start - highest overall team score (starters)
function wtHighestScoringTeam(matchupData, teamNames, weekNumber) {
  let highestScore = 0, winningTeam = null;
  (matchupData.schedule || []).forEach(matchup => {
    if (matchup.matchupPeriodId !== weekNumber) return;
    const homeScore = matchup.home?.totalPoints || 0;
    const awayScore = matchup.away?.totalPoints || 0;
    if (homeScore > highestScore) { highestScore = homeScore; winningTeam = matchup.home.teamId; }
    if (awayScore > highestScore) { highestScore = awayScore; winningTeam = matchup.away.teamId; }
  });
  if (!winningTeam) return null;
  return { teamName: teamNames[winningTeam] || `Team ${winningTeam}`, details: `Scored ${highestScore.toFixed(1)} points` };
}

// Photo Finish - closest margin of victory
function wtClosestMargin(matchupData, teamNames, weekNumber) {
  let closestMargin = Infinity, winningTeam = null;
  (matchupData.schedule || []).forEach(matchup => {
    if (matchup.matchupPeriodId !== weekNumber) return;
    const homeScore = matchup.home?.totalPoints || 0;
    const awayScore = matchup.away?.totalPoints || 0;
    const margin = Math.abs(homeScore - awayScore);
    if (margin < closestMargin && margin > 0) {
      closestMargin = margin;
      winningTeam = homeScore > awayScore ? matchup.home.teamId : matchup.away.teamId;
    }
  });
  if (!winningTeam) return null;
  return { teamName: teamNames[winningTeam] || `Team ${winningTeam}`, details: `Won by ${closestMargin.toFixed(1)} points` };
}

// Biggest Blow Out - largest margin of victory
function wtLargestMargin(matchupData, teamNames, weekNumber) {
  let largestMargin = 0, winningTeam = null;
  (matchupData.schedule || []).forEach(matchup => {
    if (matchup.matchupPeriodId !== weekNumber) return;
    const homeScore = matchup.home?.totalPoints || 0;
    const awayScore = matchup.away?.totalPoints || 0;
    const margin = Math.abs(homeScore - awayScore);
    if (margin > largestMargin) {
      largestMargin = margin;
      winningTeam = homeScore > awayScore ? matchup.home.teamId : matchup.away.teamId;
    }
  });
  if (!winningTeam) return null;
  return { teamName: teamNames[winningTeam] || `Team ${winningTeam}`, details: `Won by ${largestMargin.toFixed(1)} points` };
}

// Best Loser - highest scoring losing team
function wtBestLoser(matchupData, teamNames, weekNumber) {
  let highestLosingScore = 0, winningTeam = null;
  (matchupData.schedule || []).forEach(matchup => {
    if (matchup.matchupPeriodId !== weekNumber) return;
    const homeScore = matchup.home?.totalPoints || 0;
    const awayScore = matchup.away?.totalPoints || 0;
    if (homeScore < awayScore && homeScore > highestLosingScore) { highestLosingScore = homeScore; winningTeam = matchup.home.teamId; }
    else if (awayScore < homeScore && awayScore > highestLosingScore) { highestLosingScore = awayScore; winningTeam = matchup.away.teamId; }
  });
  if (!winningTeam) return null;
  return { teamName: teamNames[winningTeam] || `Team ${winningTeam}`, details: `Scored ${highestLosingScore.toFixed(1)} points in a loss` };
}

// MVP - highest scoring individual player (starters, D/ST included)
function wtMVP(boxscoreData, teamNames, weekNumber) {
  let highestScore = 0, winningTeam = null, playerName = "", position = "";
  (boxscoreData.schedule || []).forEach(matchup => {
    [matchup.home, matchup.away].forEach(team => {
      (team?.rosterForCurrentScoringPeriod?.entries || []).forEach(entry => {
        if (entry.lineupSlotId === 20) return; // exclude bench
        const player = entry.playerPoolEntry?.player;
        const weekStats = (player?.stats || []).find(s => s.scoringPeriodId === weekNumber && s.statSourceId === 0 && s.statSplitTypeId === 1);
        if (weekStats?.appliedTotal && weekStats.appliedTotal > highestScore) {
          highestScore = weekStats.appliedTotal;
          winningTeam = team.teamId;
          playerName = player.fullName || "Unknown Player";
          position = wtGetPositionName(player.defaultPositionId);
        }
      });
    });
  });
  if (!winningTeam) return null;
  return { teamName: teamNames[winningTeam] || `Team ${winningTeam}`, details: `${playerName} (${position}) scored ${highestScore.toFixed(1)} points` };
}

// Highest Scoring WR/RB
function wtHighestWRRB(boxscoreData, teamNames, weekNumber) {
  let highestScore = 0, winningTeam = null, playerName = "", position = "";
  (boxscoreData.schedule || []).forEach(matchup => {
    [matchup.home, matchup.away].forEach(team => {
      (team?.rosterForCurrentScoringPeriod?.entries || []).forEach(entry => {
        if (entry.lineupSlotId === 20) return;
        const player = entry.playerPoolEntry?.player;
        const playerPos = player?.defaultPositionId;
        if (playerPos !== 2 && playerPos !== 4) return;
        const weekStats = (player?.stats || []).find(s => s.scoringPeriodId === weekNumber);
        if (weekStats?.appliedTotal && weekStats.appliedTotal > highestScore) {
          highestScore = weekStats.appliedTotal;
          winningTeam = team.teamId;
          playerName = player.fullName || "Unknown Player";
          position = wtGetPositionName(playerPos);
        }
      });
    });
  });
  if (!winningTeam) return null;
  return { teamName: teamNames[winningTeam] || `Team ${winningTeam}`, details: `${playerName} (${position}) scored ${highestScore.toFixed(1)} points` };
}

// Highest Scoring TE
function wtHighestTE(boxscoreData, teamNames, weekNumber) {
  let highestScore = 0, winningTeam = null, playerName = "";
  (boxscoreData.schedule || []).forEach(matchup => {
    [matchup.home, matchup.away].forEach(team => {
      (team?.rosterForCurrentScoringPeriod?.entries || []).forEach(entry => {
        if (entry.lineupSlotId !== 6) return;
        const player = entry.playerPoolEntry?.player;
        const weekStats = (player?.stats || []).find(s => s.scoringPeriodId === weekNumber && s.statSourceId === 0 && s.statSplitTypeId === 1);
        if (weekStats?.appliedTotal && weekStats.appliedTotal > highestScore) {
          highestScore = weekStats.appliedTotal;
          winningTeam = team.teamId;
          playerName = player.fullName || "Unknown Player";
        }
      });
    });
  });
  if (!winningTeam) return null;
  return { teamName: teamNames[winningTeam] || `Team ${winningTeam}`, details: `${playerName} (TE) scored ${highestScore.toFixed(1)} points` };
}

// Highest Scoring D/ST
function wtHighestDST(boxscoreData, teamNames, weekNumber) {
  let highestScore = 0, winningTeam = null, defenseTeam = "";
  (boxscoreData.schedule || []).forEach(matchup => {
    [matchup.home, matchup.away].forEach(team => {
      (team?.rosterForCurrentScoringPeriod?.entries || []).forEach(entry => {
        if (entry.lineupSlotId === 20) return;
        const player = entry.playerPoolEntry?.player;
        if (player?.defaultPositionId !== 16) return;
        const weekStats = (player?.stats || []).find(s => s.scoringPeriodId === weekNumber && s.statSourceId === 0 && s.statSplitTypeId === 1);
        if (weekStats?.appliedTotal && weekStats.appliedTotal > highestScore) {
          highestScore = weekStats.appliedTotal;
          winningTeam = team.teamId;
          defenseTeam = player.fullName || "Unknown Defense";
        }
      });
    });
  });
  if (!winningTeam) return null;
  return { teamName: teamNames[winningTeam] || `Team ${winningTeam}`, details: `${defenseTeam} scored ${highestScore.toFixed(1)} points` };
}

// Dirty 30 - starting player closest to 30 points
function wtDirty30(boxscoreData, teamNames, weekNumber) {
  let closestTo30 = Infinity, winningTeam = null, playerName = "", playerScore = 0;
  (boxscoreData.schedule || []).forEach(matchup => {
    [matchup.home, matchup.away].forEach(team => {
      (team?.rosterForCurrentScoringPeriod?.entries || []).forEach(entry => {
        if (entry.lineupSlotId === 20) return;
        const player = entry.playerPoolEntry?.player;
        const weekStats = (player?.stats || []).find(s => s.scoringPeriodId === weekNumber);
        if (!weekStats?.appliedTotal) return;
        const diff = Math.abs(weekStats.appliedTotal - 30);
        if (diff < closestTo30) {
          closestTo30 = diff;
          winningTeam = team.teamId;
          playerName = player.fullName || "Unknown Player";
          playerScore = weekStats.appliedTotal;
        }
      });
    });
  });
  if (!winningTeam) return null;
  return { teamName: teamNames[winningTeam] || `Team ${winningTeam}`, details: `${playerName} scored ${playerScore.toFixed(1)} points (${closestTo30.toFixed(1)} from 30)` };
}

// Bench Warmer - highest scoring bench player
function wtBenchWarmer(boxscoreData, teamNames, weekNumber) {
  let highestScore = 0, winningTeam = null, playerName = "", position = "";
  (boxscoreData.schedule || []).forEach(matchup => {
    [matchup.home, matchup.away].forEach(team => {
      (team?.rosterForCurrentScoringPeriod?.entries || []).forEach(entry => {
        if (entry.lineupSlotId !== 20) return;
        const player = entry.playerPoolEntry?.player;
        const weekStats = (player?.stats || []).find(s => s.scoringPeriodId === weekNumber);
        if (weekStats?.appliedTotal && weekStats.appliedTotal > highestScore) {
          highestScore = weekStats.appliedTotal;
          winningTeam = team.teamId;
          playerName = player.fullName || "Unknown Player";
          position = wtGetPositionName(player.defaultPositionId);
        }
      });
    });
  });
  if (!winningTeam) return null;
  return { teamName: teamNames[winningTeam] || `Team ${winningTeam}`, details: `${playerName} (${position}) scored ${highestScore.toFixed(1)} points on bench` };
}

// Hero to Zero - biggest point DROP from the prior week to this week
function wtHeroToZero(matchupData, teamNames, weekNumber) {
  const prevWeekNumber = weekNumber - 1;
  const prevWeekScores = {};
  (matchupData.schedule || []).forEach(matchup => {
    if (matchup.matchupPeriodId !== prevWeekNumber) return;
    if (matchup.home?.teamId) prevWeekScores[matchup.home.teamId] = matchup.home.totalPoints || 0;
    if (matchup.away?.teamId) prevWeekScores[matchup.away.teamId] = matchup.away.totalPoints || 0;
  });

  let biggestDrop = 0, winningTeam = null, prevScore = 0, thisScore = 0;
  (matchupData.schedule || []).forEach(matchup => {
    if (matchup.matchupPeriodId !== weekNumber) return;
    [matchup.home, matchup.away].forEach(team => {
      const teamId = team.teamId;
      const thisWeekScore = team.totalPoints || 0;
      const prevWeekScore = prevWeekScores[teamId] || 0;
      if (thisWeekScore < prevWeekScore) {
        const drop = prevWeekScore - thisWeekScore;
        if (drop > biggestDrop) { biggestDrop = drop; winningTeam = teamId; prevScore = prevWeekScore; thisScore = thisWeekScore; }
      }
    });
  });
  if (!winningTeam) return null;
  return { teamName: teamNames[winningTeam] || `Team ${winningTeam}`, details: `Dropped ${biggestDrop.toFixed(1)} points (${prevScore.toFixed(1)} to ${thisScore.toFixed(1)})` };
}

// Over-Achiever - biggest positive difference from projection
async function wtOverachiever(weekNumber, leagueId, seasonId, req, teamNames) {
  const data = await espnFetch({ leagueId, seasonId, view: ["mMatchup", "mBoxscore"], scoringPeriodId: weekNumber, req, requireCookie: true });
  let best = { team: "", delta: -Infinity, actual: 0, proj: 0 };
  (data.schedule || []).forEach(matchup => {
    if (matchup.matchupPeriodId !== weekNumber) return;
    [matchup.home, matchup.away].forEach(team => {
      if (!team) return;
      const actual = team.totalPoints || 0;
      const proj = wtTeamProjection(team, weekNumber);
      const delta = actual - proj;
      if (delta > best.delta) best = { team: teamNames[team.teamId] || `Team ${team.teamId}`, delta, actual, proj };
    });
  });
  if (!best.team) return null;
  return { teamName: best.team, details: `Outperformed projection by ${best.delta.toFixed(2)} points (${best.actual.toFixed(2)} vs ${best.proj.toFixed(2)})` };
}

// Bulls-Eye - closest to projected point total
async function wtBullseye(weekNumber, leagueId, seasonId, req, teamNames) {
  const data = await espnFetch({ leagueId, seasonId, view: ["mMatchup", "mBoxscore"], scoringPeriodId: weekNumber, req, requireCookie: true });
  let best = { team: "", diff: Infinity, actual: 0, proj: 0 };
  (data.schedule || []).forEach(matchup => {
    if (matchup.matchupPeriodId !== weekNumber) return;
    [matchup.home, matchup.away].forEach(team => {
      if (!team) return;
      const actual = team.totalPoints || 0;
      const proj = wtTeamProjection(team, weekNumber);
      const diff = Math.abs(actual - proj);
      if (diff < best.diff) best = { team: teamNames[team.teamId] || `Team ${team.teamId}`, diff, actual, proj };
    });
  });
  if (!best.team) return null;
  return { teamName: best.team, details: `Scored ${best.actual.toFixed(2)} points (${best.diff.toFixed(2)} from projection of ${best.proj.toFixed(2)})` };
}

async function wtDetermineWeeklyWinner(weekNumber, leagueId, seasonId, req) {
  const teamNames = await wtGetTeamNames(leagueId, seasonId, req);

  if (weekNumber === 3) return await wtBullseye(weekNumber, leagueId, seasonId, req, teamNames);
  if (weekNumber === 10) return await wtOverachiever(weekNumber, leagueId, seasonId, req, teamNames);

  const matchupData = await espnFetch({ leagueId, seasonId, view: "mMatchup", req, requireCookie: true });

  switch (weekNumber) {
    case 1: return wtHighestScoringTeam(matchupData, teamNames, weekNumber);
    case 5: return wtClosestMargin(matchupData, teamNames, weekNumber);
    case 7: return wtLargestMargin(matchupData, teamNames, weekNumber);
    case 8: return wtBestLoser(matchupData, teamNames, weekNumber);
    case 13: return wtHeroToZero(matchupData, teamNames, weekNumber);
    default: break;
  }

  // Remaining weeks need player-level boxscore data
  const boxscoreData = await espnFetch({ leagueId, seasonId, view: "mBoxscore", scoringPeriodId: weekNumber, req, requireCookie: true });
  switch (weekNumber) {
    case 2: return wtMVP(boxscoreData, teamNames, weekNumber);
    case 4: return wtHighestWRRB(boxscoreData, teamNames, weekNumber);
    case 6: return wtHighestTE(boxscoreData, teamNames, weekNumber);
    case 9: return wtHighestDST(boxscoreData, teamNames, weekNumber);
    case 11: return wtDirty30(boxscoreData, teamNames, weekNumber);
    case 12: return wtBenchWarmer(boxscoreData, teamNames, weekNumber);
    default: return null;
  }
}

// Populates __serverWeekAnchor with ESPN's real current week, same pattern
// buildOfficialReport() already uses - so leagueWeekOf() below returns a
// trustworthy answer instead of the old date-guess fallback.
async function wtRefreshWeekAnchor(leagueId, seasonId, req) {
  const settingsData = await espnFetch({ leagueId, seasonId, view: "mSettings", req, requireCookie: true });
  const currentMatchupPeriod = settingsData?.status?.currentMatchupPeriod;
  const scoringPeriodId = settingsData?.scoringPeriodId;
  if (typeof currentMatchupPeriod === "number" && currentMatchupPeriod > 0 && scoringPeriodId > 0) {
    __serverWeekAnchor[seasonId] = { week: currentMatchupPeriod, start: startOfLeagueWeek(new Date()) };
  }
}

async function wtResolveLeagueSeason(req) {
  const leagueId = req.query.leagueId || DEFAULT_LEAGUE_ID || "226912";
  const seasonSetting = await readJson("current_display_season.json", { season: String(new Date().getFullYear()) });
  const seasonId = req.query.seasonId || seasonSetting.season;
  return { leagueId, seasonId };
}

// Most recently COMPLETED week: ESPN's current week is the in-progress one,
// so the winner/trophies for "last week" are current - 1. ?week=N overrides
// it to force a specific completed week (handy for testing).
//
// Weekly challenges lock at Tuesday 12:00 AM PT (Monday Night Football is
// over by then), a full day BEFORE the Wednesday 12:00 AM PT cutoff used for
// bucketing waiver/free-agent transactions - so this deliberately does NOT
// use leagueWeekOf()/the transaction week. Wed-Mon, ESPN's current matchup
// period is the in-progress week, so completed = current - 1. From Tue 12 AM
// PT the week that just ended counts as completed, even though ESPN may not
// have advanced its period yet.
async function wtResolveCompletedWeek(req, leagueId, seasonId) {
  if (req.query.week) return parseInt(req.query.week, 10);

  const settingsData = await espnFetch({ leagueId, seasonId, view: "mSettings", req, requireCookie: true });
  const espnWeek = settingsData?.status?.currentMatchupPeriod;
  if (typeof espnWeek !== "number" || espnWeek < 1) return 0;

  if (toPT(new Date()).getDay() !== 2) return espnWeek - 1; // not Tuesday

  // Tuesday: ESPN flips its period at some point during the day, so ask the
  // scores which side of the flip we're on. If the period ESPN reports has
  // scored points it's the week that just ended; if it's all zeros it's the
  // brand-new week and the ended one is espnWeek - 1.
  const matchupData = await espnFetch({ leagueId, seasonId, view: "mMatchup", req, requireCookie: true });
  const hasScores = (matchupData.schedule || []).some(m =>
    m.matchupPeriodId === espnWeek && ((m.home?.totalPoints || 0) > 0 || (m.away?.totalPoints || 0) > 0)
  );
  return hasScores ? espnWeek : espnWeek - 1;
}

// GET /api/weekly-text/winner
// Announces the winner of the most recently completed week.
// Optional ?week=N to force a specific week (handy for testing without
// waiting for the real reveal time). Optional ?leagueId=/?seasonId= too.
app.get("/api/weekly-text/winner", async (req, res) => {
  try {
    const { leagueId, seasonId } = await wtResolveLeagueSeason(req);

    const week = await wtResolveCompletedWeek(req, leagueId, seasonId);

    if (!week || week < 1) {
      return res.type("text/plain").send("No weekly challenge winner to announce yet - season hasn't started.");
    }

    const challenge = WEEKLY_CHALLENGES.find(c => c.week === week);
    const winner = await wtDetermineWeeklyWinner(week, leagueId, seasonId, req);

    if (!winner) {
      return res.type("text/plain").send(`Week ${week}'s ${challenge?.title || "challenge"} winner isn't determined yet - check back soon.`);
    }

    const text = `🏆 Congrats to ${winner.teamName} on winning Week ${week}'s ${challenge?.title || ""} weekly challenge! (${winner.details})`;
    res.type("text/plain").send(text);
  } catch (e) {
    console.error("[Weekly Text - Winner] Failed:", e.message);
    res.status(502).type("text/plain").send("Error generating winner text: " + e.message);
  }
});

// GET /api/weekly-text/next-challenge
// Describes the challenge for the week after the most recently completed one
// (i.e. the in-progress week). Optional ?week=N to force which week's
// challenge to describe.
app.get("/api/weekly-text/next-challenge", async (req, res) => {
  try {
    const { leagueId, seasonId } = await wtResolveLeagueSeason(req);

    let nextWeek;
    if (req.query.week) {
      nextWeek = parseInt(req.query.week, 10);
    } else {
      nextWeek = (await wtResolveCompletedWeek(req, leagueId, seasonId)) + 1;
    }

    const challenge = WEEKLY_CHALLENGES.find(c => c.week === nextWeek);
    if (!challenge) {
      return res.type("text/plain").send("No more weekly challenges this season - that was the last one!");
    }

    const text = `📣 This week's challenge is "${challenge.title}" — ${challenge.text} wins the challenge. Good luck!`;
    res.type("text/plain").send(text);
  } catch (e) {
    console.error("[Weekly Text - Next Challenge] Failed:", e.message);
    res.status(502).type("text/plain").send("Error generating next-challenge text: " + e.message);
  }
});

// =========================
// Screenshot generation (2026-09-17)
// Powers the two automated image texts (winner card, trophies card) by
// launching a real headless browser against this server's OWN already-
// working live pages (#weekly, #hoodtrophies) and screenshotting the
// exact DOM element Tasker asked for - see the data-loaded/id attributes
// added to WeeklyView and TrophyCaseView in App.jsx. This deliberately
// reuses the real rendered page instead of re-implementing any of the
// winner/trophy calculation logic a second time, so a screenshot can
// never disagree with what's actually on the site.
//
// Uses @sparticuz/chromium (a slimmed-down Chromium build made for
// memory-constrained hosts) instead of full Puppeteer, since Render's
// free tier only has 512MB RAM - and closes the browser after every
// single screenshot rather than keeping it resident, since this only
// needs to run once a week.
// =========================

async function launchScreenshotBrowser() {
  // @sparticuz/chromium ships a Linux-only binary, built for exactly the
  // kind of serverless Linux container Render runs - it can't launch on a
  // local Windows/Mac dev machine. On Render (process.env.RENDER is set
  // there automatically), use that lightweight Chromium as intended; for
  // local testing, fall back to regular Puppeteer's own cross-platform
  // bundled Chromium instead (installed separately, dev-only).
  if (process.env.RENDER) {
    return puppeteer.launch({
      args: chromium.args,
      defaultViewport: { width: 900, height: 1200 },
      executablePath: await chromium.executablePath(),
      headless: chromium.headless,
    });
  } else {
    const { default: puppeteerFull } = await import("puppeteer");
    return puppeteerFull.launch({
      defaultViewport: { width: 900, height: 1200 },
      headless: true,
    });
  }
}

// elementIds: one or more element ids. With several, returns a single image
// covering the union of their bounding boxes (they sit next to each other on
// the page); ids that aren't on the page are skipped, but the first must exist.
async function screenshotElement({ path, rootSelector, elementIds, expandButtonText }) {
  // Self-request: this hits the same Node process's own static-served
  // build on the same port, not an external URL - so it works identically
  // in local dev and on Render, and doesn't count against Render's
  // outbound-bandwidth billing (see the bandwidth investigation notes).
  const selfUrl = `http://localhost:${PORT}${path}`;
  const browser = await launchScreenshotBrowser();
  try {
    const page = await browser.newPage();

    await page.goto(selfUrl, { waitUntil: "networkidle0", timeout: 90000 });

    // Wait for this page's data to finish loading (see the data-loaded
    // attribute added to WeeklyView/TrophyCaseView in App.jsx) before
    // screenshotting anything - otherwise we'd capture a "Loading..." state.
    await page.waitForSelector(`${rootSelector}[data-loaded="true"]`, { timeout: 90000 });

    // The site shows a 3-second logo splash screen on every load,
    // independent of when the actual data finishes loading - wait for it
    // to fully disappear too, or we risk screenshotting the logo instead
    // of the real card (see IntroSplash in App.jsx).
    await page.waitForFunction(() => !document.querySelector(".splash"), { timeout: 10000 });

    // Render's slim headless Chromium has no emoji font installed, so
    // emoji characters render as empty boxes in screenshots. Fix: load
    // Twemoji (Twitter's open-source emoji image set) and swap every
    // emoji character for its matching tiny image before screenshotting -
    // this only affects the screenshot, never the real site. Using the PNG
    // set (not SVG) for more reliable headless rendering, and giving each
    // swapped-in image explicit small dimensions - without this, each
    // emoji image renders at its native ~254px size and blows out the
    // card's layout instead of sitting inline like the original character.
    await page.addStyleTag({
      content: "img.emoji { height: 1.1em; width: 1.1em; vertical-align: -0.2em; }",
    });
    await page.addScriptTag({ url: "https://cdn.jsdelivr.net/npm/twemoji@14.0.2/dist/twemoji.min.js" });
    await page.evaluate(() => {
      window.twemoji.parse(document.body, {
        base: "https://cdn.jsdelivr.net/gh/twitter/twemoji@14.0.2/assets/",
        folder: "72x72",
        ext: ".png",
      });
    });
    // Wait for those swapped-in emoji images to actually finish loading
    // before we screenshot, or they'll show up blank/half-loaded.
    await page.evaluate(() =>
      Promise.all(
        Array.from(document.images)
          .filter(img => !img.complete)
          .map(img => new Promise(resolve => { img.onload = img.onerror = resolve; }))
      )
    );


    const targetSelector = `#${elementIds[0]}`;
    await page.waitForSelector(targetSelector, { timeout: 15000 });

    // Trophy Case cards can be collapsed - expand this one first if needed
    // so the full content is actually visible to screenshot.
    if (expandButtonText) {
      const expanded = await page.evaluate((sel, btnText) => {
        const card = document.querySelector(sel);
        if (!card) return false;
        const buttons = Array.from(card.querySelectorAll("button"));
        const showBtn = buttons.find(b => b.textContent.includes(btnText));
        if (showBtn) { showBtn.click(); return true; }
        return false;
      }, targetSelector, expandButtonText);
      if (expanded) {
        await new Promise(r => setTimeout(r, 500)); // let the re-render settle
      }
    }

    if (elementIds.length === 1) {
      const element = await page.$(targetSelector);
      if (!element) throw new Error(`Element ${targetSelector} not found on page`);
      return await element.screenshot({ type: "png" });
    }

    // Union of all requested cards' boxes, in full-page coordinates.
    const clip = await page.evaluate((ids) => {
      const rects = ids
        .map(id => document.getElementById(id))
        .filter(Boolean)
        .map(el => el.getBoundingClientRect());
      if (!rects.length) return null;
      const x = Math.min(...rects.map(r => r.left)) + window.scrollX;
      const y = Math.min(...rects.map(r => r.top)) + window.scrollY;
      const right = Math.max(...rects.map(r => r.right)) + window.scrollX;
      const bottom = Math.max(...rects.map(r => r.bottom)) + window.scrollY;
      return { x, y, width: right - x, height: bottom - y };
    }, elementIds);
    if (!clip) throw new Error("None of the requested elements were found on page");
    return await page.screenshot({ type: "png", clip, captureBeyondViewport: true });
  } finally {
    await browser.close();
  }
}

// GET /api/weekly-image/winner.png
// Two cards: the most recently completed week's challenge (with its winner)
// plus the next week's challenge. Optional ?week=N forces the completed week
// (same override pattern as the text endpoints). Optional ?leagueId=/?seasonId= too.
app.get("/api/weekly-image/winner.png", async (req, res) => {
  try {
    const { leagueId, seasonId } = await wtResolveLeagueSeason(req);
    const week = await wtResolveCompletedWeek(req, leagueId, seasonId);
    if (!week || week < 1) {
      return res.status(404).send("No weekly challenge card to screenshot yet.");
    }
    const buffer = await screenshotElement({
      path: "/#weekly",
      rootSelector: "#weekly-challenges-root",
      elementIds: [`weekly-challenge-card-${week}`, `weekly-challenge-card-${week + 1}`],
    });
    res.type("png").send(buffer);
  } catch (e) {
    console.error("[Weekly Image - Winner] Failed:", e.message);
    res.status(502).send("Error generating winner screenshot: " + e.message);
  }
});

// GET /api/weekly-image/trophies.png
// Shows the most recently completed week. Optional ?week=N to force a specific week.
app.get("/api/weekly-image/trophies.png", async (req, res) => {
  try {
    const { leagueId, seasonId } = await wtResolveLeagueSeason(req);
    const week = await wtResolveCompletedWeek(req, leagueId, seasonId);
    if (!week || week < 1) {
      return res.status(404).send("No trophy card to screenshot yet.");
    }
    const buffer = await screenshotElement({
      path: "/#hoodtrophies",
      rootSelector: "#trophy-case-root",
      elementIds: [`trophy-week-card-${week}`],
      expandButtonText: "Show",
    });
    res.type("png").send(buffer);
  } catch (e) {
    console.error("[Weekly Image - Trophies] Failed:", e.message);
    res.status(502).send("Error generating trophies screenshot: " + e.message);
  }
});

// 2026-09-22: Render's free tier spins the Python stats service down after
// ~15 minutes with no traffic, so this used to ping its /health endpoint
// every 10 minutes forever to keep it warm and avoid a cold-start delay on
// a real user request.
//
// 2026-09-28: REMOVED. Pinging every 10 minutes around the clock never lets
// either service actually sleep, which is what burned through Render's
// monthly free instance-hour allowance (750/month, shared across both
// services) in under a month and got both blitzzz-league and Python
// suspended - unrelated to how much real traffic or testing was happening.
// Both services are on a paid Starter plan right now specifically to lift
// that suspension, but the plan is to move back to the Free plan once
// usage settles - and this ping would just recreate the same problem the
// moment that happens. Removed entirely rather than disabled, so it can't
// accidentally get re-enabled by a future RENDER env var change. If a cold
// start on the first request after an idle period turns out to be a real
// problem again, a smarter version of this (only pinging during known
// high-traffic hours, not 24/7) would be the fix - not this.

// Start auto-refresh system
startAutoRefresh();

// Traffic heatmap: load whatever's already been recorded, then flush the
// in-memory counts to the DB every 15 minutes (see the tracking middleware
// and helpers near the top of this file).
loadTrafficHeatmapFromDb();
setInterval(flushTrafficHeatmapToDb, 15 * 60 * 1000);

// =========================
// Server startup
// =========================
app.listen(PORT, () => { 
  console.log(`Server running on http://localhost:${PORT}`); 
  console.log(`Database: ${DATABASE_URL ? 'PostgreSQL' : 'File system'}`);
});

// Static hosting - MUST BE LAST
const CLIENT_DIR = path.join(__dirname, "dist");
app.use(express.static(CLIENT_DIR));


// Graceful shutdown
process.on('SIGTERM', async () => {
  console.log('SIGTERM received, closing pool...');
  if (pool) {
    await pool.end();
  }
  process.exit(0);
});