const assert = require('node:assert/strict');
const { randomBytes, randomUUID, scryptSync } = require('node:crypto');
const { spawn } = require('node:child_process');
const { mkdtemp, readFile, writeFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { resolve } = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');
const { test } = require('node:test');
const { loadEnvironment } = require('../../dist/common/environment');
const { createDataSource } = require('../../dist/database/data-source');
const { createApplication } = require('../../dist/main');
const { IngestionLogService } = require('../../dist/modules/ingestion/services/ingestion-log.service');

const root = resolve(__dirname, '../../../..');
const archive = resolve(root, 'docs/api-research/mvp4/gov24');
const endpoints = ['serviceList', 'serviceDetail', 'supportConditions'];
const apiKey = 'local-gov24-replay-key+=';
const encodedKey = encodeURIComponent(apiKey);
const script = resolve(__dirname, '../fixtures/gov24-http-replay.cjs');

/** 루트 npm 명령과 자식 프로세스의 실제 종료 코드를 확인 */
function npmImport(env, ...args) {
  return new Promise((finish, reject) => {
    const cli = spawn('npm', ['run', 'import:policies', '--', ...args], {
      cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const chunks = [];
    cli.stdout.on('data', (chunk) => chunks.push(chunk));
    cli.stderr.on('data', (chunk) => chunks.push(chunk));
    cli.on('error', reject);
    cli.on('close', (code) => finish({ code, output: Buffer.concat(chunks).toString() }));
  });
}

/** 보관본의 전체 페이지와 별도로 저장한 첫 페이지 검사용 응답을 메모리에 준비 */
async function loadArchive() {
  const inputs = new Map();
  for (const endpoint of endpoints) {
    const directory = resolve(archive, 'raw', endpoint);
    const pages = await Promise.all(Array.from({ length: 12 }, (_value, i) =>
      readFile(resolve(directory, `full-page-${String(i + 1).padStart(4, '0')}.json`), 'utf8')));
    pages.push(await readFile(resolve(directory, 'full-recheck-first.json'), 'utf8'));
    inputs.set(endpoint, pages);
  }
  return inputs;
}

/** 전체 행 지문으로 정책·후보·공개본의 쓰기 여부를 판정 */
async function fingerprint(db, tables) {
  return Promise.all(tables.map(async (table) => {
    const [{ hash }] = await db.query(`SELECT md5(coalesce(string_agg(md5(to_jsonb(t)::text), '' ORDER BY id), '')) AS hash FROM ${table} t`);
    return hash;
  }));
}

/** 실제 관리자 API → 정부24 HTTP 재생 → DB, 이어서 동일 DB의 루트 CLI 수집 검증 */
test('T4-03/04/05/06/18 정부24 정부 응답 재생과 관리자 실행, 루트 CLI 저장 및 실패 격리', { timeout: 720_000 }, async (t) => {
  const inputs = await loadArchive();
  const sourceKey = JSON.parse(inputs.get('serviceList')[0]).data[1]['서비스ID'];
  const initialRows = new Map(endpoints.map((endpoint) => [endpoint, JSON.parse(inputs.get(endpoint)[0]).data]));
  const history = [];
  const rechecked = new Set();
  let mode = 'archive';
  const replay = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (!url.pathname.startsWith('/api/gov24/v3/')) return res.writeHead(404).end();
    const endpoint = url.pathname.split('/').at(-1);
    const page = Number(url.searchParams.get('page'));
    const start = performance.now();
    const valid = req.headers.authorization === `Infuser ${apiKey}` && req.method === 'GET'
      && [...url.searchParams.keys()].sort().join(',') === 'page,perPage,returnType'
      && url.searchParams.get('perPage') === '1000' && url.searchParams.get('returnType') === 'JSON'
      && inputs.has(endpoint) && page >= 1 && page <= 12;
    const record = { endpoint, page, valid, start };
    history.push(record);
    res.on('finish', () => { record.finish = performance.now(); });
    if (!valid) return res.writeHead(400).end();
    if (mode === 'http429') return res.writeHead(429, { 'Retry-After': '120' }).end();
    if (mode === 'error200') return res.writeHead(200).end(JSON.stringify({ code: 22, message: apiKey }));
    if (mode === 'timeout') return;
    if (['changedTotal', 'overPage', 'duplicateId', 'partialSet', 'replacedFirst', 'zero'].includes(mode)) {
      let totalCount = mode === 'zero' ? 0 : mode === 'duplicateId' ? 1001 : 1;
      const secondPage = page === 2;
      const firstRows = initialRows.get(endpoint);
      // 저장할 수 없는 페이지 오류를 신속히 재현하는 축소한 보관본 파생 응답
      let data = totalCount === 0 || secondPage ? [] : firstRows.slice(0, Math.min(totalCount, 1000));
      if (mode === 'changedTotal' && secondPage) totalCount++;
      if ((mode === 'overPage' || mode === 'duplicateId') && secondPage) data = [firstRows[0]];
      if (mode === 'partialSet' && endpoint === 'serviceDetail' && !secondPage) {
        data = [{ ...firstRows[0], 서비스ID: 'differentID' }];
      }
      if (mode === 'replacedFirst' && endpoint === 'serviceList' && page === 1) {
        if (rechecked.has(endpoint)) data = [{ ...firstRows[0], 서비스명: '재조회 교체' }];
        rechecked.add(endpoint);
      }
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        page, perPage: 1000, totalCount, matchCount: totalCount, currentCount: data.length, data,
      }));
    }
    const isRecheck = page === 1 && rechecked.has(endpoint);
    if (page === 1) rechecked.add(endpoint);
    const payload = inputs.get(endpoint)[isRecheck ? 12 : page - 1];
    let outgoing = payload;
    if (mode === 'changed' && page === 1 && endpoint !== 'supportConditions') {
      const body = JSON.parse(payload);
      if (endpoint === 'serviceDetail') {
        body.data[0]['구비서류'] = '재수집 검증용 변경';
      } else body.data[1]['조회수'] += 25;
      outgoing = JSON.stringify(body);
    } else if (mode === 'missingTitle' && endpoint === 'serviceList') {
      const body = JSON.parse(payload);
      delete body.data[0]['서비스명'];
      outgoing = JSON.stringify(body);
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(outgoing);
  });
  await new Promise((done) => replay.listen(0, '127.0.0.1', done));
  t.after(() => new Promise((done) => replay.close(done)));
  process.env.GOV24_REPLAY_ORIGIN = `http://127.0.0.1:${replay.address().port}`;
  const originalFetch = globalThis.fetch;
  require(script);
  t.after(() => { globalThis.fetch = originalFetch; });

  const environment = loadEnvironment();
  const host = await createDataSource(environment).initialize();
  t.after(() => host.destroy());
  const name = `mvp4_step3_${randomUUID().replaceAll('-', '')}`;
  await host.query(`CREATE DATABASE "${name}"`);
  const dbUrl = new URL(environment.DATABASE_URL);
  dbUrl.pathname = `/${name}`;
  const DATABASE_URL = dbUrl.href;
  process.env.DATABASE_URL = DATABASE_URL;
  process.env.GOV24_API_KEY = ` ${encodedKey} `;
  process.env.GOV24_REPLAY_LOG_DIR = await mkdtemp(resolve(tmpdir(), 'mvp4-gov24-'));
  process.env.POLICY_SCHEDULE_ENABLED = 'false';
  const migrated = await createDataSource({ ...environment, DATABASE_URL }).initialize();
  try { await migrated.runMigrations(); } finally { await migrated.destroy(); }
  const db = await createDataSource({ ...environment, DATABASE_URL }).initialize();
  t.after(async () => { await db.destroy(); });
  const [version] = await db.query('SHOW server_version');
  const password = randomBytes(24).toString('base64url');
  const salt = randomBytes(16);
  const credentials = {
    ADMIN_USERNAME: 'step3-reviewer',
    ADMIN_PASSWORD_HASH: `scrypt$16384$8$1$${salt.toString('base64')}$${scryptSync(password, salt, 64).toString('base64')}`,
    ADMIN_AUTH_SECRET: randomBytes(32).toString('base64'),
    ADMIN_WEB_ORIGIN: 'http://localhost:3000',
  };
  const app = await createApplication({ ...process.env, ...credentials });
  t.after(() => app.close());
  app.get(IngestionLogService).directory = process.env.GOV24_REPLAY_LOG_DIR;
  await app.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${app.getHttpServer().address().port}/api/v1`;
  const login = await fetch(`${base}/admin/auth/login`, {
    method: 'POST',
    headers: { Origin: credentials.ADMIN_WEB_ORIGIN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: credentials.ADMIN_USERNAME, password }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.getSetCookie()[0].split(';')[0];
  const rows = ['source_policies', 'policy_reviews', 'policies'];
  const before = await fingerprint(db, rows);
  const cliEnvironment = {
    ...process.env, NODE_OPTIONS: `--require=${script}`,
  };

  async function admin(path, body) {
    const response = await fetch(`${base}/admin/ingestion/${path}`, {
      headers: { Cookie: cookie, Origin: credentials.ADMIN_WEB_ORIGIN, 'Content-Type': 'application/json' },
      method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, data: await response.json() };
  }
  async function start(source = 'gov24') {
    const requestId = randomUUID();
    const response = await admin('runs', { source, requestId });
    assert.equal(response.status, 202);
    return { requestId, runId: response.data.run.id };
  }
  async function finished(runId) {
    const deadline = performance.now() + 150_000;
    while (performance.now() < deadline) {
      const response = await admin(`runs/${runId}`);
      assert.equal(response.status, 200);
      if (['SUCCESS', 'FAILED'].includes(response.data.run.status)) return response.data.run;
      await wait(1350);
    }
    throw new Error('실행 종료 대기 시간 초과');
  }
  function calls(startIndex = 0) {
    const requests = history.slice(startIndex);
    const expected = endpoints.map((endpoint) => [endpoint, 1]);
    for (const endpoint of endpoints) {
      for (let page = 2; page <= 12; page++) expected.push([endpoint, page]);
      expected.push([endpoint, 1]);
    }
    assert.deepEqual(requests.map(({ endpoint, page }) => [endpoint, page]), expected);
    assert.ok(requests.every((request) => request.valid));
    const gaps = requests.slice(1).map(({ start }, i) => start - requests[i].finish);
    // 클라이언트·서버의 실측 전달 지연을 포함한 하한
    assert.ok(Math.min(...gaps) >= 2995);
    return { count: requests.length, minIntervalMs: Math.round(Math.min(...gaps)), order: expected };
  }

  const { requestId, runId } = await start();
  const repeat = await admin('runs', { source: 'gov24', requestId });
  assert.equal(repeat.status, 200);
  assert.equal(repeat.data.run.id, runId);
  const busy = await npmImport(cliEnvironment, '--source', 'gov24');
  assert.equal(busy.code, 2);
  const first = await finished(runId);
  assert.equal(first.commitOutcome, 'COMMITTED', JSON.stringify(first.failures));
  assert.deepEqual(first.result, {
    counts: { NEW: 10898, CHANGED: 0, UNCHANGED: 0, MISSING: 0 },
    reviewCreatedCount: 10898, reviewSupersededCount: 0,
  });
  const firstCalls = calls();
  const found = await admin(`status?source=gov24&requestId=${requestId}`);
  assert.equal(found.data.lastSuccessfulRun.id, runId);
  assert.equal(found.data.requestedRun.id, runId);
  assert.equal((await admin('status')).data.lastRun, null);
  assert.equal((await admin('runs?source=gov24')).data.items[0].id, runId);
  const [{ count }] = await db.query('SELECT COUNT(*)::int AS count FROM policies');
  assert.equal(count, 0);
  const publicSearch = await fetch(`${base}/policies/search`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ includeClosed: true }),
  });
  assert.equal(publicSearch.status, 200);
  const publicResult = await publicSearch.json();
  assert.equal(publicResult.pagination.total, 0);
  const [{ pending }] = await db.query("SELECT count(*)::int AS pending FROM policy_reviews WHERE status = 'PENDING'");
  assert.equal(pending, 10898);
  const stored = await db.query("SELECT external_id, content_hash, raw_json FROM source_policies WHERE source='gov24' ORDER BY external_id");
  const reference = JSON.parse(await readFile(resolve(archive, 'local/joined-hashes.json'), 'utf8'));
  const byId = new Map(reference.rows.map(({ id, sha256 }) => [id, sha256]));
  assert.equal(stored.length, byId.size);
  for (const row of stored) {
    assert.equal(row.content_hash, byId.get(row.external_id));
    for (const endpoint of endpoints) assert.equal(row.raw_json[endpoint]['서비스ID'], row.external_id);
  }
  const [{ mismatches }] = await db.query(`SELECT count(*)::int AS mismatches FROM policy_reviews r
    JOIN source_policies s ON s.id = r.source_policy_id WHERE r.raw_snapshot IS DISTINCT FROM s.raw_json`);
  assert.equal(mismatches, 0);
  t.diagnostic(`웹 재생 ${firstCalls.count}회와 보관 해시 ${stored.length}건 일치`);

  const length = history.length;
  mode = 'changed';
  rechecked.clear();
  const cli = await npmImport(cliEnvironment, '--source', 'gov24');
  assert.equal(cli.code, 0, cli.output);
  assert.ok(!cli.output.includes(apiKey) && !cli.output.includes(encodedKey));
  const secondCalls = calls(length);
  const last = (await admin('runs?source=gov24')).data.items[0];
  assert.equal(last.trigger, 'CLI');
  assert.deepEqual(last.result, {
    counts: { NEW: 0, CHANGED: 1, UNCHANGED: 10897, MISSING: 0 },
    reviewCreatedCount: 1, reviewSupersededCount: 1,
  });
  const [{ last_collection_result, raw_json, content_hash }] = await db.query(
    'SELECT last_collection_result, raw_json, content_hash FROM source_policies WHERE external_id = $1', [sourceKey]);
  assert.equal(last_collection_result, 'UNCHANGED');
  assert.equal(content_hash, byId.get(sourceKey));
  assert.equal(raw_json.serviceList['조회수'], stored.find((row) => row.external_id === sourceKey).raw_json.serviceList['조회수'] + 25);
  t.diagnostic(`루트 CLI 재생 ${secondCalls.count}회, 변경 1건·동일 10,897건`);

  const expectedState = await fingerprint(db, rows);
  const failures = {};
  for (const [failureMode, reason, n] of [
    ['http429', 'HTTP_ERROR', 1], ['error200', 'QUOTA_OR_KEY_ERROR', 1], ['missingTitle', 'INVALID_TITLE', 1],
    ['changedTotal', 'TOTAL_COUNT_CHANGED', 4], ['overPage', 'PAGE_COUNT_MISMATCH', 4],
    ['duplicateId', 'DUPLICATE_SERVICE_ID', 4], ['partialSet', 'SERVICE_ID_SET_MISMATCH', 9],
    ['replacedFirst', 'FIRST_PAGE_CHANGED', 5], ['zero', 'EMPTY_COLLECTION', 3], ['timeout', 'TIMEOUT', 3],
  ]) {
    mode = failureMode;
    const requestStart = history.length;
    rechecked.clear();
    const execution = await start();
    const run = await finished(execution.runId);
    assert.equal(run.commitOutcome, 'NOT_COMMITTED');
    assert.equal(run.result, null);
    assert.equal(run.failures[0].reason, reason);
    if (failureMode === 'partialSet') assert.equal(run.failures[0].endpoint, 'serviceDetail');
    else if (failureMode !== 'zero') assert.equal(run.failures[0].endpoint, 'serviceList');
    assert.equal(history.length - requestStart, n);
    if (failureMode === 'timeout') {
      const times = history.slice(requestStart).map(({ start }) => start);
      assert.ok(times[1] - times[0] >= 32_995 && times[2] - times[1] >= 35_995);
    }
    assert.deepEqual(await fingerprint(db, rows), expectedState);
    assert.ok(!JSON.stringify(run).includes(apiKey) && !JSON.stringify(run).includes(encodedKey));
    failures[failureMode] = { id: run.id, failures: run.failures, calls: history.length - requestStart };
  }
  const invalidArgs = await npmImport(cliEnvironment, '--source', 'other');
  assert.equal(invalidArgs.code, 1);
  assert.match(invalidArgs.output, /사용법/);
  const invalidKeyStart = history.length;
  const invalidKey = await npmImport({ ...cliEnvironment, GOV24_API_KEY: '%ZZ' }, '--source', 'gov24');
  assert.equal(invalidKey.code, 1);
  assert.equal(history.length, invalidKeyStart);
  assert.deepEqual(await fingerprint(db, rows), expectedState);
  const after = await fingerprint(db, rows);
  const logData = await readFile(resolve(process.env.GOV24_REPLAY_LOG_DIR, 'policies-import.jsonl'), 'utf8');
  assert.ok(!logData.includes(apiKey) && !logData.includes(encodedKey));
  const logRecords = logData.trim().split('\n').map((line) => JSON.parse(line));
  const attempts = logRecords.filter((line) => line.runId === first.id && line.event === 'PAGE_ATTEMPT');
  assert.deepEqual(attempts.map(({ endpoint, pageNum, attempts: attempt }) => [endpoint, pageNum, attempt]),
    firstCalls.order.map(([endpoint, page]) => [endpoint, page, 1]));
  assert.equal((await admin('status?source=gov24')).data.lastSuccessfulRun.id, last.id);
  const sample = stored.find((row) => row.external_id === sourceKey);
  const evidence = { database: name, logs: process.env.GOV24_REPLAY_LOG_DIR, version, first, last, firstCalls, secondCalls, failures,
    cliExitCodes: { busy: busy.code, success: cli.code, invalidArgs: invalidArgs.code, invalidKey: invalidKey.code },
    before, after, failedRunsKeptPolicyTables: true, pending, publicSearch: { status: publicSearch.status, total: publicResult.pagination.total },
    timeoutGapsMs: history.filter(({ finish }) => finish === undefined).map(({ start }) => Math.round(start)),
    finalPolicies: (await db.query('SELECT COUNT(*)::int AS count FROM policies'))[0].count,
    sample: { externalId: sample.external_id, contentHash: sample.content_hash,
      rawKeys: Object.fromEntries(endpoints.map((endpoint) => [endpoint, Object.keys(sample.raw_json[endpoint]).length])),
      viewCount: [sample.raw_json.serviceList['조회수'], raw_json.serviceList['조회수']] },
  };
  if (process.env.STEP3_EVIDENCE) await writeFile(process.env.STEP3_EVIDENCE, JSON.stringify(evidence, null, 2));
});
