'use strict';

// Persists the "original statusline command" ccxray takes over on install,
// keyed by Claude home directory, entirely OUTSIDE Claude Code's own
// settings.json.
//
// Why not keep it in Claude's settings.json? Two independent reasons, either
// of which is sufficient:
//   1. It is not ccxray's file. Claude Code owns settings.json and rewrites
//      it for its own reasons; a custom key there survives only as long as
//      whatever serializer touches the file next happens to preserve unknown
//      fields. A `statusLine._ccxrayDelegate` key was observed disappearing
//      in the wild, and while the exact mechanism is unconfirmed, every
//      plausible explanation argues for the same conclusion: don't store
//      your own state in someone else's file.
//   2. The delegate is an arbitrary user-authored shell command. Embedding
//      it as a *value inside* the `command` string means it must survive a
//      shell parse it was never quoted for — and naive quoting (including
//      JSON.stringify) does not escape shell metacharacters, so a delegate
//      containing `$(...)` gets executed rather than passed through.
// Storing it as a plain JSON string value here avoids both: it is read and
// written only via JSON.parse/JSON.stringify, and is only ever consumed as
// the *whole* command handed to execSync — exactly what v2.x already did,
// so this introduces no new execution surface.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { resolveCcxrayHome } = require('./paths');

function storePath(env = process.env) {
  return path.join(resolveCcxrayHome(env), 'statusline.json');
}

// Stable, shell-metacharacter-free identifier for a Claude home directory.
// Resolving symlinks/relative paths first means the same physical home maps
// to the same key however it was spelled on the command line.
//
// The key is also written into the installed command (`--home-key <hex>`),
// which is what lets uninstall find the right entry even if the home has
// since been renamed — recomputing the hash from the new path would miss.
function homeKey(claudeHome) {
  let resolved = claudeHome;
  try { resolved = fs.realpathSync(claudeHome); } catch { /* home may not exist yet */ }
  return crypto.createHash('sha256').update(resolved).digest('hex').slice(0, 12);
}

function readStore(env = process.env) {
  try {
    const parsed = JSON.parse(fs.readFileSync(storePath(env), 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.homes && typeof parsed.homes === 'object') return parsed;
  } catch { /* missing/corrupt store — treat as empty */ }
  return { version: 1, homes: {} };
}

// Write via a uniquely-named temp file + rename so a reader never observes a
// half-written store. Note this is not a lock: two processes writing at the
// same instant can still lose one update. ccxray only writes here from the
// install/uninstall paths, which run sequentially within one CLI invocation.
function writeStore(data, env = process.env) {
  const dir = resolveCcxrayHome(env);
  fs.mkdirSync(dir, { recursive: true });
  const target = storePath(env);
  const tmp = `${target}.tmp-${crypto.randomBytes(6).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, target);
}

// Record the delegate for a Claude home under its current key, dropping any
// older entry that pointed at the same directory (e.g. a reinstall after the
// adapter path changed) so the store doesn't accumulate orphans.
function setDelegate(claudeHome, delegateCmd, env = process.env) {
  const key = homeKey(claudeHome);
  const store = readStore(env);
  for (const [k, entry] of Object.entries(store.homes)) {
    if (k !== key && entry?.claudeHome === claudeHome) delete store.homes[k];
  }
  store.homes[key] = { claudeHome, delegate: delegateCmd, installedAt: Date.now() };
  writeStore(store, env);
  return key;
}

function getDelegateByHome(claudeHome, env = process.env) {
  const store = readStore(env);
  const byKey = store.homes[homeKey(claudeHome)]?.delegate;
  if (byKey) return byKey;
  // Fall back to a recorded path match: covers a home whose realpath now
  // resolves differently than it did at install (a retargeted symlink).
  for (const entry of Object.values(store.homes)) {
    if (entry?.claudeHome === claudeHome && entry.delegate) return entry.delegate;
  }
  return null;
}

function getDelegateByKey(key, env = process.env) {
  const store = readStore(env);
  return store.homes[key]?.delegate || null;
}

// Remove by key when one is known (the installed command carries it, and it
// stays correct even if the directory was renamed), otherwise by directory.
function removeDelegate(claudeHome, env = process.env, key = null) {
  const store = readStore(env);
  const keys = new Set([key, homeKey(claudeHome)].filter(Boolean));
  for (const [k, entry] of Object.entries(store.homes)) {
    if (entry?.claudeHome === claudeHome) keys.add(k);
  }

  let removed = false;
  for (const k of keys) {
    if (k in store.homes) { delete store.homes[k]; removed = true; }
  }
  if (removed) writeStore(store, env);
  return removed;
}

module.exports = { homeKey, setDelegate, getDelegateByHome, getDelegateByKey, removeDelegate, storePath, readStore };
