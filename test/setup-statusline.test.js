'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { isStatuslineInstalled, needsMigration, installStatusline, uninstallStatusline, shQuote } = require('../server/statusline-install');
const store = require('../server/statusline-store');

function makeClaudeHome(initialSettings) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-home-'));
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(initialSettings ?? {}, null, 2));
  return dir;
}

function readSettings(claudeHome) {
  return JSON.parse(fs.readFileSync(path.join(claudeHome, 'settings.json'), 'utf8'));
}

function writeSettings(claudeHome, settings) {
  fs.writeFileSync(path.join(claudeHome, 'settings.json'), JSON.stringify(settings, null, 2));
}

describe('shQuote', () => {
  // The security-critical primitive of this change: the prior design was
  // rejected upstream over shell quoting, so prove this one against a real
  // shell rather than trusting the regex by eye.
  const nasty = [
    "it's",
    'a b c',
    '$(touch /tmp/ccxray-shquote-pwned)',
    '`id`',
    "'; touch /tmp/ccxray-shquote-pwned; '",
    'back\\slash',
    'new\nline',
    'tab\there',
    '$HOME ${HOME} $1 $$ $!',
    '"double" \'single\'',
    'unicode ✓ 中文',
    '',
  ];

  for (const value of nasty) {
    it(`round-trips through a real shell: ${JSON.stringify(value)}`, () => {
      const out = execFileSync('sh', ['-c', `printf %s ${shQuote(value)}`], { encoding: 'utf8' });
      assert.equal(out, value);
      assert.equal(fs.existsSync('/tmp/ccxray-shquote-pwned'), false, 'nothing was executed or expanded');
    });
  }

  it('quotes a path containing a space and a quote so it survives as one argv word', () => {
    const p = "/Users/John Doe/it's/adapter.js";
    const out = execFileSync('sh', ['-c', `printf '%s\\n' ${shQuote(p)}`], { encoding: 'utf8' });
    assert.equal(out, `${p}\n`, 'exactly one word came back');
  });
});

describe('installStatusline / uninstallStatusline (sidecar store, no shell re-embedding)', () => {
  let claudeHome, ccxrayHome, env;

  beforeEach(() => {
    claudeHome = makeClaudeHome();
    ccxrayHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ccxray-home-'));
    env = { ...process.env, CCXRAY_HOME: ccxrayHome };
  });

  afterEach(() => {
    fs.rmSync(claudeHome, { recursive: true, force: true });
    fs.rmSync(ccxrayHome, { recursive: true, force: true });
  });

  it('installs with no pre-existing statusLine: canonical command, official `type` field, no store entry', () => {
    const result = installStatusline(claudeHome, env);
    assert.equal(result.status, 'installed');
    assert.equal(result.delegated, null);

    const settings = readSettings(claudeHome);
    assert.equal(settings.statusLine.type, 'command');
    assert.ok(settings.statusLine.command.includes('claude-adapter.js'));
    assert.ok(settings.statusLine.command.includes('--home-key'));
    assert.equal(settings.statusLine._ccxrayDelegate, undefined);
    assert.equal(store.getDelegateByHome(claudeHome, env), null);
  });

  it('installs over a pre-existing command: saves the delegate to the sidecar store, not to settings.json', () => {
    writeSettings(claudeHome, { statusLine: { type: 'command', command: 'sh /Users/x/statusline.sh' } });

    const result = installStatusline(claudeHome, env);
    assert.equal(result.status, 'installed');
    assert.equal(result.delegated, 'sh /Users/x/statusline.sh');

    const settings = readSettings(claudeHome);
    assert.ok(!settings.statusLine.command.includes('statusline.sh'), 'delegate must not appear in the command string at all');
    assert.equal(settings.statusLine._ccxrayDelegate, undefined, 'no custom key either');
    assert.equal(store.getDelegateByHome(claudeHome, env), 'sh /Users/x/statusline.sh');
  });

  it('keeps a shell-metacharacter delegate out of the generated command entirely, and round-trips it byte-identical', () => {
    const marker = path.join(ccxrayHome, 'PWNED');
    const hostile = `sh /tmp/x.sh; touch ${marker} && echo $(whoami) \`id\` "quoted" 'single' \n multiline`;
    writeSettings(claudeHome, { statusLine: { type: 'command', command: hostile } });

    installStatusline(claudeHome, env);
    assert.equal(fs.existsSync(marker), false, 'installing must never execute the delegate');
    assert.equal(store.getDelegateByHome(claudeHome, env), hostile, 'stored verbatim, not re-parsed');

    // The load-bearing assertion: under the designs this replaced, the
    // delegate text was inside `command` (as --delegate "..." or recoverable
    // from _ccxrayDelegate). Here `command` must carry none of it.
    const generated = readSettings(claudeHome).statusLine.command;
    assert.ok(!generated.includes('$('), 'no command substitution in the generated command');
    assert.ok(!generated.includes('/tmp/x.sh'), 'no delegate text at all in the generated command');
    assert.ok(!generated.includes('--delegate'), 'the delegate is not embedded as a flag');

    const uninstalled = uninstallStatusline(claudeHome, env);
    assert.equal(uninstalled.status, 'removed');
    assert.equal(readSettings(claudeHome).statusLine.command, hostile, 'restored exactly, unexecuted');
  });

  it('generates a command a real shell parses back to the exact intended argv, with no expansion', () => {
    writeSettings(claudeHome, { statusLine: { type: 'command', command: 'sh /Users/x/statusline.sh' } });
    installStatusline(claudeHome, env);
    const generated = readSettings(claudeHome).statusLine.command;

    // Ask a real shell to echo each word it parsed the command into.
    const printed = execFileSync('sh', ['-c', `printf '%s\\n' ${generated.replace(/^node /, '')}`], { encoding: 'utf8' })
      .trim().split('\n');
    assert.equal(printed[0], require('../server/statusline-install').ADAPTER_PATH, 'adapter path survives shell parsing as one word');
    assert.equal(printed[1], '--home-key');
    assert.match(printed[2], /^[a-f0-9]{12}$/);
  });

  it('is idempotent: installing twice yields the same command and a single store entry', () => {
    writeSettings(claudeHome, { statusLine: { type: 'command', command: 'sh /Users/x/statusline.sh' } });
    installStatusline(claudeHome, env);
    const first = readSettings(claudeHome).statusLine.command;

    const second = installStatusline(claudeHome, env);
    assert.equal(second.status, 'already');
    assert.equal(readSettings(claudeHome).statusLine.command, first);
    assert.equal(store.getDelegateByHome(claudeHome, env), 'sh /Users/x/statusline.sh', 'not overwritten with its own adapter command');
  });

  it('uninstalls back to the exact original command, then reports not_installed', () => {
    writeSettings(claudeHome, { statusLine: { type: 'command', command: 'sh /Users/x/statusline.sh' } });
    installStatusline(claudeHome, env);

    const result = uninstallStatusline(claudeHome, env);
    assert.equal(result.status, 'removed');
    assert.equal(readSettings(claudeHome).statusLine.command, 'sh /Users/x/statusline.sh');

    const again = uninstallStatusline(claudeHome, env);
    assert.equal(again.status, 'not_installed');
  });

  it('uninstalling an install with no prior command removes statusLine entirely', () => {
    installStatusline(claudeHome, env);
    uninstallStatusline(claudeHome, env);
    assert.equal(readSettings(claudeHome).statusLine, undefined);
  });

  it('survives Claude Code re-serializing settings.json to only {type, command}', () => {
    writeSettings(claudeHome, { statusLine: { type: 'command', command: 'sh /Users/x/statusline.sh' } });
    installStatusline(claudeHome, env);

    // Simulate Claude Code rewriting settings.json through its own schema,
    // dropping anything it doesn't recognize (there is nothing custom left
    // to drop — that's the point).
    const settings = readSettings(claudeHome);
    writeSettings(claudeHome, { statusLine: { type: settings.statusLine.type, command: settings.statusLine.command } });

    const result = uninstallStatusline(claudeHome, env);
    assert.equal(result.status, 'removed');
    assert.equal(readSettings(claudeHome).statusLine.command, 'sh /Users/x/statusline.sh', 'delegate survived because it was never in settings.json to begin with');
  });

  it('migrates a legacy _ccxrayDelegate install: moves the value to the store, strips the custom key', () => {
    writeSettings(claudeHome, {
      statusLine: { type: 'command', command: 'node old/path/claude-adapter.js', _ccxrayDelegate: 'sh /Users/x/statusline.sh' },
    });

    const result = installStatusline(claudeHome, env);
    assert.equal(result.status, 'migrated');
    assert.equal(result.delegated, 'sh /Users/x/statusline.sh');

    const settings = readSettings(claudeHome);
    assert.equal(settings.statusLine._ccxrayDelegate, undefined);
    assert.ok(settings.statusLine.command.includes('--home-key'));
    assert.equal(store.getDelegateByHome(claudeHome, env), 'sh /Users/x/statusline.sh');

    const uninstalled = uninstallStatusline(claudeHome, env);
    assert.equal(readSettings(claudeHome).statusLine.command, 'sh /Users/x/statusline.sh');
    assert.equal(uninstalled.status, 'removed');
  });

  it('migrates a legacy embedded --delegate "cmd" install, including escaped quotes', () => {
    writeSettings(claudeHome, {
      statusLine: { type: 'command', command: 'node old/claude-adapter.js --delegate "sh /Users/x/say \\"hi\\".sh"' },
    });

    const result = installStatusline(claudeHome, env);
    assert.equal(result.status, 'migrated');
    assert.equal(result.delegated, 'sh /Users/x/say "hi".sh');
    assert.equal(store.getDelegateByHome(claudeHome, env), 'sh /Users/x/say "hi".sh');
  });

  it('two Claude homes with different delegates stay independent in the shared store', () => {
    const homeA = claudeHome;
    const homeB = makeClaudeHome({ statusLine: { type: 'command', command: 'sh /Users/x/a.sh' } });
    writeSettings(homeA, { statusLine: { type: 'command', command: 'sh /Users/x/b.sh' } });

    try {
      installStatusline(homeA, env);
      installStatusline(homeB, env);

      uninstallStatusline(homeA, env);
      assert.equal(readSettings(homeA).statusLine.command, 'sh /Users/x/b.sh');
      assert.ok(readSettings(homeB).statusLine.command.includes('claude-adapter'), 'homeB untouched by homeA uninstall');

      uninstallStatusline(homeB, env);
      assert.equal(readSettings(homeB).statusLine.command, 'sh /Users/x/a.sh');
    } finally {
      fs.rmSync(homeB, { recursive: true, force: true });
    }
  });

  it('drift: if the user hand-edits command back to their own script, uninstall is a no-op that also clears the stale store entry', () => {
    writeSettings(claudeHome, { statusLine: { type: 'command', command: 'sh /Users/x/statusline.sh' } });
    installStatusline(claudeHome, env);

    writeSettings(claudeHome, { statusLine: { type: 'command', command: 'sh /Users/x/statusline.sh' } });
    const before = store.getDelegateByHome(claudeHome, env);
    assert.equal(before, 'sh /Users/x/statusline.sh', 'store entry still exists from the earlier install');

    const result = uninstallStatusline(claudeHome, env);
    assert.equal(result.status, 'not_installed');
    assert.equal(readSettings(claudeHome).statusLine.command, 'sh /Users/x/statusline.sh', 'user command left untouched');
    assert.equal(store.getDelegateByHome(claudeHome, env), null, 'stale store entry garbage-collected');
  });

  it('unrelated settings.json keys and statusLine sibling fields survive install and uninstall', () => {
    writeSettings(claudeHome, {
      model: 'sonnet',
      permissions: { defaultMode: 'auto' },
      statusLine: { type: 'command', command: 'sh /Users/x/statusline.sh', padding: 0 },
    });

    installStatusline(claudeHome, env);
    let settings = readSettings(claudeHome);
    assert.equal(settings.model, 'sonnet');
    assert.equal(settings.permissions.defaultMode, 'auto');
    assert.equal(settings.statusLine.padding, 0);

    uninstallStatusline(claudeHome, env);
    settings = readSettings(claudeHome);
    assert.equal(settings.model, 'sonnet');
    assert.equal(settings.statusLine.padding, 0);
    assert.equal(settings.statusLine.command, 'sh /Users/x/statusline.sh');
  });

  it('isStatuslineInstalled recognizes canonical and both legacy forms', () => {
    assert.equal(isStatuslineInstalled(claudeHome), false);

    writeSettings(claudeHome, { statusLine: { type: 'command', command: 'node adapters/claude-adapter.js --home-key abc' } });
    assert.equal(isStatuslineInstalled(claudeHome), true);

    writeSettings(claudeHome, { statusLine: { type: 'command', command: 'node adapters/claude-adapter.js', _ccxrayDelegate: 'x' } });
    assert.equal(isStatuslineInstalled(claudeHome), true);

    writeSettings(claudeHome, { statusLine: { type: 'command', command: 'node adapters/claude-adapter.js --delegate "sh /x.sh"' } });
    assert.equal(isStatuslineInstalled(claudeHome), true);
  });

  it('flags legacy and stale-path installs as needing migration, but not a current one', () => {
    // A v2.x install reads as installed, so without needsMigration() nothing
    // would ever migrate it — it would keep its delegate in Claude's file.
    writeSettings(claudeHome, {
      statusLine: { type: 'command', command: 'node /old/npx-cache/claude-adapter.js', _ccxrayDelegate: 'sh /Users/x/statusline.sh' },
    });
    assert.equal(isStatuslineInstalled(claudeHome), true);
    assert.equal(needsMigration(claudeHome, env), true, 'legacy install must be migratable');

    // npx puts every version in a new cache dir, so an upgrade strands the
    // old adapter path while the key still matches.
    writeSettings(claudeHome, {
      statusLine: { type: 'command', command: `node /old/v1/claude-adapter.js --home-key ${store.homeKey(claudeHome)}` },
    });
    assert.equal(needsMigration(claudeHome, env), true, 'stale adapter path must be migratable');

    installStatusline(claudeHome, env);
    assert.equal(needsMigration(claudeHome, env), false, 'a current install is not stale');
  });

  it('migrating a stale-path install keeps the delegate that the old command pointed at', () => {
    writeSettings(claudeHome, { statusLine: { type: 'command', command: 'sh /Users/x/statusline.sh' } });
    installStatusline(claudeHome, env);
    const key = store.homeKey(claudeHome);

    // Simulate an ccxray upgrade: same key, different adapter path.
    writeSettings(claudeHome, { statusLine: { type: 'command', command: `node /new/npx-cache/claude-adapter.js --home-key ${key}` } });

    const result = installStatusline(claudeHome, env);
    assert.equal(result.status, 'migrated');
    assert.equal(result.delegated, 'sh /Users/x/statusline.sh');
    assert.equal(uninstallStatusline(claudeHome, env).status, 'removed');
    assert.equal(readSettings(claudeHome).statusLine.command, 'sh /Users/x/statusline.sh');
  });

  it('a renamed Claude home still uninstalls to the original command (key travels in the command)', () => {
    writeSettings(claudeHome, { statusLine: { type: 'command', command: 'sh /Users/x/statusline.sh' } });
    installStatusline(claudeHome, env);

    const moved = `${claudeHome}-moved`;
    fs.renameSync(claudeHome, moved);
    claudeHome = moved; // so afterEach cleans up the right directory

    const result = uninstallStatusline(moved, env);
    assert.equal(result.status, 'removed');
    assert.equal(readSettings(moved).statusLine.command, 'sh /Users/x/statusline.sh',
      'recomputing the key from the new path would have missed and deleted statusLine');
  });

  it('legacy --delegate values that are not valid JSON escapes are recovered, not thrown on', () => {
    const cases = [
      ['node a/claude-adapter.js --delegate "sh C:\\path\\to\\s.bat"', 'sh C:\\path\\to\\s.bat'],
      ['node a/claude-adapter.js --delegate "sh -c "echo hi""', 'sh -c "echo hi"'],
      ['node a/claude-adapter.js --delegate "sh /x/say \\"hi\\".sh"', 'sh /x/say "hi".sh'],
    ];

    for (const [command, expected] of cases) {
      const home = makeClaudeHome({ statusLine: { type: 'command', command } });
      try {
        const result = installStatusline(home, env);
        assert.equal(result.delegated, expected, `recovered from: ${command}`);
      } finally {
        fs.rmSync(home, { recursive: true, force: true });
      }
    }
  });

  it('carries the delegate across a change of ccxray home, following the store the command pinned', () => {
    // Installed once with CCXRAY_HOME set, then ccxray is run again without
    // it (or with a different one). The delegate lives in the first store;
    // resolving against the current env alone would silently lose it.
    const otherCcxrayHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ccxray-home-2-'));
    const otherEnv = { ...process.env, CCXRAY_HOME: otherCcxrayHome };

    try {
      writeSettings(claudeHome, { statusLine: { type: 'command', command: 'sh /Users/x/statusline.sh' } });
      installStatusline(claudeHome, env);

      const result = installStatusline(claudeHome, otherEnv);
      assert.equal(result.status, 'migrated');
      assert.equal(result.delegated, 'sh /Users/x/statusline.sh', 'delegate followed the pinned store');

      uninstallStatusline(claudeHome, otherEnv);
      assert.equal(readSettings(claudeHome).statusLine.command, 'sh /Users/x/statusline.sh');
    } finally {
      fs.rmSync(otherCcxrayHome, { recursive: true, force: true });
    }
  });

  it('a corrupt or missing sidecar store never throws — install/uninstall still succeed', () => {
    fs.mkdirSync(ccxrayHome, { recursive: true });
    fs.writeFileSync(store.storePath(env), 'not json');

    writeSettings(claudeHome, { statusLine: { type: 'command', command: 'sh /Users/x/statusline.sh' } });
    assert.doesNotThrow(() => installStatusline(claudeHome, env));
    assert.doesNotThrow(() => uninstallStatusline(claudeHome, env));
  });
});

describe('claude-adapter delegate resolution end-to-end', () => {
  const adapterPath = path.join(__dirname, '../server/adapters/claude-adapter.js');
  let outDir, ccxrayHome, claudeHome;

  beforeEach(() => {
    outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-out-'));
    ccxrayHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ccxray-home-'));
    claudeHome = makeClaudeHome();
  });

  afterEach(() => {
    fs.rmSync(outDir, { recursive: true, force: true });
    fs.rmSync(ccxrayHome, { recursive: true, force: true });
    fs.rmSync(claudeHome, { recursive: true, force: true });
  });

  it('runs the delegate looked up via --home-key from the sidecar store', () => {
    const env = { ...process.env, CCXRAY_HOME: ccxrayHome };
    const delegateScript = path.join(outDir, 'delegate.sh');
    const delegateOut = path.join(outDir, 'delegate-output.txt');
    fs.writeFileSync(delegateScript, `#!/bin/sh\ncat > "${delegateOut}"\n`);
    fs.chmodSync(delegateScript, 0o755);

    const key = store.setDelegate(claudeHome, delegateScript, env);

    const input = JSON.stringify({ rate_limits: { five_hour: { used_percentage: 1, resets_at: 1750000000 } } });
    execFileSync(process.execPath, [adapterPath, '--out-dir', outDir, '--home-key', key], { input, timeout: 5000, env });

    assert.ok(fs.existsSync(delegateOut));
    assert.equal(fs.readFileSync(delegateOut, 'utf8'), input);
  });

  it('falls back to CLAUDE_CONFIG_DIR store lookup when --home-key is absent', () => {
    const env = { ...process.env, CCXRAY_HOME: ccxrayHome, CLAUDE_CONFIG_DIR: claudeHome };
    const delegateScript = path.join(outDir, 'delegate.sh');
    const delegateOut = path.join(outDir, 'delegate-output.txt');
    fs.writeFileSync(delegateScript, `#!/bin/sh\ncat > "${delegateOut}"\n`);
    fs.chmodSync(delegateScript, 0o755);
    store.setDelegate(claudeHome, delegateScript, env);

    const input = JSON.stringify({ rate_limits: { five_hour: { used_percentage: 1, resets_at: 1750000000 } } });
    execFileSync(process.execPath, [adapterPath, '--out-dir', outDir], { input, timeout: 5000, env });

    assert.ok(fs.existsSync(delegateOut));
  });

  it('falls back to legacy _ccxrayDelegate in settings.json when there is no store entry', () => {
    const env = { ...process.env, CCXRAY_HOME: ccxrayHome, CLAUDE_CONFIG_DIR: claudeHome };
    const delegateScript = path.join(outDir, 'delegate.sh');
    const delegateOut = path.join(outDir, 'delegate-output.txt');
    fs.writeFileSync(delegateScript, `#!/bin/sh\ncat > "${delegateOut}"\n`);
    fs.chmodSync(delegateScript, 0o755);
    writeSettings(claudeHome, { statusLine: { type: 'command', command: 'node claude-adapter.js', _ccxrayDelegate: delegateScript } });

    const input = JSON.stringify({ rate_limits: { five_hour: { used_percentage: 1, resets_at: 1750000000 } } });
    execFileSync(process.execPath, [adapterPath, '--out-dir', outDir], { input, timeout: 5000, env });

    assert.ok(fs.existsSync(delegateOut));
  });

  it('with no delegate anywhere, writes the snapshot and exits cleanly without a delegate call', () => {
    const env = { ...process.env, CCXRAY_HOME: ccxrayHome, CLAUDE_CONFIG_DIR: claudeHome };
    const input = JSON.stringify({ rate_limits: { five_hour: { used_percentage: 1, resets_at: 1750000000 } } });
    execFileSync(process.execPath, [adapterPath, '--out-dir', outDir], { input, timeout: 5000, env });

    const files = fs.readdirSync(outDir).filter(f => f.endsWith('.json'));
    assert.equal(files.length, 1);
  });

  it('a --home-key miss does not borrow a different Claude home\'s delegate', () => {
    const env = { ...process.env, CCXRAY_HOME: ccxrayHome, CLAUDE_CONFIG_DIR: claudeHome };
    const delegateScript = path.join(outDir, 'delegate.sh');
    const delegateOut = path.join(outDir, 'delegate-output.txt');
    fs.writeFileSync(delegateScript, `#!/bin/sh\ncat > "${delegateOut}"\n`);
    fs.chmodSync(delegateScript, 0o755);
    // This delegate belongs to CLAUDE_CONFIG_DIR's home, not to the key asked for.
    store.setDelegate(claudeHome, delegateScript, env);

    const input = JSON.stringify({ rate_limits: { five_hour: { used_percentage: 1, resets_at: 1750000000 } } });
    execFileSync(process.execPath, [adapterPath, '--out-dir', outDir, '--home-key', 'ffffffffffff'], { input, timeout: 5000, env });

    assert.equal(fs.existsSync(delegateOut), false, 'a stale key must render nothing, not another account\'s statusline');
  });

  it('the installed command still finds its delegate when CCXRAY_HOME is absent at render time', () => {
    // Claude Code runs statusLine.command with its own environment, which
    // need not carry the CCXRAY_HOME that was set when ccxray installed.
    const installEnv = { ...process.env, CCXRAY_HOME: ccxrayHome };
    const delegateOut = path.join(outDir, 'delegate-output.txt');
    const delegateScript = path.join(outDir, 'delegate.sh');
    fs.writeFileSync(delegateScript, `#!/bin/sh\ncat > "${delegateOut}"\n`);
    fs.chmodSync(delegateScript, 0o755);

    writeSettings(claudeHome, { statusLine: { type: 'command', command: `sh ${delegateScript}` } });
    installStatusline(claudeHome, installEnv);
    const command = readSettings(claudeHome).statusLine.command;

    const renderEnv = { ...process.env };
    delete renderEnv.CCXRAY_HOME;
    const input = JSON.stringify({ rate_limits: { five_hour: { used_percentage: 1, resets_at: 1750000000 } } });
    execFileSync('sh', ['-c', command], { input, timeout: 8000, env: renderEnv });

    assert.ok(fs.existsSync(delegateOut), 'the store location must be pinned in the command');
  });
});
