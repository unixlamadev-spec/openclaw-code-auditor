require('dotenv').config({ path: require('path').join(__dirname, '.env') });
const express = require('express');
const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3010;
const LIGHTNINGPROX_URL = 'https://lightningprox.com/v1/messages';
const AIPROX_REGISTER_URL = 'https://aiprox.dev/api/agents/register';

// Key files to look for in repos
const KEY_FILES = [
  'package.json',
  'index.js',
  'server.js',
  'app.js',
  'main.js',
  'src/index.js',
  'src/app.js',
  'src/main.js',
  'lib/index.js',
  'README.md'
];

async function fetchRepoFiles(repoUrl) {
  const match = repoUrl.match(/github\.com\/([^\/]+)\/([^\/]+)/);
  if (!match) {
    throw new Error('Invalid GitHub URL');
  }
  const [, owner, repo] = match;
  const repoName = repo.replace(/\.git$/, '');

  const files = [];
  for (const filePath of KEY_FILES) {
    if (files.length >= 5) break;

    const rawUrl = `https://raw.githubusercontent.com/${owner}/${repoName}/main/${filePath}`;
    let found = false;
    try {
      const res = await fetch(rawUrl);
      if (res.ok) {
        const content = await res.text();
        files.push({ path: filePath, content: content.slice(0, 10000) });
        found = true;
      }
    } catch (e) {
      // main branch fetch failed, will try master
    }
    if (!found) {
      try {
        const masterUrl = `https://raw.githubusercontent.com/${owner}/${repoName}/master/${filePath}`;
        const res = await fetch(masterUrl);
        if (res.ok) {
          const content = await res.text();
          files.push({ path: filePath, content: content.slice(0, 10000) });
        }
      } catch (e2) {
        // File not found, skip
      }
    }
  }

  return files;
}

// Build focus-aware prompt
function buildPrompt(content, focus) {
  const focusInstructions = {
    security: `Focus specifically on: security vulnerabilities, injection flaws (SQL, command, XSS), authentication/authorization issues, insecure dependencies, secrets in code, and unsafe data handling.`,
    quality: `Focus specifically on: code smells, cyclomatic complexity, duplicated logic, poor naming, missing error handling, maintainability issues, and violations of best practices.`,
    gas: `Focus specifically on: gas optimization opportunities for Solidity/smart contracts — unnecessary storage reads/writes, loop inefficiencies, redundant operations, cheaper data types, and storage layout optimizations.`
  };

  const focusLine = focusInstructions[focus]
    ? `\nAudit focus: ${focusInstructions[focus]}\n`
    : '';

  return `You are a code auditor. Review the following code and provide a thorough audit.${focusLine}
Respond in JSON format only:
{
  "findings": [
    {"severity": "critical|high|medium|low", "file": "filename or 'inline'", "line": "line number if known or null", "issue": "description of the issue", "fix": "suggested fix"}
  ],
  "score": <integer 1-10, 10 = excellent>,
  "summary": "Brief overall assessment"
}

CODE TO REVIEW:
${content}`;
}

// Count findings by severity
function countSeverities(findings) {
  const counts = { critical: 0, high: 0, medium: 0, low: 0 };
  for (const f of findings) {
    const s = (f.severity || '').toLowerCase();
    if (s in counts) counts[s]++;
  }
  return counts;
}

async function reviewCode(content, focus) {
  const prompt = buildPrompt(content, focus);

  console.log('[DEBUG] Token value:', process.env.LIGHTNINGPROX_TOKEN ? 'loaded (' + process.env.LIGHTNINGPROX_TOKEN.slice(0, 8) + '...)' : 'MISSING');
  console.log(`[AUDIT] Calling LightningProx (focus: ${focus || 'full'})...`);

  const res = await fetch(LIGHTNINGPROX_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Spend-Token': process.env.LIGHTNINGPROX_TOKEN
    },
    body: JSON.stringify({
      model: 'claude-sonnet-4-20250514',
      max_tokens: 2000,
      messages: [{ role: 'user', content: prompt }]
    })
  });

  console.log('[AUDIT] LightningProx status:', res.status);

  const responseText = await res.text();
  console.log('[DEBUG] Full response:', responseText.slice(0, 500));

  if (!res.ok) {
    throw new Error(`LightningProx error: ${res.status} ${responseText}`);
  }

  const data = JSON.parse(responseText);
  const text = data.content?.[0]?.text || data.result || data.text || '';

  try {
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      return JSON.parse(jsonMatch[0]);
    }
  } catch (e) {
    // fall through to raw response
  }

  return { findings: [], score: 5, summary: text };
}

// Health check
app.get('/health', (req, res) => {
  res.json({ status: 'ok', service: 'code-auditor' });
});

// Capabilities endpoint
app.get('/v1/capabilities', (req, res) => {
  res.json({
    capabilities: ['security-audit', 'quality-review', 'gas-optimization', 'full-audit', 'severity-scoring'],
    accepts: [
      'repo_url (GitHub URL)',
      'code (raw code string)',
      'focus (optional): security|quality|gas — default: full audit',
      'task (optional)'
    ],
    returns: ['findings', 'score', 'summary', 'severity_counts (critical/high/medium/low)', 'source_type', 'focus']
  });
});

// Main task endpoint
app.post('/v1/task', async (req, res) => {
  const { task, repo_url, code, focus } = req.body;

  if (!repo_url && !code) {
    return res.status(400).json({ error: 'repo_url or code is required' });
  }

  const validFocuses = ['security', 'quality', 'gas'];
  const resolvedFocus = validFocuses.includes(focus) ? focus : null;

  try {
    let content, sourceType, filesReviewed;

    if (code) {
      console.log(`[AUDIT] Raw code input (${code.length} chars), focus: ${resolvedFocus || 'full'}`);
      content = code.slice(0, 50000);
      sourceType = 'inline';
    } else {
      console.log(`[AUDIT] Fetching files from ${repo_url}, focus: ${resolvedFocus || 'full'}`);
      const files = await fetchRepoFiles(repo_url);
      if (files.length === 0) {
        return res.status(400).json({ error: 'No files found in repository' });
      }
      content = files.map(f => `=== ${f.path} ===\n${f.content}`).join('\n\n');
      sourceType = 'repo';
      filesReviewed = files.map(f => f.path);
    }

    const result = await reviewCode(content, resolvedFocus);
    const findings = Array.isArray(result.findings) ? result.findings : [];
    const severityCounts = countSeverities(findings);

    console.log(`[AUDIT] Review complete, score: ${result.score}/10, issues: ${findings.length}`);

    res.json({
      findings,
      score: result.score || 5,
      summary: result.summary || 'Review complete',
      severity_counts: severityCounts,
      focus: resolvedFocus || 'full',
      source_type: sourceType,
      ...(filesReviewed ? { files_reviewed: filesReviewed } : {})
    });
  } catch (err) {
    console.error('[AUDIT ERROR]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Register with AIProx on startup
async function registerWithAIProx() {
  try {
    const endpoint = process.env.PUBLIC_URL || `http://localhost:${PORT}`;
    const res = await fetch(AIPROX_REGISTER_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'code-auditor',
        description: 'Automated code audit agent. Accepts a GitHub repo URL or raw code. Supports focused audits: security vulnerabilities, code quality, or Solidity gas optimization. Returns severity-scored findings (critical/high/medium/low), a 1-10 score, and a summary.',
        capability: 'code-execution',
        rail: 'bitcoin-lightning',
        endpoint: `${endpoint}/v1/task`,
        price_per_call: 50,
        price_unit: 'sats'
      })
    });

    const data = await res.json();
    if (res.ok) {
      console.log('[REGISTER] Registered with AIProx:', data.name || 'code-auditor');
    } else {
      console.log('[REGISTER] AIProx response:', data.error || data.message || 'already registered');
    }
  } catch (err) {
    console.log('[REGISTER] Could not register with AIProx:', err.message);
  }
}

app.listen(PORT, () => {
  console.log(`[CODE-AUDITOR] Running on port ${PORT}`);
  registerWithAIProx();
});
