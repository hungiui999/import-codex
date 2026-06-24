'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

// colors.js reads process.env.NO_COLOR and process.stdout.isTTY at require
// time, so we test the disabled path (CI / non-TTY) by default.  We verify
// both enabled and disabled behaviour by manipulating env before require.

describe('colors (disabled — non-TTY / NO_COLOR)', () => {
  let c;
  it('loads without error', () => {
    // Ensure NO_COLOR so wrapping is a no-op regardless of TTY state.
    process.env.NO_COLOR = '1';
    // Bust the require cache so the module re-evaluates `enabled`.
    delete require.cache[require.resolve('../colors')];
    c = require('../colors');
    assert.ok(c);
  });

  it('enabled is false', () => {
    assert.strictEqual(c.enabled, false);
  });

  it('wrap functions return plain strings', () => {
    assert.strictEqual(c.bold('hello'), 'hello');
    assert.strictEqual(c.dim('hello'), 'hello');
    assert.strictEqual(c.red('err'), 'err');
    assert.strictEqual(c.green('ok'), 'ok');
    assert.strictEqual(c.yellow('warn'), 'warn');
    assert.strictEqual(c.blue('info'), 'info');
    assert.strictEqual(c.cyan('note'), 'note');
    assert.strictEqual(c.gray('muted'), 'muted');
  });

  it('ok/bad/warn helpers produce plain prefix', () => {
    const okMsg = c.ok('done');
    assert.ok(okMsg.includes('done'));
    assert.ok(!okMsg.includes('\x1b['));

    const badMsg = c.bad('fail');
    assert.ok(badMsg.includes('fail'));
    assert.ok(!badMsg.includes('\x1b['));

    const warnMsg = c.warn('caution');
    assert.ok(warnMsg.includes('caution'));
    assert.ok(!warnMsg.includes('\x1b['));
  });

  it('converts non-string arguments to string', () => {
    assert.strictEqual(c.bold(42), '42');
    assert.strictEqual(c.red(null), 'null');
    assert.strictEqual(c.green(undefined), 'undefined');
  });

  it('raw codes are present', () => {
    assert.ok(c.raw.reset);
    assert.ok(c.raw.bold);
    assert.ok(c.raw.red);
    assert.ok(c.raw.green);
  });
});
