'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');

const indexPath = path.join(__dirname, '../server/index.js');

function makeClaudeHome(initialSettings) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-home-'));
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(initialSettings ?? {}, null, 2));
  return dir;
}

function runSetup(claudeHome) {
  execFileSync(process.execPath, [indexPath, 'setup-statusline', '--claude-home', claudeHome], { timeout: 5000 });
}

function readSettings(claudeHome) {
  return JSON.parse(fs.readFileSync(path.join(claudeHome, 'settings.json'), 'utf8'));
}

describe('setup-statusline install/uninstall', () => {
  let claudeHome;

  afterEach(() => {
    if (claudeHome) fs.rmSync(claudeHome, { recursive: true, force: true });
  });

  it('embeds a pre-existing statusLine command as --delegate inside `command`, not a custom key', () => {
    claudeHome = makeClaudeHome({
      statusLine: { type: 'command', command: 'sh /Users/shane/.claude/statusline-command.sh' },
    });

    runSetup(claudeHome);

    const settings = readSettings(claudeHome);
    assert.ok(settings.statusLine.command.includes('claude-adapter'));
    assert.ok(settings.statusLine.command.includes('--delegate "sh /Users/shane/.claude/statusline-command.sh"'));
    assert.equal(settings.statusLine._ccxrayDelegate, undefined);
  });

  it('survives Claude Code stripping unrecognized statusLine keys, since there is no custom key to strip', () => {
    claudeHome = makeClaudeHome({
      statusLine: { type: 'command', command: 'sh /Users/shane/.claude/statusline-command.sh' },
    });
    runSetup(claudeHome);

    // Simulate Claude Code re-serializing settings.json through its own
    // schema, keeping only { type, command } and dropping anything else.
    const settings = readSettings(claudeHome);
    const reserialized = { statusLine: { type: settings.statusLine.type, command: settings.statusLine.command } };
    fs.writeFileSync(path.join(claudeHome, 'settings.json'), JSON.stringify(reserialized, null, 2));

    const after = readSettings(claudeHome);
    assert.ok(after.statusLine.command.includes('--delegate'));
  });

  it('running setup-statusline twice is idempotent', () => {
    claudeHome = makeClaudeHome({
      statusLine: { type: 'command', command: 'sh /Users/shane/.claude/statusline-command.sh' },
    });
    runSetup(claudeHome);
    const first = readSettings(claudeHome).statusLine.command;
    runSetup(claudeHome);
    const second = readSettings(claudeHome).statusLine.command;
    assert.equal(first, second);
  });

  it('installing with no pre-existing statusLine leaves no --delegate flag', () => {
    claudeHome = makeClaudeHome({});
    runSetup(claudeHome);
    const settings = readSettings(claudeHome);
    assert.ok(settings.statusLine.command.includes('claude-adapter'));
    assert.ok(!settings.statusLine.command.includes('--delegate'));
  });

  it('uninstall restores the original delegate command encoded via --delegate', () => {
    claudeHome = makeClaudeHome({
      statusLine: { type: 'command', command: 'sh /Users/shane/.claude/statusline-command.sh' },
    });
    runSetup(claudeHome);
    assert.ok(readSettings(claudeHome).statusLine.command.includes('--delegate'));

    const src = fs.readFileSync(indexPath, 'utf8');
    const uninstallSrc = src.match(/function uninstallStatusline[\s\S]*?\n}\n/)[0];
    const uninstallStatusline = new Function('fs', 'path', `${uninstallSrc}\nreturn uninstallStatusline;`)(fs, path);
    const result = uninstallStatusline(claudeHome);

    assert.equal(result.status, 'removed');
    assert.equal(readSettings(claudeHome).statusLine.command, 'sh /Users/shane/.claude/statusline-command.sh');
  });

  it('uninstall restores the delegate from a legacy _ccxrayDelegate field', () => {
    claudeHome = makeClaudeHome({
      statusLine: {
        type: 'command',
        command: 'node server/adapters/claude-adapter.js',
        _ccxrayDelegate: 'sh /Users/shane/.claude/statusline-command.sh',
      },
    });

    const src = fs.readFileSync(indexPath, 'utf8');
    const uninstallSrc = src.match(/function uninstallStatusline[\s\S]*?\n}\n/)[0];
    const uninstallStatusline = new Function('fs', 'path', `${uninstallSrc}\nreturn uninstallStatusline;`)(fs, path);
    const result = uninstallStatusline(claudeHome);

    assert.equal(result.status, 'removed');
    const settings = readSettings(claudeHome);
    assert.equal(settings.statusLine.command, 'sh /Users/shane/.claude/statusline-command.sh');
    assert.equal(settings.statusLine._ccxrayDelegate, undefined);
  });
});
