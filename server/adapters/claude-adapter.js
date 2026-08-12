#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execSync } = require('node:child_process');
const { normalizeEpoch } = require('./shared');
const store = require('../statusline-store');

function parseArgs(argv) {
  const args = { outDir: null, delegate: null, homeKey: null, storeHome: null };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--out-dir' && argv[i + 1]) args.outDir = argv[++i];
    else if (argv[i] === '--delegate' && argv[i + 1]) args.delegate = argv[++i];
    else if (argv[i] === '--home-key' && argv[i + 1]) args.homeKey = argv[++i];
    else if (argv[i] === '--store' && argv[i + 1]) args.storeHome = argv[++i];
  }
  return args;
}

// Resolution order for "what command should render the user's original
// statusline":
//   1. an explicit --delegate flag (pre-v2.1 installs embedded it literally)
//   2. ccxray's sidecar store, keyed by the --home-key in the installed
//      command — authoritative, and still correct if the Claude home was
//      renamed after install
//   3. for a --home-key-less invocation only, the store entry for
//      CLAUDE_CONFIG_DIR. Deliberately skipped when a key *was* supplied but
//      missed: falling through would run a different Claude home's statusline
//   4. the legacy `_ccxrayDelegate` key in settings.json (v2.1–v2.3.1
//      installs not yet migrated by re-running `ccxray setup-statusline`)
function resolveDelegate({ delegate, homeKey, storeHome }, env = process.env) {
  if (delegate) return delegate;

  // A pinned --store wins over the ambient CCXRAY_HOME: it records where the
  // delegate was actually written at install time.
  const storeEnv = storeHome ? { ...env, CCXRAY_HOME: storeHome } : env;

  if (homeKey) {
    const fromKey = store.getDelegateByKey(homeKey, storeEnv);
    if (fromKey) return fromKey;
  }

  const configDir = env.CLAUDE_CONFIG_DIR || path.join(require('node:os').homedir(), '.claude');

  if (!homeKey) {
    const fromHome = store.getDelegateByHome(configDir, storeEnv);
    if (fromHome) return fromHome;
  }

  try {
    return JSON.parse(fs.readFileSync(path.join(configDir, 'settings.json'), 'utf8')).statusLine?._ccxrayDelegate || null;
  } catch {
    return null;
  }
}

function deriveAlias() {
  const configDir = process.env.CLAUDE_CONFIG_DIR || '';
  const base = path.basename(configDir);
  if (!base || base === '.claude') return 'default';
  if (base.startsWith('.claude-')) return base.slice('.claude-'.length);
  return base;
}

function processInput(raw, outDir, alias) {
  let data;
  try { data = JSON.parse(raw); } catch { return; }

  const rl = data?.rate_limits;
  if (!rl?.five_hour) return;

  fs.mkdirSync(outDir, { recursive: true });

  const id = `claude-${alias}`;
  const snap = {
    id,
    label: alias === 'default' ? 'Claude' : `Claude · ${alias}`,
    provider: 'anthropic',
    planType: null,
    fiveHour: {
      usedPct: rl.five_hour.used_percentage,
      resetsAt: normalizeEpoch(rl.five_hour.resets_at),
    },
    sevenDay: rl.seven_day ? {
      usedPct: rl.seven_day.used_percentage,
      resetsAt: normalizeEpoch(rl.seven_day.resets_at),
    } : null,
    updatedAt: Math.floor(Date.now() / 1000),
  };

  const outPath = path.join(outDir, `${id}.json`);
  const tmpPath = outPath + '.tmp';
  fs.writeFileSync(tmpPath, JSON.stringify(snap, null, 2));
  fs.renameSync(tmpPath, outPath);
}

if (require.main === module) {
  const { outDir, delegate, homeKey, storeHome } = parseArgs(process.argv);
  // --store, when the installer pinned one, also decides where the usage
  // snapshot lands: it names the ccxray home this install belongs to.
  const ccxrayHome = storeHome || process.env.CCXRAY_HOME || path.join(require('node:os').homedir(), '.ccxray');
  const targetDir = outDir || path.join(ccxrayHome, 'usage-status');

  const chunks = [];
  process.stdin.on('data', c => chunks.push(c));
  process.stdin.on('end', () => {
    const raw = Buffer.concat(chunks).toString();
    processInput(raw, targetDir, deriveAlias());

    const delegateCmd = resolveDelegate({ delegate, homeKey, storeHome });
    if (delegateCmd) {
      try {
        execSync(delegateCmd, { input: raw, stdio: ['pipe', 'inherit', 'inherit'], timeout: 10000 });
      } catch { /* delegate failure is non-fatal */ }
    }
  });
}

module.exports = { processInput, resolveDelegate };
