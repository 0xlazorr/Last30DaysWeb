const express = require('express');
const cors = require('cors');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

// Helper to find the research reports memory directory dynamically
function findMemoryDir() {
  if (process.env.LAST30DAYS_MEMORY_DIR) {
    return path.resolve(process.env.LAST30DAYS_MEMORY_DIR);
  }

  const home = process.env.HOME || os.homedir();
  const configPath = path.join(home, '.config/last30days/.env');
  
  if (fs.existsSync(configPath)) {
    try {
      const content = fs.readFileSync(configPath, 'utf-8');
      const lines = content.split('\n');
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed.startsWith('#') || !trimmed) continue;
        if (trimmed.includes('=')) {
          const [key, ...parts] = trimmed.split('=');
          const val = parts.join('=').trim().replace(/^['"]|['"]$/g, '');
          if (key.trim() === 'LAST30DAYS_MEMORY_DIR') {
            if (val.startsWith('~/')) {
              return path.join(home, val.substring(2));
            }
            return path.resolve(val);
          }
        }
      }
    } catch (e) {
      console.warn('Error reading config for memory dir:', e.message);
    }
  }

  return path.join(home, 'Documents/Last30Days');
}

const app = express();
const PORT = parseInt(process.env.PORT, 10) || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const MEMORY_DIR = findMemoryDir();

const ALLOWED_ORIGINS = new Set([
  `http://localhost:${PORT}`,
  `http://127.0.0.1:${PORT}`,
]);

app.use(cors({
  origin(origin, callback) {
    // Allow same-origin / non-browser requests (no Origin header) and localhost origins
    if (!origin || ALLOWED_ORIGINS.has(origin)) {
      return callback(null, true);
    }
    return callback(null, false);
  },
}));

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});

app.use(express.json({ limit: '100kb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Helper to parse a single last30days markdown file into structured JSON
function parseMarkdownReport(filePath, fileName) {
  const content = fs.readFileSync(filePath, 'utf-8');
  const lines = content.split('\n');

  let title = 'Unknown Report';
  let dateRange = '';
  let sourcesList = [];
  let resolvedEntities = [];
  let clusters = [];
  let stats = {};
  let sourceCoverage = {};
  let webResults = [];

  let currentSection = '';
  let currentCluster = null;
  let currentItem = null;

  // Extract Title from first line: "# last30days v3.3.2: Peter Steinberger"
  const titleLine = lines[0] || '';
  const titleMatch = titleLine.match(/# last30days v[0-9.]+:?\s*(.*)/);
  if (titleMatch) {
    title = titleMatch[1].trim();
  } else {
    // fallback to filename
    title = fileName.replace('-raw-v3.md', '').replace('-raw.md', '').replace(/-/g, ' ');
    title = title.split(' ').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();

    if (!line) continue;

    // Detect major sections
    if (line.startsWith('## ')) {
      currentSection = line.substring(3).trim();
      currentCluster = null;
      currentItem = null;
      continue;
    }

    // Parse metadata from top
    if (currentSection === '') {
      if (line.startsWith('- Date range:')) {
        dateRange = line.replace('- Date range:', '').trim();
      } else if (line.startsWith('- Sources:')) {
        sourcesList = line.replace('- Sources:', '').trim().split(',').map(s => s.trim());
      }
    }

    // Parse Resolved Entities
    if (currentSection === 'Resolved Entities') {
      if (line.startsWith('- **')) {
        const entityMatch = line.match(/-\s*\*\*(.*?)\*\*:\s*(.*)/);
        if (entityMatch) {
          resolvedEntities.push({
            name: entityMatch[1].trim(),
            details: entityMatch[2].trim()
          });
        }
      }
    }

    // Parse Ranked Evidence Clusters
    if (currentSection === 'Ranked Evidence Clusters') {
      if (line.startsWith('### ')) {
        // New cluster, e.g. "### 1. Kimi Antonelli wins the 2026 Monaco Grand Prix (score 42, 1 item, sources: Reddit)"
        const clusterTitleText = line.substring(4).trim();
        let clusterMatch = clusterTitleText.match(/^(\d+)\.\s*(.*?)\s*\((score\s*\d+,\s*\d+\s*items?,\s*sources:\s*(.*?))\)$/i) || 
                           clusterTitleText.match(/^(\d+)\.\s*(.*?)\s*\((score\s*\d+,\s*\d+\s*items?)\)$/i);
        
        if (!clusterMatch) {
          const simpleMatch = clusterTitleText.match(/^(\d+)\.\s*(.*)/);
          if (simpleMatch) {
            clusterMatch = [
              clusterTitleText,
              simpleMatch[1],
              simpleMatch[2],
              "score 0, 0 items, sources: Unknown"
            ];
          }
        }
        
        if (clusterMatch) {
          currentCluster = {
            id: parseInt(clusterMatch[1]),
            title: clusterMatch[2].trim(),
            metadata: clusterMatch[3].trim(),
            items: []
          };
          clusters.push(currentCluster);
          currentItem = null;
        }
      } else if (currentCluster && line.match(/^\d+\.\s*\[(.*?)\]\s*(.*)/)) {
        // New item inside cluster, e.g. "1. [reddit] Kimi Antonelli wins the 2026 Monaco Grand Prix"
        const itemMatch = line.match(/^\d+\.\s*\[(.*?)\]\s*(.*)/);
        currentItem = {
          source: itemMatch[1].trim(),
          title: itemMatch[2].trim(),
          date: '',
          url: '',
          evidence: [],
          comments: [],
          insights: []
        };
        currentCluster.items.push(currentItem);
      } else if (currentItem) {
        // Parse details of current item
        if (line.startsWith('- ')) {
          if (line.startsWith('- URL:')) {
            currentItem.url = line.replace('- URL:', '').trim();
          } else if (line.startsWith('- Evidence:')) {
            currentItem.evidence.push(line.replace('- Evidence:', '').trim());
          } else if (line.startsWith('- Insight:')) {
            currentItem.insights.push(line.replace('- Insight:', '').trim());
          } else {
            // Check if it matches a comment pattern, e.g. "- u/user (12 upvotes): text" or "- pg (15 points): text"
            const commentMatch = line.match(/^-\s*([@a-zA-Z0-9_\-\/\[\]]+)\s*\(([-+\d,\.\s\w]+)\):\s*(.*)/);
            if (commentMatch) {
              currentItem.comments.push({
                user: commentMatch[1].trim(),
                votes: commentMatch[2].trim(),
                text: commentMatch[3].trim()
              });
            } else {
              // Check if it's date/score line, e.g. "- 2026-06-07 | r/formula1 | [21,292pts, 1,322cmt] | score:42"
              const metaLine = line.substring(2);
              if (metaLine.match(/^\d{4}-\d{2}-\d{2}/)) {
                currentItem.date = metaLine.split('|')[0].trim();
                currentItem.sourceDetail = metaLine.split('|').slice(1).map(s => s.trim()).join(' | ');
              } else {
                currentItem.evidence.push(metaLine);
              }
            }
          }
        } else {
          // Parse user comments without leading hyphen
          const commentMatch = line.match(/^([@a-zA-Z0-9_\-\/\[\]]+)\s*\(([-+\d,\.\s\w]+)\):\s*(.*)/);
          if (commentMatch) {
            currentItem.comments.push({
              user: commentMatch[1].trim(),
              votes: commentMatch[2].trim(),
              text: commentMatch[3].trim()
            });
          }
        }
      }
    }

    // Parse Stats & Source Coverage
    if (currentSection === 'Stats') {
      if (line.startsWith('- ')) {
        const statMatch = line.match(/-\s*(.*?):\s*(.*)/);
        if (statMatch) {
          stats[statMatch[1].trim()] = statMatch[2].trim();
        }
      }
    }

    if (currentSection === 'Source Coverage') {
      if (line.startsWith('- ')) {
        const covMatch = line.match(/-\s*(.*?):\s*(.*)/);
        if (covMatch) {
          sourceCoverage[covMatch[1].trim()] = covMatch[2].trim();
        }
      }
    }

    // Parse WebSearch Supplemental Results
    if (currentSection === 'WebSearch Supplemental Results') {
      if (line.startsWith('- **')) {
        const webMatch = line.match(/-\s*\*\*(.*?)\*\*\s*\((.*?)\)\s*—\s*(.*)/);
        if (webMatch) {
          webResults.push({
            publisher: webMatch[1].trim(),
            domain: webMatch[2].trim(),
            excerpt: webMatch[3].trim()
          });
        }
      }
    }
  }

  // Fallback stats logic if not parsed perfectly
  if (Object.keys(stats).length === 0) {
    stats = {
      "Total evidence": `${clusters.reduce((acc, c) => acc + c.items.length, 0)} items`,
      "Top sources": sourcesList.join(', ')
    };
  }

  return {
    id: fileName.replace('.md', ''),
    fileName,
    title,
    dateRange,
    sourcesList,
    resolvedEntities,
    clusters,
    stats,
    sourceCoverage,
    webResults
  };
}

// Endpoint to list all reports in Documents/Last30Days
app.get('/api/reports', (req, res) => {
  try {
    if (!fs.existsSync(MEMORY_DIR)) {
      return res.json([]);
    }

    const files = fs.readdirSync(MEMORY_DIR).filter(file => file.endsWith('.md'));
    const reportsList = [];
    for (const file of files) {
      try {
        const filePath = path.join(MEMORY_DIR, file);
        const stat = fs.statSync(filePath);
        if (!stat.isFile()) continue;
        const content = fs.readFileSync(filePath, 'utf-8');

        // Simple parse to get basic info
        let title = file.replace('-raw-v3.md', '').replace('-raw.md', '').replace(/-/g, ' ');
        title = title.split(' ').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
        const titleMatch = content.match(/# last30days v[0-9.]+:?\s*(.*)/);
        if (titleMatch) {
          title = titleMatch[1].trim();
        }

        const statsMatch = content.match(/Total evidence:\s*(.*)/);
        const totalEvidence = statsMatch ? statsMatch[1].trim() : 'Unknown items';

        reportsList.push({
          id: file.replace('.md', ''),
          fileName: file,
          title,
          totalEvidence,
          lastUpdated: stat.mtime
        });
      } catch (fileErr) {
        console.warn(`Skipping unreadable report ${file}:`, fileErr.message);
      }
    }
    reportsList.sort((a, b) => b.lastUpdated - a.lastUpdated);

    res.json(reportsList);
  } catch (error) {
    console.error('Error fetching reports:', error);
    res.status(500).json({ error: 'Failed to read reports directory' });
  }
});

// Explicit Job State Machine
const JobStatus = Object.freeze({
  QUEUED: 'QUEUED',
  RUNNING: 'RUNNING',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
});

const VALID_JOB_TRANSITIONS = Object.freeze({
  [JobStatus.QUEUED]: Object.freeze([JobStatus.RUNNING, JobStatus.FAILED]),
  [JobStatus.RUNNING]: Object.freeze([JobStatus.COMPLETED, JobStatus.FAILED]),
  [JobStatus.COMPLETED]: Object.freeze([]),
  [JobStatus.FAILED]: Object.freeze([]),
});

const MAX_LOG_BYTES = 256 * 1024;
const MAX_STORED_JOBS = 50;
const MAX_CONCURRENT_JOBS = 2;
const JOB_TIMEOUT_MS = 10 * 60 * 1000;

class JobFSM {
  constructor(id, topic) {
    this.id = id;
    this.topic = topic;
    this.status = JobStatus.QUEUED;
    this.logs = '';
    this.logsTruncated = false;
    this.exitCode = null;
    this.startedAt = new Date();
    this.finishedAt = null;
  }

  appendLog(chunk) {
    if (!chunk || this.logsTruncated) return;
    const text = String(chunk);
    if (this.logs.length + text.length > MAX_LOG_BYTES) {
      const remaining = Math.max(0, MAX_LOG_BYTES - this.logs.length);
      this.logs += text.slice(0, remaining) + '\n[Server] Log output truncated (max 256KB reached).\n';
      this.logsTruncated = true;
      return;
    }
    this.logs += text;
  }

  transitionTo(nextStatus, reason = '') {
    if (this.status === nextStatus) return true;
    const allowed = VALID_JOB_TRANSITIONS[this.status] || [];
    if (!allowed.includes(nextStatus)) {
      console.warn(`[Job ${this.id}] Invalid transition from ${this.status} to ${nextStatus} (${reason})`);
      return false;
    }
    this.status = nextStatus;
    return true;
  }
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isSafeKey(key) {
  return typeof key === 'string' && key.length > 0 && key.length <= 512 && !FORBIDDEN_KEYS.has(key);
}

function isSafeReportId(rawId) {
  if (typeof rawId !== 'string' || !rawId || rawId.length > 255) return false;
  if (rawId === '.' || rawId === '..') return false;
  if (rawId.includes('/') || rawId.includes('\\') || rawId.includes('\0')) return false;
  return path.basename(rawId) === rawId;
}

// Endpoint to get a specific report details
app.get('/api/reports/:id', (req, res) => {
  try {
    const rawId = req.params.id;
    if (!isSafeReportId(rawId)) {
      return res.status(403).json({ error: 'Access denied: Invalid report ID' });
    }

    const fileName = rawId.endsWith('.md') ? rawId : `${rawId}.md`;
    const resolvedMemoryDir = fs.existsSync(MEMORY_DIR) ? fs.realpathSync(MEMORY_DIR) : path.resolve(MEMORY_DIR);
    const filePath = path.resolve(resolvedMemoryDir, fileName);

    const rel = path.relative(resolvedMemoryDir, filePath);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      return res.status(403).json({ error: 'Access denied: Invalid file path' });
    }

    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ error: 'Report not found' });
    }

    const realFilePath = fs.realpathSync(filePath);
    const realRel = path.relative(resolvedMemoryDir, realFilePath);
    if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
      return res.status(403).json({ error: 'Access denied: Invalid file path' });
    }

    const parsedData = parseMarkdownReport(realFilePath, fileName);
    res.json(parsedData);
  } catch (error) {
    console.error('Error fetching report detail:', error);
    res.status(500).json({ error: 'Failed to parse report file' });
  }
});

// JSON database for ratings
const RATINGS_FILE = path.join(__dirname, 'ratings.json');

function loadRatings() {
  try {
    if (fs.existsSync(RATINGS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(RATINGS_FILE, 'utf-8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return Object.assign(Object.create(null), parsed);
      }
    }
  } catch (e) {
    console.error('Error loading ratings:', e);
  }
  return Object.create(null);
}

function saveRatings(ratings) {
  const tmpFile = `${RATINGS_FILE}.tmp.${process.pid}`;
  try {
    fs.writeFileSync(tmpFile, JSON.stringify(ratings, null, 2), { encoding: 'utf-8', mode: 0o600 });
    fs.renameSync(tmpFile, RATINGS_FILE);
  } catch (e) {
    console.error('Error saving ratings:', e);
    try {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    } catch (_) {
      // ignore cleanup error
    }
  }
}

// Endpoint to get all ratings for a report
app.get('/api/reports/:id/ratings', (req, res) => {
  const reportId = req.params.id;
  if (!isSafeKey(reportId)) {
    return res.status(400).json({ error: 'Invalid reportId' });
  }
  const allRatings = loadRatings();
  res.json(allRatings[reportId] || {});
});

// Endpoint to rate an item (e.g. cluster or specific url) in a report
app.post('/api/reports/:id/rate', (req, res) => {
  const reportId = req.params.id;
  const { targetId, rating } = req.body || {};

  if (!isSafeKey(reportId) || !isSafeKey(targetId) || rating === undefined) {
    return res.status(400).json({ error: 'Valid reportId, targetId, and rating are required' });
  }

  const numericRating = Number(rating);
  if (!Number.isInteger(numericRating) || numericRating < 0 || numericRating > 5) {
    return res.status(400).json({ error: 'rating must be an integer between 0 and 5' });
  }

  const allRatings = loadRatings();
  if (!Object.prototype.hasOwnProperty.call(allRatings, reportId) || typeof allRatings[reportId] !== 'object') {
    allRatings[reportId] = Object.create(null);
  }

  allRatings[reportId][targetId] = numericRating;
  saveRatings(allRatings);

  res.json({ success: true, ratings: allRatings[reportId] });
});

// Active background research jobs
// Helper to find the last30days.py script path dynamically across various setups
function findScriptPath() {
  if (process.env.LAST30DAYS_SKILL_DIR) {
    const candidate = path.join(process.env.LAST30DAYS_SKILL_DIR, 'scripts/last30days.py');
    if (fs.existsSync(candidate)) return candidate;
  }

  const home = process.env.HOME || os.homedir();
  
  const commonPaths = [
    path.join(__dirname, 'last30days-skill/skills/last30days/scripts/last30days.py'),
    path.join(__dirname, '../last30days-skill/skills/last30days/scripts/last30days.py'),
    path.join(home, '.agents/skills/last30days/scripts/last30days.py'),
    path.join(home, '.config/last30days/scripts/last30days.py'),
  ];
  for (const p of commonPaths) {
    if (fs.existsSync(p)) return p;
  }

  const claudeCacheDir = path.join(home, '.claude/plugins/cache');
  if (fs.existsSync(claudeCacheDir)) {
    try {
      const searchDir = (dir, depth = 0) => {
        if (depth > 4) return null;
        const items = fs.readdirSync(dir);
        for (const item of items) {
          const fullPath = path.join(dir, item);
          const stat = fs.statSync(fullPath);
          if (stat.isDirectory()) {
            const found = searchDir(fullPath, depth + 1);
            if (found) return found;
          } else if (item === 'last30days.py') {
            return fullPath;
          }
        }
        return null;
      };
      const found = searchDir(claudeCacheDir);
      if (found) return found;
    } catch (e) {
      console.warn('Error searching Claude cache:', e.message);
    }
  }

  return path.join(home, '.agents/skills/last30days/scripts/last30days.py');
}

// Helper to find virtualenv python executable for the resolved script
function findPythonPath(scriptPath) {
  if (scriptPath) {
    let dir = path.dirname(scriptPath);
    for (let i = 0; i < 4; i++) {
      const venvPython = path.join(dir, '.venv/bin/python');
      if (fs.existsSync(venvPython)) {
        return venvPython;
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return 'python3';
}

const activeJobs = new Map();
const runningProcesses = new Map();
let jobCounter = 0;

function pruneCompletedJobs() {
  if (activeJobs.size <= MAX_STORED_JOBS) return;
  for (const [id, job] of activeJobs.entries()) {
    if (activeJobs.size <= MAX_STORED_JOBS) break;
    if (job.status === JobStatus.COMPLETED || job.status === JobStatus.FAILED) {
      activeJobs.delete(id);
    }
  }
}

function sanitizeCliValue(val, fieldName, maxLen = 200) {
  if (val === undefined || val === null || val === '') return null;
  if (typeof val !== 'string') {
    throw new Error(`${fieldName} must be a string`);
  }
  const trimmed = val.trim();
  if (!trimmed) return null;
  if (trimmed.length > maxLen) {
    throw new Error(`${fieldName} exceeds maximum length of ${maxLen}`);
  }
  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error(`${fieldName} contains invalid control characters`);
  }
  if (trimmed.startsWith('-')) {
    throw new Error(`${fieldName} cannot start with '-'`);
  }
  return trimmed;
}

// Endpoint to run a new research task
app.post('/api/run', (req, res) => {
  try {
    const { topic, quick, deep, mock, subreddits, xHandle, githubUser, githubRepo, search } = req.body || {};

    let cleanTopic;
    let cleanSubreddits;
    let cleanXHandle;
    let cleanGithubUser;
    let cleanGithubRepo;
    let cleanSearch;

    try {
      cleanTopic = sanitizeCliValue(topic, 'topic', 200);
      if (!cleanTopic) {
        return res.status(400).json({ error: 'Research topic is required' });
      }
      cleanSubreddits = sanitizeCliValue(subreddits, 'subreddits', 200);
      cleanXHandle = sanitizeCliValue(xHandle, 'xHandle', 100);
      cleanGithubUser = sanitizeCliValue(githubUser, 'githubUser', 100);
      cleanGithubRepo = sanitizeCliValue(githubRepo, 'githubRepo', 300);
      cleanSearch = sanitizeCliValue(search, 'search', 200);
    } catch (validationErr) {
      return res.status(400).json({ error: validationErr.message });
    }

    if (runningProcesses.size >= MAX_CONCURRENT_JOBS) {
      return res.status(429).json({ error: 'Maximum concurrent research jobs reached. Please wait for an active job to finish.' });
    }

    const scriptPath = findScriptPath();

    if (!fs.existsSync(scriptPath)) {
      console.error(`last30days script not found at ${scriptPath}`);
      return res.status(500).json({ error: 'Research engine script is not installed or configured on the server' });
    }

    const jobId = ++jobCounter;

    // Build arguments
    const args = [cleanTopic, '--save-dir', MEMORY_DIR, '--emit', 'compact'];
    if (Boolean(quick)) args.push('--quick');
    if (Boolean(deep)) args.push('--deep');
    if (Boolean(mock)) args.push('--mock');
    if (cleanSubreddits) args.push('--subreddits', cleanSubreddits);
    if (cleanXHandle) args.push('--x-handle', cleanXHandle);
    if (cleanGithubUser) args.push('--github-user', cleanGithubUser);
    if (cleanGithubRepo) args.push('--github-repo', cleanGithubRepo);
    if (cleanSearch) args.push('--search', cleanSearch);

    const pythonExecutable = findPythonPath(scriptPath);
    console.log(`[Job ${jobId}] Spawning research job for topic: ${cleanTopic}`);

    const child = spawn(pythonExecutable, [scriptPath, ...args], {
      env: { ...process.env, PYTHONUNBUFFERED: '1' }
    });

    const job = new JobFSM(jobId, cleanTopic);
    job.transitionTo(JobStatus.RUNNING, 'Process spawned');
    activeJobs.set(String(jobId), job);
    runningProcesses.set(String(jobId), child);
    pruneCompletedJobs();

    const timeoutTimer = setTimeout(() => {
      if (job.status === JobStatus.RUNNING) {
        job.appendLog('\n[Server Error] Research job timed out and was terminated.\n');
        job.transitionTo(JobStatus.FAILED, 'Process timeout');
        job.finishedAt = new Date();
        child.kill('SIGTERM');
      }
    }, JOB_TIMEOUT_MS);

    child.stdout.on('data', (data) => {
      job.appendLog(data.toString());
    });

    child.stderr.on('data', (data) => {
      job.appendLog(data.toString());
    });

    child.on('error', (err) => {
      clearTimeout(timeoutTimer);
      runningProcesses.delete(String(jobId));
      console.error(`[Job ${jobId}] Process error:`, err);
      job.transitionTo(JobStatus.FAILED, err.message);
      job.appendLog(`\n[Server Error] Failed to start process: ${err.message}\n`);
      job.finishedAt = new Date();
    });

    child.on('close', (code) => {
      clearTimeout(timeoutTimer);
      runningProcesses.delete(String(jobId));
      const finalStatus = code === 0 ? JobStatus.COMPLETED : JobStatus.FAILED;
      job.transitionTo(finalStatus, `Exit code ${code}`);
      job.exitCode = code;
      job.finishedAt = new Date();
      console.log(`[Job ${jobId}] Completed with exit code ${code}`);
    });

    res.json({ success: true, jobId, status: job.status });
  } catch (error) {
    console.error('Error starting research job:', error);
    res.status(500).json({ error: 'Failed to initiate research job' });
  }
});

// Endpoint to check job status and retrieve logs
app.get('/api/jobs/:id', (req, res) => {
  const job = activeJobs.get(String(req.params.id));
  if (!job) {
    return res.status(404).json({ error: 'Job not found' });
  }
  res.json(job);
});

const server = app.listen(PORT, HOST, () => {
  console.log(`Last30Days Web Dashboard running on http://${HOST}:${PORT}`);
});

function shutdown(signal) {
  console.log(`Received ${signal}, shutting down gracefully...`);
  for (const [id, child] of runningProcesses.entries()) {
    try {
      child.kill('SIGTERM');
    } catch (_) {
      // ignore
    }
    runningProcesses.delete(id);
  }
  server.close(() => {
    process.exit(0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

