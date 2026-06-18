#!/usr/bin/env node

/**
 * GitHub Branch Monitor to Google Chat Notification Script
 * 
 * This is a zero-dependency script that polls multiple GitHub repositories
 * and notifies a Google Chat space via Webhook when new commits are detected on the target branch.
 * 
 * Usage:
 *   1. Configure the script by editing the .env file in the same directory.
 *   2. Run: node monitor.js
 */

const https = require('https');
const fs = require('fs');
const path = require('path');

// ==========================================
// LOAD .ENV FILE (Zero Dependency Parser)
// ==========================================
try {
  const envPath = path.join(__dirname, '.env');
  if (fs.existsSync(envPath)) {
    const envContent = fs.readFileSync(envPath, 'utf8');
    envContent.split(/\r?\n/).forEach(line => {
      const trimmed = line.trim();
      // Skip empty lines and comments
      if (trimmed && !trimmed.startsWith('#')) {
        const firstEquals = trimmed.indexOf('=');
        if (firstEquals !== -1) {
          const key = trimmed.slice(0, firstEquals).trim();
          let val = trimmed.slice(firstEquals + 1).trim();
          // Remove wrapping single or double quotes
          if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
            val = val.slice(1, -1);
          }
          process.env[key] = val;
        }
      }
    });
  }
} catch (err) {
  console.error(`[WARN] Failed to load .env file: ${err.message}`);
}

// ==========================================
// CONFIGURATION
// ==========================================
const CONFIG = {
  // Comma-separated list of GitHub repositories (can be repo names or git URLs)
  githubRepos: (process.env.GITHUB_REPOS || 'https://github.com/WaddellCreek/proven-back.git, https://github.com/WaddellCreek/proven-front.git')
    .split(',')
    .map(r => r.trim())
    .filter(Boolean),

  // The branch to monitor
  githubBranch: process.env.GITHUB_BRANCH || 'stage',

  // Optional GitHub Personal Access Token (PAT). Required for private repos or to avoid API rate limits.
  githubToken: process.env.GITHUB_TOKEN || '',

  // Your Google Chat incoming webhook URL
  googleChatWebhook: process.env.GOOGLE_CHAT_WEBHOOK || '',

  // Polling interval in seconds (default is 60 seconds)
  pollIntervalSec: parseInt(process.env.POLL_INTERVAL_SEC || '600', 10),

  // File path where the last seen commit SHAs are persisted
  stateFile: process.env.STATE_FILE || path.join(__dirname, '.monitor-state.json')
};

// ==========================================
// CORE IMPLEMENTATION
// ==========================================

// Parse a repository string or Git URL into 'owner/repo' format
function parseRepo(repoStr) {
  let cleaned = repoStr.trim();
  // Remove protocol prefixes and .git suffix
  cleaned = cleaned.replace(/^https?:\/\/github\.com\//i, '');
  cleaned = cleaned.replace(/^git@github\.com:/i, '');
  cleaned = cleaned.replace(/\.git$/i, '');
  return cleaned;
}

// Helper function to perform HTTPS requests using built-in modules
function makeRequest(url, options = {}, postData = null) {
  return new Promise((resolve, reject) => {
    const req = https.request(url, options, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        resolve({
          statusCode: res.statusCode,
          headers: res.headers,
          data: data
        });
      });
    });

    req.on('error', (err) => reject(err));

    if (postData) {
      req.write(postData);
    }
    req.end();
  });
}

// Load persisted state from disk
function loadState() {
  try {
    if (fs.existsSync(CONFIG.stateFile)) {
      const content = fs.readFileSync(CONFIG.stateFile, 'utf8');
      return JSON.parse(content);
    }
  } catch (err) {
    logError(`Failed to load state file: ${err.message}`);
  }
  return {};
}

// Save state to disk
function saveState(state) {
  try {
    fs.writeFileSync(CONFIG.stateFile, JSON.stringify(state, null, 2), 'utf8');
  } catch (err) {
    logError(`Failed to save state file: ${err.message}`);
  }
}

// Log functions with timestamps
function logInfo(msg) {
  console.log(`[${new Date().toISOString()}] [INFO] ${msg}`);
}

function logWarn(msg) {
  console.warn(`[${new Date().toISOString()}] [WARN] ${msg}`);
}

function logError(msg) {
  console.error(`[${new Date().toISOString()}] [ERROR] ${msg}`);
}

// Query GitHub API for the latest commit on target branch
async function fetchLatestCommit(repoPath) {
  const repo = parseRepo(repoPath);
  const [owner, name] = repo.split('/');
  if (!owner || !name) {
    throw new Error(`Invalid repo format: "${repoPath}". Expected "owner/repo".`);
  }

  const url = `https://api.github.com/repos/${owner}/${name}/branches/${encodeURIComponent(CONFIG.githubBranch)}`;
  
  const headers = {
    'User-Agent': 'node-github-monitor',
    'Accept': 'application/vnd.github.v3+json'
  };

  if (CONFIG.githubToken) {
    headers['Authorization'] = `Bearer ${CONFIG.githubToken}`;
  }

  const result = await makeRequest(url, { method: 'GET', headers });

  if (result.statusCode !== 200) {
    throw new Error(`GitHub API for ${repo} returned status ${result.statusCode}: ${result.data}`);
  }

  const data = JSON.parse(result.data);
  return {
    repo: repo,
    sha: data.commit.sha,
    author: data.commit.commit.author.name,
    message: data.commit.commit.message,
    htmlUrl: data.commit.html_url
  };
}

// Send notification message to Google Chat webhook
async function notifyGoogleChat(commit) {
  if (!CONFIG.googleChatWebhook) {
    logWarn('Google Chat webhook URL not configured. Skipping notification.');
    return;
  }

  // Format a premium Google Chat card message
  // Reference: https://developers.google.com/workspace/chat/create-messages#card-header
  const payload = {
    cardsV2: [
      {
        cardId: `github_branch_update_${commit.repo.replace('/', '_')}`,
        card: {
          header: {
            title: `Branch Updated: '${CONFIG.githubBranch}'`,
            subtitle: commit.repo,
            imageUrl: 'https://cdn-icons-png.flaticon.com/512/25/25231.png', // GitHub Logo
            imageType: 'CIRCLE'
          },
          sections: [
            {
              header: 'Commit details',
              widgets: [
                {
                  decoratedText: {
                    topLabel: 'Author',
                    text: commit.author
                  }
                },
                {
                  decoratedText: {
                    topLabel: 'Message',
                    text: commit.message.split('\n')[0], // First line of commit message
                    wrapText: true
                  }
                },
                {
                  decoratedText: {
                    topLabel: 'SHA',
                    text: commit.sha.substring(0, 7)
                  }
                }
              ]
            },
            {
              widgets: [
                {
                  textParagraph: {
                    text: `<b>Action Required:</b> The staging branch has been updated. You can run:<br><code>git fetch && git checkout ${CONFIG.githubBranch} && git pull</code>`
                  }
                },
                {
                  buttonList: {
                    buttons: [
                      {
                        text: 'View Commit on GitHub',
                        onClick: {
                          openLink: {
                            url: commit.htmlUrl
                          }
                        }
                      }
                    ]
                  }
                }
              ]
            }
          ]
        }
      }
    ]
  };

  const payloadString = JSON.stringify(payload);
  const headers = {
    'Content-Type': 'application/json; charset=UTF-8',
    'Content-Length': Buffer.byteLength(payloadString)
  };

  const result = await makeRequest(CONFIG.googleChatWebhook, {
    method: 'POST',
    headers
  }, payloadString);

  if (result.statusCode < 200 || result.statusCode >= 300) {
    throw new Error(`Google Chat webhook returned status ${result.statusCode}: ${result.data}`);
  }
}

// Send service start notification to Google Chat
async function sendServiceStartedNotification() {
  if (!CONFIG.googleChatWebhook) {
    return;
  }
  try {
    const payload = {
      text: `🚀 *GitHub Monitor Service Started*\nMonitoring repositories: ${CONFIG.githubRepos.map(r => `\`${parseRepo(r)}\``).join(', ')} on branch \`${CONFIG.githubBranch}\`.\nInterval: ${Math.round(CONFIG.pollIntervalSec / 60)} minutes.`
    };
    const payloadString = JSON.stringify(payload);
    const headers = {
      'Content-Type': 'application/json; charset=UTF-8',
      'Content-Length': Buffer.byteLength(payloadString)
    };
    await makeRequest(CONFIG.googleChatWebhook, {
      method: 'POST',
      headers
    }, payloadString);
    logInfo('Service start notification sent to Google Chat.');
  } catch (err) {
    logError(`Failed to send service start notification: ${err.message}`);
  }
}

// Main polling loop
async function poll() {
  const state = loadState();
  let stateChanged = false;

  for (const repoPath of CONFIG.githubRepos) {
    const repo = parseRepo(repoPath);
    logInfo(`Checking GitHub repository: ${repo} on branch: ${CONFIG.githubBranch}...`);
    
    try {
      const latestCommit = await fetchLatestCommit(repo);

      // On very first run, initialize and log the current latest commit without notifying
      if (!state[repo]) {
        logInfo(`[${repo}] Initial run. Current commit is "${latestCommit.message.split('\n')[0]}" by ${latestCommit.author} (${latestCommit.sha.substring(0, 7)})`);
        state[repo] = latestCommit.sha;
        stateChanged = true;
        continue;
      }

      // If SHA has changed, alert and send message
      if (state[repo] !== latestCommit.sha) {
        logInfo(`[${repo}] NEW COMMIT DETECTED! Previous SHA: ${state[repo].substring(0, 7)} -> New SHA: ${latestCommit.sha.substring(0, 7)} ("${latestCommit.message.split('\n')[0]}")`);
        
        // Notify Google Chat
        await notifyGoogleChat(latestCommit);
        logInfo(`[${repo}] Google Chat notification sent successfully.`);

        // Update state in memory
        state[repo] = latestCommit.sha;
        stateChanged = true;
      } else {
        logInfo(`[${repo}] No updates detected. Current commit: "${latestCommit.message.split('\n')[0]}"`);
      }
    } catch (err) {
      logError(`[${repo}] Error during poll: ${err.message}`);
    }
  }

  if (stateChanged) {
    saveState(state);
  }
}

// Start the monitor
function start() {
  if (CONFIG.githubRepos.length === 0) {
    logWarn('No repositories configured to monitor.');
    return;
  }
  if (!CONFIG.googleChatWebhook) {
    logWarn('Please configure your GOOGLE_CHAT_WEBHOOK in the .env file.');
  }

  logInfo(`GitHub Monitor started.`);
  logInfo(`Monitoring repositories: ${CONFIG.githubRepos.map(parseRepo).join(', ')}`);
  logInfo(`Branch to watch: '${CONFIG.githubBranch}'`);
  logInfo(`Polling interval: ${CONFIG.pollIntervalSec}s`);
  logInfo(`State file: ${CONFIG.stateFile}`);

  // Send startup alert to Google Chat
  sendServiceStartedNotification();

  // Run immediately on start
  poll();

  // Schedule regular checks
  setInterval(poll, CONFIG.pollIntervalSec * 1000);
}

start();
