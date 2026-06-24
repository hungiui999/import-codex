'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const core = require('../importer-core');
const {
  decodeJwtPayload,
  parseCodexFile,
  expandInputs,
  expandUploads,
  mergeEntries,
  loadDb,
  saveDb,
  backupDb,
  parseUploads,
  _internals: { mapWithConcurrency, flattenCodexShape, stripBom, cleanToken },
} = core;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'importer-test-'));
}

function cleanupDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (_) { /* best-effort */ }
}

// Build a minimal JWT with arbitrary payload (no signature verification).
function fakeJwt(payload) {
  const header = Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.fakesig`;
}

// ---------------------------------------------------------------------------
// stripBom / cleanToken
// ---------------------------------------------------------------------------

describe('stripBom', () => {
  it('removes UTF-8 BOM', () => {
    assert.strictEqual(stripBom('\uFEFFhello'), 'hello');
  });
  it('returns string unchanged if no BOM', () => {
    assert.strictEqual(stripBom('hello'), 'hello');
  });
  it('handles empty string', () => {
    assert.strictEqual(stripBom(''), '');
  });
  it('returns non-string as-is', () => {
    assert.strictEqual(stripBom(null), null);
    assert.strictEqual(stripBom(undefined), undefined);
  });
});

describe('cleanToken', () => {
  it('trims whitespace and BOM', () => {
    assert.strictEqual(cleanToken('\uFEFF  eyJabc  \n'), 'eyJabc');
  });
  it('returns non-string as-is', () => {
    assert.strictEqual(cleanToken(42), 42);
    assert.strictEqual(cleanToken(null), null);
  });
});

// ---------------------------------------------------------------------------
// decodeJwtPayload
// ---------------------------------------------------------------------------

describe('decodeJwtPayload', () => {
  it('decodes a valid JWT payload', () => {
    const payload = { sub: '123', email: 'a@b.com' };
    const jwt = fakeJwt(payload);
    const result = decodeJwtPayload(jwt);
    assert.deepStrictEqual(result, payload);
  });

  it('returns null for non-string input', () => {
    assert.strictEqual(decodeJwtPayload(null), null);
    assert.strictEqual(decodeJwtPayload(42), null);
    assert.strictEqual(decodeJwtPayload(undefined), null);
  });

  it('returns null for malformed JWT (less than 2 parts)', () => {
    assert.strictEqual(decodeJwtPayload('onlyonepart'), null);
  });

  it('returns null for invalid base64 payload', () => {
    assert.strictEqual(decodeJwtPayload('aaa.!!!invalid.ccc'), null);
  });

  it('returns null for non-JSON payload', () => {
    const header = Buffer.from('{}').toString('base64url');
    const body = Buffer.from('not json').toString('base64url');
    assert.strictEqual(decodeJwtPayload(`${header}.${body}.sig`), null);
  });

  it('handles base64url padding correctly', () => {
    // Payload with length that needs padding
    const payload = { x: 'a' };
    const jwt = fakeJwt(payload);
    assert.deepStrictEqual(decodeJwtPayload(jwt), payload);
  });
});

// ---------------------------------------------------------------------------
// flattenCodexShape
// ---------------------------------------------------------------------------

describe('flattenCodexShape', () => {
  it('returns flat for a plain object', () => {
    const data = { access_token: 'at', refresh_token: 'rt' };
    const result = flattenCodexShape(data);
    assert.deepStrictEqual(result.flat, data);
  });

  it('handles array input — takes first valid object', () => {
    const arr = [null, { access_token: 'at', refresh_token: 'rt' }];
    const result = flattenCodexShape(arr);
    assert.ok(result.flat);
    assert.strictEqual(result.flat.access_token, 'at');
  });

  it('returns error for empty array', () => {
    const result = flattenCodexShape([]);
    assert.ok(result.error);
  });

  it('returns error for array with no valid objects', () => {
    const result = flattenCodexShape([null, 'string', 42]);
    assert.ok(result.error);
  });

  it('handles accounts[] wrapper (openai platform)', () => {
    const data = {
      accounts: [
        {
          platform: 'openai',
          credentials: { access_token: 'at', refresh_token: 'rt' },
          extra: { email: 'test@example.com' },
        },
      ],
    };
    const result = flattenCodexShape(data);
    assert.ok(result.flat);
    assert.strictEqual(result.flat.access_token, 'at');
    assert.strictEqual(result.flat.email, 'test@example.com');
  });

  it('handles accounts[] wrapper with codex type', () => {
    const data = {
      accounts: [
        {
          type: 'codex',
          credentials: { access_token: 'at', refresh_token: 'rt' },
        },
      ],
    };
    const result = flattenCodexShape(data);
    assert.ok(result.flat);
    assert.strictEqual(result.flat.access_token, 'at');
  });

  it('returns error when accounts[] has no matching entry', () => {
    const data = {
      accounts: [{ platform: 'other', credentials: {} }],
    };
    const result = flattenCodexShape(data);
    assert.ok(result.error);
  });

  it('handles tokens wrapper (Codex CLI auth.json)', () => {
    const data = {
      tokens: { access_token: 'at', refresh_token: 'rt', account_id: 'acc1' },
      email: 'cli@example.com',
    };
    const result = flattenCodexShape(data);
    assert.ok(result.flat);
    assert.strictEqual(result.flat.access_token, 'at');
    assert.strictEqual(result.flat.email, 'cli@example.com');
  });
});

// ---------------------------------------------------------------------------
// parseCodexFile
// ---------------------------------------------------------------------------

describe('parseCodexFile', () => {
  it('parses a valid codex JSON with all fields', () => {
    const json = JSON.stringify({
      access_token: 'eyJ_access',
      refresh_token: 'eyJ_refresh_12345678',
      email: 'user@example.com',
      account_id: '00000000-0000-0000-0000-000000000000',
      expired: '2026-06-01T20:53:27Z',
    });
    const result = parseCodexFile(json);
    assert.ok(!result.error, `unexpected error: ${result.error}`);
    assert.ok(result.entry);
    assert.strictEqual(result.entry.provider, 'codex');
    assert.strictEqual(result.entry.authType, 'oauth');
    assert.strictEqual(result.entry.accessToken, 'eyJ_access');
    assert.strictEqual(result.entry.refreshToken, 'eyJ_refresh_12345678');
    assert.strictEqual(result.entry.email, 'user@example.com');
    assert.strictEqual(result.entry.isActive, true);
    assert.ok(result.entry.id); // UUID generated
    assert.ok(result.source);
    assert.strictEqual(result.source.email, 'user@example.com');
    assert.strictEqual(result.source.refreshTail, '12345678');
  });

  it('returns error for invalid JSON', () => {
    const result = parseCodexFile('not json');
    assert.ok(result.error);
    assert.ok(result.error.includes('JSON'));
  });

  it('returns error for missing access_token', () => {
    const result = parseCodexFile(JSON.stringify({ refresh_token: 'rt' }));
    assert.ok(result.error);
    assert.ok(result.error.includes('access_token'));
  });

  it('returns error for missing refresh_token', () => {
    const result = parseCodexFile(JSON.stringify({ access_token: 'at' }));
    assert.ok(result.error);
    assert.ok(result.error.includes('refresh_token'));
  });

  it('tolerates UTF-8 BOM', () => {
    const json = '\uFEFF' + JSON.stringify({
      access_token: 'at',
      refresh_token: 'rt12345678',
    });
    const result = parseCodexFile(json);
    assert.ok(!result.error);
    assert.strictEqual(result.entry.accessToken, 'at');
  });

  it('decodes JWT claims from id_token for email/plan', () => {
    const idToken = fakeJwt({
      'https://api.openai.com/profile': {
        email: 'jwt@example.com',
        email_verified: true,
      },
      'https://api.openai.com/auth': {
        chatgpt_account_id: 'acct-123',
        chatgpt_plan_type: 'plus',
      },
    });
    const json = JSON.stringify({
      id_token: idToken,
      access_token: 'at_value',
      refresh_token: 'rt_value_12345678',
    });
    const result = parseCodexFile(json);
    assert.ok(!result.error);
    assert.strictEqual(result.entry.email, 'jwt@example.com');
    assert.strictEqual(result.entry.name, 'jwt@example.com');
    assert.strictEqual(result.source.chatgptPlanType, 'plus');
    assert.strictEqual(result.source.chatgptAccountId, 'acct-123');
  });

  it('falls back to top-level email when JWT has none', () => {
    const json = JSON.stringify({
      access_token: 'at',
      refresh_token: 'rt12345678',
      email: 'fallback@example.com',
    });
    const result = parseCodexFile(json);
    assert.ok(!result.error);
    assert.strictEqual(result.entry.email, 'fallback@example.com');
  });

  it('uses camelCase field names (accessToken, refreshToken)', () => {
    const json = JSON.stringify({
      accessToken: 'at_camel',
      refreshToken: 'rt_camel_12345678',
    });
    const result = parseCodexFile(json);
    assert.ok(!result.error);
    assert.strictEqual(result.entry.accessToken, 'at_camel');
    assert.strictEqual(result.entry.refreshToken, 'rt_camel_12345678');
  });

  it('computes expiresAt from last_refresh + 10 days', () => {
    const json = JSON.stringify({
      access_token: 'at',
      refresh_token: 'rt12345678',
      last_refresh: '2026-01-01T00:00:00Z',
    });
    const result = parseCodexFile(json);
    assert.ok(!result.error);
    const exp = new Date(result.entry.expiresAt);
    const expected = new Date('2026-01-11T00:00:00Z');
    assert.strictEqual(exp.toISOString(), expected.toISOString());
  });

  it('accepts numeric epoch for expired field (seconds)', () => {
    const epoch = Math.floor(new Date('2026-06-01T00:00:00Z').getTime() / 1000);
    const json = JSON.stringify({
      access_token: 'at',
      refresh_token: 'rt12345678',
      expired: epoch,
    });
    const result = parseCodexFile(json);
    assert.ok(!result.error);
    assert.strictEqual(result.entry.expiresAt, '2026-06-01T00:00:00.000Z');
  });

  it('accepts numeric epoch for expired field (milliseconds)', () => {
    const epochMs = new Date('2026-06-01T00:00:00Z').getTime();
    const json = JSON.stringify({
      access_token: 'at',
      refresh_token: 'rt12345678',
      expired: epochMs,
    });
    const result = parseCodexFile(json);
    assert.ok(!result.error);
    assert.strictEqual(result.entry.expiresAt, '2026-06-01T00:00:00.000Z');
  });

  it('returns error for empty string input', () => {
    const result = parseCodexFile('');
    assert.ok(result.error);
  });

  it('returns error for non-object JSON (string)', () => {
    const result = parseCodexFile('"just a string"');
    assert.ok(result.error);
  });

  it('handles accounts wrapper shape', () => {
    const json = JSON.stringify({
      accounts: [
        {
          platform: 'openai',
          credentials: {
            access_token: 'at_acct',
            refresh_token: 'rt_acct_12345678',
          },
          extra: { email: 'acct@example.com' },
        },
      ],
    });
    const result = parseCodexFile(json);
    assert.ok(!result.error, `unexpected error: ${result.error}`);
    assert.strictEqual(result.entry.accessToken, 'at_acct');
    assert.strictEqual(result.entry.email, 'acct@example.com');
  });

  it('defaults chatgptPlanType to free when not in JWT', () => {
    const json = JSON.stringify({
      access_token: 'at',
      refresh_token: 'rt12345678',
    });
    const result = parseCodexFile(json);
    assert.ok(!result.error);
    assert.strictEqual(
      result.entry.providerSpecificData.chatgptPlanType,
      'free'
    );
  });
});

// ---------------------------------------------------------------------------
// expandInputs
// ---------------------------------------------------------------------------

describe('expandInputs', () => {
  let dir;
  beforeEach(() => { dir = tmpDir(); });
  afterEach(() => cleanupDir(dir));

  it('returns empty array for empty inputs', () => {
    assert.deepStrictEqual(expandInputs([]), []);
    assert.deepStrictEqual(expandInputs(null), []);
    assert.deepStrictEqual(expandInputs(undefined), []);
  });

  it('returns empty for non-existent paths', () => {
    assert.deepStrictEqual(expandInputs(['/nonexistent/path']), []);
  });

  it('collects .json files from a directory', () => {
    fs.writeFileSync(path.join(dir, 'a.json'), '{}');
    fs.writeFileSync(path.join(dir, 'b.json'), '{}');
    fs.writeFileSync(path.join(dir, 'c.txt'), 'nope');
    const files = expandInputs([dir]);
    assert.strictEqual(files.length, 2);
    assert.ok(files.every((f) => f.endsWith('.json')));
  });

  it('collects .zip files from a directory', () => {
    fs.writeFileSync(path.join(dir, 'bundle.zip'), Buffer.alloc(0));
    const files = expandInputs([dir]);
    assert.strictEqual(files.length, 1);
    assert.ok(files[0].endsWith('.zip'));
  });

  it('recursively walks subdirectories', () => {
    const sub = path.join(dir, 'sub');
    fs.mkdirSync(sub);
    fs.writeFileSync(path.join(sub, 'nested.json'), '{}');
    const files = expandInputs([dir]);
    assert.strictEqual(files.length, 1);
    assert.ok(files[0].includes('nested.json'));
  });

  it('deduplicates files', () => {
    const file = path.join(dir, 'dup.json');
    fs.writeFileSync(file, '{}');
    const files = expandInputs([file, file, dir]);
    assert.strictEqual(files.length, 1);
  });

  it('handles individual file paths', () => {
    const file = path.join(dir, 'single.json');
    fs.writeFileSync(file, '{}');
    const files = expandInputs([file]);
    assert.strictEqual(files.length, 1);
    assert.strictEqual(files[0], path.resolve(file));
  });

  it('skips null/undefined entries in inputs array', () => {
    fs.writeFileSync(path.join(dir, 'ok.json'), '{}');
    const files = expandInputs([null, undefined, '', dir]);
    assert.strictEqual(files.length, 1);
  });
});

// ---------------------------------------------------------------------------
// expandUploads
// ---------------------------------------------------------------------------

describe('expandUploads', () => {
  it('passes through JSON text uploads', () => {
    const { uploads, errors } = expandUploads([
      { name: 'a.json', text: '{"a":1}' },
    ]);
    assert.strictEqual(uploads.length, 1);
    assert.strictEqual(uploads[0].text, '{"a":1}');
    assert.strictEqual(errors.length, 0);
  });

  it('skips items without valid name', () => {
    const { uploads } = expandUploads([
      null,
      { text: 'orphan' },
      { name: 123, text: 'bad' },
    ]);
    assert.strictEqual(uploads.length, 0);
  });

  it('reports error for invalid base64 zip', () => {
    const { uploads, errors } = expandUploads([
      { name: 'bad.zip', zip: '!!!notbase64!!!' },
    ]);
    // The Buffer.from with 'base64' doesn't throw for bad input in Node,
    // but readZipEntries will fail on the result.
    assert.ok(uploads.length === 0 || errors.length > 0);
  });

  it('returns empty for null/undefined input', () => {
    const { uploads, errors } = expandUploads(null);
    assert.strictEqual(uploads.length, 0);
    assert.strictEqual(errors.length, 0);
  });

  it('handles empty array', () => {
    const { uploads, errors } = expandUploads([]);
    assert.strictEqual(uploads.length, 0);
    assert.strictEqual(errors.length, 0);
  });
});

// ---------------------------------------------------------------------------
// mergeEntries
// ---------------------------------------------------------------------------

describe('mergeEntries', () => {
  it('adds new entries to empty db', () => {
    const db = { providerConnections: [] };
    const entries = [
      { name: 'a@test.com', accessToken: 'at1', provider: 'codex', priority: 0 },
      { name: 'b@test.com', accessToken: 'at2', provider: 'codex', priority: 0 },
    ];
    const result = mergeEntries(db, entries);
    assert.strictEqual(result.added, 2);
    assert.strictEqual(result.skipped, 0);
    assert.strictEqual(db.providerConnections.length, 2);
    assert.strictEqual(db.providerConnections[0].priority, 1);
    assert.strictEqual(db.providerConnections[1].priority, 2);
  });

  it('skips duplicate by email (case-insensitive)', () => {
    const db = {
      providerConnections: [
        { name: 'Existing@Test.Com', accessToken: 'old', provider: 'codex', priority: 1 },
      ],
    };
    const entries = [
      { name: 'existing@test.com', accessToken: 'new', provider: 'codex', priority: 0 },
    ];
    const result = mergeEntries(db, entries);
    assert.strictEqual(result.added, 0);
    // refreshOnDuplicate is true by default, so it refreshes
    assert.strictEqual(result.refreshed, 1);
    assert.strictEqual(result.skippedOnly, 0);
  });

  it('skips duplicate by accessToken', () => {
    const db = {
      providerConnections: [
        { name: 'other@test.com', accessToken: 'same_token', provider: 'codex', priority: 1 },
      ],
    };
    const entries = [
      { name: 'new@test.com', accessToken: 'same_token', provider: 'codex', priority: 0 },
    ];
    const result = mergeEntries(db, entries);
    assert.strictEqual(result.added, 0);
    assert.strictEqual(result.refreshed, 1);
  });

  it('refreshes token on duplicate when refreshOnDuplicate=true', () => {
    const db = {
      providerConnections: [
        {
          name: 'a@test.com',
          accessToken: 'old_at',
          refreshToken: 'old_rt',
          expiresAt: '2025-01-01',
          provider: 'codex',
          priority: 1,
          providerSpecificData: { chatgptPlanType: 'free' },
        },
      ],
    };
    const entries = [
      {
        name: 'a@test.com',
        accessToken: 'new_at',
        refreshToken: 'new_rt',
        expiresAt: '2026-01-01',
        provider: 'codex',
        priority: 0,
        providerSpecificData: { chatgptPlanType: 'plus' },
      },
    ];
    const result = mergeEntries(db, entries, { refreshOnDuplicate: true });
    assert.strictEqual(result.refreshed, 1);
    assert.strictEqual(result.added, 0);
    assert.strictEqual(db.providerConnections[0].accessToken, 'new_at');
    assert.strictEqual(db.providerConnections[0].refreshToken, 'new_rt');
    assert.strictEqual(
      db.providerConnections[0].providerSpecificData.chatgptPlanType,
      'plus'
    );
  });

  it('does not refresh when refreshOnDuplicate=false', () => {
    const db = {
      providerConnections: [
        { name: 'a@test.com', accessToken: 'old', provider: 'codex', priority: 1 },
      ],
    };
    const entries = [
      { name: 'a@test.com', accessToken: 'new', provider: 'codex', priority: 0 },
    ];
    const result = mergeEntries(db, entries, { refreshOnDuplicate: false });
    assert.strictEqual(result.refreshed, 0);
    assert.strictEqual(result.skippedOnly, 1);
    assert.strictEqual(db.providerConnections[0].accessToken, 'old');
  });

  it('appends priority after existing max', () => {
    const db = {
      providerConnections: [
        { name: 'x', accessToken: 'x', provider: 'codex', priority: 10 },
      ],
    };
    const entries = [
      { name: 'new@test.com', accessToken: 'new', provider: 'codex', priority: 0 },
    ];
    mergeEntries(db, entries);
    assert.strictEqual(db.providerConnections[1].priority, 11);
  });

  it('initializes providerConnections if missing', () => {
    const db = {};
    const entries = [
      { name: 'a@test.com', accessToken: 'at', provider: 'codex', priority: 0 },
    ];
    const result = mergeEntries(db, entries);
    assert.strictEqual(result.added, 1);
    assert.ok(Array.isArray(db.providerConnections));
  });

  it('handles skipDuplicates=false (adds all)', () => {
    const db = {
      providerConnections: [
        { name: 'a@test.com', accessToken: 'at', provider: 'codex', priority: 1 },
      ],
    };
    const entries = [
      { name: 'a@test.com', accessToken: 'at', provider: 'codex', priority: 0 },
    ];
    const result = mergeEntries(db, entries, { skipDuplicates: false });
    assert.strictEqual(result.added, 1);
    assert.strictEqual(db.providerConnections.length, 2);
  });
});

// ---------------------------------------------------------------------------
// mapWithConcurrency
// ---------------------------------------------------------------------------

describe('mapWithConcurrency', () => {
  it('maps all items with concurrency 1', async () => {
    const items = [1, 2, 3, 4, 5];
    const results = await mapWithConcurrency(items, 1, async (x) => x * 2);
    assert.deepStrictEqual(results, [2, 4, 6, 8, 10]);
  });

  it('maps all items with concurrency greater than length', async () => {
    const items = [10, 20];
    const results = await mapWithConcurrency(items, 100, async (x) => x + 1);
    assert.deepStrictEqual(results, [11, 21]);
  });

  it('handles empty array', async () => {
    const results = await mapWithConcurrency([], 5, async (x) => x);
    assert.deepStrictEqual(results, []);
  });

  it('preserves order regardless of completion order', async () => {
    const items = [3, 1, 2];
    const results = await mapWithConcurrency(items, 3, async (x) => {
      await new Promise((r) => setTimeout(r, x * 10));
      return x;
    });
    assert.deepStrictEqual(results, [3, 1, 2]);
  });

  it('passes index as second argument', async () => {
    const items = ['a', 'b', 'c'];
    const results = await mapWithConcurrency(items, 2, async (_, i) => i);
    assert.deepStrictEqual(results, [0, 1, 2]);
  });
});

// ---------------------------------------------------------------------------
// loadDb / saveDb / backupDb (JSON backend only — no SQLite in test env)
// ---------------------------------------------------------------------------

describe('loadDb (JSON backend)', () => {
  let dir;
  beforeEach(() => { dir = tmpDir(); });
  afterEach(() => cleanupDir(dir));

  it('returns default empty structure for non-existent file', () => {
    const db = loadDb(path.join(dir, 'nothere.json'));
    assert.ok(Array.isArray(db.providerConnections));
    assert.strictEqual(db.providerConnections.length, 0);
    assert.ok(Array.isArray(db.apiKeys));
    assert.strictEqual(db.__backend, 'json');
  });

  it('loads existing JSON db file', () => {
    const dbPath = path.join(dir, 'db.json');
    const data = {
      providerConnections: [{ id: '1', provider: 'codex' }],
      apiKeys: [{ id: 'k1', key: 'sk-xxx' }],
    };
    fs.writeFileSync(dbPath, JSON.stringify(data));
    const db = loadDb(dbPath);
    assert.strictEqual(db.providerConnections.length, 1);
    assert.strictEqual(db.apiKeys.length, 1);
    assert.strictEqual(db.__backend, 'json');
  });

  it('throws on invalid JSON', () => {
    const dbPath = path.join(dir, 'bad.json');
    fs.writeFileSync(dbPath, 'not json');
    assert.throws(() => loadDb(dbPath), /Không đọc được/);
  });

  it('throws on non-object JSON (array)', () => {
    const dbPath = path.join(dir, 'arr.json');
    fs.writeFileSync(dbPath, '[1,2,3]');
    assert.throws(() => loadDb(dbPath), /không phải object/);
  });

  it('initializes missing providerConnections and apiKeys', () => {
    const dbPath = path.join(dir, 'minimal.json');
    fs.writeFileSync(dbPath, '{"settings":{}}');
    const db = loadDb(dbPath);
    assert.ok(Array.isArray(db.providerConnections));
    assert.ok(Array.isArray(db.apiKeys));
  });
});

describe('saveDb (JSON backend)', () => {
  let dir;
  beforeEach(() => { dir = tmpDir(); });
  afterEach(() => cleanupDir(dir));

  it('writes db as pretty JSON', () => {
    const dbPath = path.join(dir, 'out.json');
    const db = {
      providerConnections: [{ id: '1', provider: 'codex' }],
      apiKeys: [],
      __backend: 'json',
      __dbPath: dbPath,
    };
    saveDb(dbPath, db);
    const raw = fs.readFileSync(dbPath, 'utf8');
    const parsed = JSON.parse(raw);
    assert.strictEqual(parsed.providerConnections.length, 1);
    assert.strictEqual(parsed.__backend, undefined); // internal fields stripped
    assert.strictEqual(parsed.__dbPath, undefined);
    assert.ok(raw.includes('\n')); // pretty-printed
  });

  it('creates parent directories if needed', () => {
    const dbPath = path.join(dir, 'sub', 'deep', 'db.json');
    saveDb(dbPath, { providerConnections: [], apiKeys: [], __backend: 'json' });
    assert.ok(fs.existsSync(dbPath));
  });
});

describe('backupDb', () => {
  let dir;
  beforeEach(() => { dir = tmpDir(); });
  afterEach(() => cleanupDir(dir));

  it('copies db file to .bak-<timestamp>', () => {
    const dbPath = path.join(dir, 'db.json');
    fs.writeFileSync(dbPath, '{"test":true}');
    const bakPath = backupDb(dbPath);
    assert.ok(bakPath);
    assert.ok(bakPath.includes('.bak-'));
    assert.ok(fs.existsSync(bakPath));
    const content = fs.readFileSync(bakPath, 'utf8');
    assert.strictEqual(content, '{"test":true}');
  });

  it('returns null for non-existent file', () => {
    assert.strictEqual(backupDb(path.join(dir, 'nope.json')), null);
  });
});

// ---------------------------------------------------------------------------
// parseUploads
// ---------------------------------------------------------------------------

describe('parseUploads', () => {
  it('parses valid JSON uploads', async () => {
    const uploads = [
      {
        name: 'test.json',
        text: JSON.stringify({
          access_token: 'at',
          refresh_token: 'rt12345678',
          email: 'u@test.com',
        }),
      },
    ];
    const rows = await parseUploads(uploads);
    assert.strictEqual(rows.length, 1);
    assert.ok(rows[0].source);
    assert.strictEqual(rows[0].source.email, 'u@test.com');
  });

  it('reports parse errors', async () => {
    const uploads = [
      { name: 'bad.json', text: 'not json' },
    ];
    const rows = await parseUploads(uploads);
    assert.strictEqual(rows.length, 1);
    assert.ok(rows[0].error);
  });

  it('handles mixed valid and invalid uploads', async () => {
    const uploads = [
      {
        name: 'ok.json',
        text: JSON.stringify({
          access_token: 'at',
          refresh_token: 'rt12345678',
        }),
      },
      { name: 'bad.json', text: '{invalid' },
    ];
    const rows = await parseUploads(uploads);
    assert.strictEqual(rows.length, 2);
    assert.ok(rows[0].source);
    assert.ok(rows[1].error);
  });
});
