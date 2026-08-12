'use strict';

// Install/uninstall ccxray's Claude Code statusline adapter. Extracted from
// index.js so these can be unit-tested by `require`, not by string-scraping
// function bodies out of the CLI entry point.
//
// See statusline-store.js for why the delegate command (the user's own
// pre-existing statusLine.command, which ccxray re-invokes so its takeover
// stays invisible) is persisted in ccxray's own store rather than in
// Claude's settings.json.

const fs = require('fs');
const path = require('path');
const { resolveCcxrayHome } = require('./paths');
const store = require('./statusline-store');

const ADAPTER_PATH = path.join(__dirname, 'adapters/claude-adapter.js');

// POSIX single-quote escaping: safe for arbitrary bytes, since inside single
// quotes a shell treats everything literally except an embedded quote, which
// is spliced out and re-added as an escaped literal.
function shQuote(str) {
  return `'${String(str).replace(/'/g, `'\\''`)}'`;
}

// The command written into Claude Code's settings.json. Everything in it is
// either ccxray-owned (the adapter path, single-quoted so a home directory
// with a space still works) or structurally inert (`key` is 12 hex chars),
// so no user-authored text is ever parsed by the shell that runs it.
//
// The store location is pinned only when it isn't the default: the adapter
// resolves ~/.ccxray on its own, but a user who set CCXRAY_HOME at install
// time would otherwise silently lose their statusline if Claude Code ran the
// command without that variable set.
function buildCommand(key, env = process.env) {
  const parts = [`node ${shQuote(ADAPTER_PATH)} --home-key ${key}`];
  if (env.CCXRAY_HOME) parts.push(`--store ${shQuote(resolveCcxrayHome(env))}`);
  return parts.join(' ');
}

function readHomeKey(command) {
  return command.match(/--home-key\s+([a-f0-9]+)/)?.[1] || null;
}

// The store an existing install pinned, if any. Needed when migrating: the
// delegate lives wherever the *previous* install put it, which is not
// necessarily the ccxray home this process is running with.
function readStoreHome(command) {
  const match = command.match(/--store\s+'((?:[^']|'\\'')*)'/);
  return match ? match[1].replace(/'\\''/g, "'") : null;
}

// Look a delegate up the way the existing command says to: its pinned store
// first, then this process's store, then the legacy encodings.
function recoverDelegate(existingCmd, statusLine, claudeHome, env) {
  const priorKey = readHomeKey(existingCmd);
  const priorStore = readStoreHome(existingCmd);

  if (priorKey && priorStore) {
    const fromPinned = store.getDelegateByKey(priorKey, { ...env, CCXRAY_HOME: priorStore });
    if (fromPinned) return fromPinned;
  }
  if (priorKey) {
    const fromKey = store.getDelegateByKey(priorKey, env);
    if (fromKey) return fromKey;
  }
  return store.getDelegateByHome(claudeHome, env) || readLegacyDelegate(existingCmd, statusLine);
}

// Recover a delegate from the two formats older installs used:
//   - `statusLine._ccxrayDelegate`, a sibling key (v2.1–v2.3.1)
//   - a `--delegate "cmd"` flag inside `command` (pre-v2.1, never released
//     on main — it was squashed away — but reachable by anyone who installed
//     from that branch, and upstream still parses it)
//
// Matching greedily to the last quote is deliberate: it mirrors what upstream
// shipped, and it is what correctly recovers a value containing unescaped
// inner quotes (`sh -c "echo hi"`) that a stricter escape-aware pattern would
// truncate. The flag was always written last, so there is nothing after it to
// over-capture.
function readLegacyDelegate(command, statusLine) {
  const match = command.match(/--delegate\s+"(.+)"/);
  if (match) return decodeLegacyDelegate(match[1]);
  return statusLine?._ccxrayDelegate || null;
}

// That writer was abandoned precisely because its quoting was unsound, so the
// payload may or may not be valid JSON. Decode it when it parses, take it
// literally when it doesn't — never throw, or a user with an odd delegate
// (a Windows path, a stray backslash) could not even uninstall.
function decodeLegacyDelegate(raw) {
  try { return JSON.parse(`"${raw}"`); } catch { return raw; }
}

function readSettings(claudeHome) {
  try { return JSON.parse(fs.readFileSync(path.join(claudeHome, 'settings.json'), 'utf8')); } catch { return null; }
}

function isStatuslineInstalled(claudeHome) {
  return (readSettings(claudeHome)?.statusLine?.command || '').includes('claude-adapter');
}

// True when this home runs ccxray's adapter but not in the form this version
// installs: an older ccxray that kept the delegate in Claude's settings.json,
// or an install whose adapter path has since moved (npx puts each version in
// a different cache directory, so an upgrade strands the old path).
//
// Callers use this to repair such installs without re-prompting — the user
// already consented when they installed; migrating is not a new decision.
function needsMigration(claudeHome, env = process.env) {
  const settings = readSettings(claudeHome);
  const cmd = settings?.statusLine?.command || '';
  if (!cmd.includes('claude-adapter')) return false;
  const key = readHomeKey(cmd);
  return cmd !== buildCommand(key || store.homeKey(claudeHome), env);
}

function installStatusline(claudeHome, env = process.env) {
  const settingsPath = path.join(claudeHome, 'settings.json');
  const key = store.homeKey(claudeHome);
  const canonicalCmd = buildCommand(key, env);

  const settings = readSettings(claudeHome) || {};
  if (!settings.statusLine) settings.statusLine = {};

  const existing = settings.statusLine.command || '';

  if (existing.includes('claude-adapter')) {
    if (existing === canonicalCmd) return { status: 'already' };

    // ccxray's adapter already, but from an older version, a moved path, or
    // a different ccxray home. Carry the delegate forward from wherever the
    // existing command says it was put.
    const priorKey = readHomeKey(existing);
    const delegate = recoverDelegate(existing, settings.statusLine, claudeHome, env);

    if (delegate) {
      store.removeDelegate(claudeHome, env, priorKey);
      store.setDelegate(claudeHome, delegate, env);
    }
    settings.statusLine = { ...settings.statusLine, type: 'command', command: canonicalCmd };
    delete settings.statusLine._ccxrayDelegate;
    fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n');
    return { status: 'migrated', delegated: delegate || null };
  }

  if (existing) store.setDelegate(claudeHome, existing, env);
  else store.removeDelegate(claudeHome, env);

  settings.statusLine = { ...settings.statusLine, type: 'command', command: canonicalCmd };
  delete settings.statusLine._ccxrayDelegate;
  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n');
  return { status: 'installed', delegated: existing || null };
}

function uninstallStatusline(claudeHome, env = process.env) {
  const settingsPath = path.join(claudeHome, 'settings.json');
  const settings = readSettings(claudeHome);
  if (!settings) return { status: 'not_installed' };

  const cmd = settings.statusLine?.command || '';
  if (!cmd.includes('claude-adapter')) {
    // Not currently pointed at ccxray (possibly hand-edited back) — nothing
    // to restore, but drop any stale store entry so it doesn't leak.
    store.removeDelegate(claudeHome, env);
    return { status: 'not_installed' };
  }

  // The key and store embedded in the command are the authoritative lookup:
  // they still resolve after the home directory has been renamed, or when
  // ccxray is running against a different ccxray home than it installed with,
  // where recomputing from the current path/env would not.
  const priorKey = readHomeKey(cmd);
  const delegate = recoverDelegate(cmd, settings.statusLine, claudeHome, env);

  if (delegate) settings.statusLine = { ...settings.statusLine, command: delegate };
  else delete settings.statusLine;

  if (settings.statusLine) delete settings.statusLine._ccxrayDelegate;
  store.removeDelegate(claudeHome, env, priorKey);
  // Also clear the entry from a store this install pinned, so uninstalling
  // never leaves the delegate behind in a different ccxray home.
  const priorStore = readStoreHome(cmd);
  if (priorStore) store.removeDelegate(claudeHome, { ...env, CCXRAY_HOME: priorStore }, priorKey);
  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n');
  return { status: 'removed' };
}

module.exports = {
  isStatuslineInstalled,
  needsMigration,
  installStatusline,
  uninstallStatusline,
  ADAPTER_PATH,
  shQuote,
  buildCommand,
};
