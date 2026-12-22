import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID, scryptSync } from 'node:crypto';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const require = createRequire(import.meta.url);
const { loadEnvironment } = require('../../dist/common/environment');
const { createDataSource } = require('../../dist/database/data-source');
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const fixtures = join(root, 'apps/api/test/fixtures');
const environment = loadEnvironment();
const name = `mvp3_step31_${randomUUID().replaceAll('-', '')}`;
const url = new URL(environment.DATABASE_URL);
url.pathname = `/${name}`;
const real = process.env.STEP31_REAL === '1';
const evidence = { database: name, real, scenarios: {} };
const evidencePath = process.env.STEP31_EVIDENCE_PATH ?? `/tmp/mvp3-step31-${real ? 'real' : 'paths'}.json`;
const password = randomBytes(24).toString('base64url');
const salt = randomBytes(16);
const credentials = {
  ADMIN_USERNAME: 'step31-reviewer',
  ADMIN_PASSWORD_HASH: `scrypt$16384$8$1$${salt.toString('base64')}$${scryptSync(password, salt, 64).toString('base64')}`,
  ADMIN_AUTH_SECRET: randomBytes(32).toString('base64'),
};
let host, db, created = false, directory, apiPort, origin, proxy, api, cookie;
let processes = [];

/** 실제 관측값으로 진행 여부를 확인하고 대기 종료 */
async function until(read, ready, timeout = 15000) {
  const deadline = performance.now() + timeout;
  while (performance.now() < deadline) {
    const value = await read();
    if (ready(value)) return value;
    await delay(50);
  }
  throw new Error('실행 상태 확인 대기 상한 초과');
}

/** 이번 검증 프로세스의 포트를 운영 서버와 분리 */
async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** 독립 프로세스의 실제 출력과 진행 알림 및 종료 코드를 수집 */
function start(entry, env, label, preload = true) {
  const logDirectory = join(directory, `${label}-${randomUUID()}`);
  const child = spawn(process.execPath, [
    ...(preload ? ['--require', join(fixtures, 'ingestion-paths.preload.cjs')] : []), entry,
  ], { cwd: root, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], env: {
    ...process.env, NODE_OPTIONS: '', DATABASE_URL: url.href, ...credentials,
    ADMIN_WEB_ORIGIN: origin, POLICY_SCHEDULE_ENABLED: 'true',
    YOUTH_CENTER_API_KEY: real ? environment.YOUTH_CENTER_API_KEY : 'step31-synthetic-key',
    YOUTH_CENTER_REQUEST_DELAY_MS: real ? String(environment.YOUTH_CENTER_REQUEST_DELAY_MS) : '0',
    STEP31_API_PORT: String(apiPort), STEP31_LOG_DIRECTORY: logDirectory,
    STEP31_REAL: real ? '1' : '0', ...env,
  } });
  const events = [];
  const output = [];
  child.stdout.on('data', (chunk) => output.push(chunk));
  child.stderr.on('data', (chunk) => output.push(chunk));
  child.on('message', (message) => events.push(message));
  const finished = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  const processInfo = { child, events, finished, logDirectory,
    wait: (event, predicate = () => true, timeout = 15000) => until(async () => {
      const observed = events.find((value) => value.event === event && predicate(value));
      if (!observed && (child.exitCode !== null || child.signalCode !== null)) {
        throw new Error(`${label} 프로세스 조기 종료: ${child.exitCode ?? child.signalCode}`);
      }
      return observed;
    }, Boolean, timeout),
    output: () => Buffer.concat(output).toString(),
  };
  return processInfo;
}

/** SIGKILL(즉시 강제 종료) 후 실제 OS 종료까지 기다림 */
async function kill(child) {
  if (child && child.child.exitCode === null && child.child.signalCode === null) child.child.kill('SIGKILL');
  return child?.finished;
}

/** 실제 HTTP 부팅, 기존 관리자 로그인과 Next.js 프록시를 통해 인증 준비 */
async function startApi(mode = '', replayOrigin = '') {
  api = start(join(fixtures, 'ingestion-paths-api.cjs'), {
    STEP31_MODE: mode, STEP5_REPLAY_ORIGIN: replayOrigin, GOV24_API_KEY: 'step5-synthetic-key',
  }, 'api');
  processes.push(api);
  const ready = await api.wait('READY');
  assert.equal(ready.cron, '0 0 4 * * *');
  assert.equal(ready.timeZone, 'Asia/Seoul');
  const response = await fetch(`${origin}/api/v1/admin/auth/login`, { method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: credentials.ADMIN_USERNAME, password }),
  });
  assert.equal(response.status, 200);
  cookie = response.headers.getSetCookie()[0].split(';')[0];
  return api;
}

/** 실제 독립 CLI 진입점을 실행하며 관리자 인증과 예약기 의존 없이 동작 확인 */
function startCli(mode = '') {
  const cli = start(join(root, 'apps/api/dist/cli/import-policies.js'), {
    STEP31_MODE: mode, ADMIN_USERNAME: '', ADMIN_PASSWORD_HASH: '', ADMIN_AUTH_SECRET: '', ADMIN_WEB_ORIGIN: '',
  }, 'cli');
  processes.push(cli);
  return cli;
}

/** 모든 웹 요청은 실제 Next.js 프록시와 관리자 인증을 통과 */
async function http(path, body) {
  const response = await fetch(`${origin}/api/v1/admin/ingestion/${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { Cookie: cookie, ...(body ? { Origin: origin, 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(45000),
  });
  return { status: response.status, body: await response.json() };
}
/** 현재 실행과 원래 접수 요청을 서버의 동일 조회에서 구분 */
async function status(requestId) {
  const result = await http(`status${requestId ? `?requestId=${requestId}` : ''}`);
  assert.equal(result.status, 200);
  return result.body;
}

/** 정상 기록과 실제 마지막 파일 로그가 모두 확정된 뒤 반환 */
async function completed(runId, owner, timeout = 15000) {
  await owner.wait('LOG', ({ entry }) => entry.runId === runId && entry.event === 'RUN_FINISHED', timeout);
  const result = await http(`runs/${runId}`);
  assert.equal(result.status, 200);
  assert.equal(result.body.run.status, 'SUCCESS');
  assert.equal(result.body.run.commitOutcome, 'COMMITTED');
  const logs = (await readFile(join(owner.logDirectory, 'policies-import.jsonl'), 'utf8'))
    .trim().split('\n').map((line) => JSON.parse(line)).filter((entry) => entry.runId === runId);
  assert.ok(logs.length >= 5);
  assert.equal(logs[0].event, 'RUN_STARTED');
  const final = logs.at(-1);
  assert.equal(final.status, 'SUCCESS');
  assert.equal(final.saved, true);
  assert.deepEqual(result.body.run.result.counts, { ...final.counts, MISSING: final.missingCount });
  assert.equal(result.body.run.result.reviewCreatedCount, final.reviewCreatedCount);
  assert.equal(result.body.run.result.reviewSupersededCount, final.reviewSupersededCount);
  assert.equal(Object.hasOwn(result.body.run.result, 'publicViewUpdatedCount'), false);
  assert.equal(Object.hasOwn(final, 'publicViewUpdatedCount'), false);
  assert.equal(final.source, result.body.run.source);
  assert.equal(final.trigger, result.body.run.trigger);
  const current = (await http(`status?source=${result.body.run.source}`)).body;
  assert.equal(current.lastSuccessfulRun.id, runId);
  assert.equal(current.lastSuccessfulRun.collectedAt, result.body.run.collectedAt);
  return { run: result.body.run, logs };
}

/** 잠금의 현재 소유 세션과 실행 기록을 직접 대조 */
async function lockRows() {
  return db.query(`SELECT r.id, r.trigger, r.status, r.owner_pid, r.owner_backend_start::text,
    a.backend_start::text AS actual_backend_start, l.pid AS lock_pid
    FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
    LEFT JOIN ingestion_runs r ON r.owner_pid = l.pid AND r.owner_backend_start = a.backend_start
    WHERE l.locktype = 'advisory' AND l.granted
      AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
      AND l.classid = (202610180001::bigint >> 32)::oid
      AND l.objid = (202610180001::bigint & 4294967295)::oid AND l.objsubid = 1`);
}

/** 변경된 테이블마다 실제 SELECT 결과와 전체 건수를 남김 */
async function snapshot() {
  return {
    counts: (await db.query(`SELECT (SELECT count(*)::int FROM ingestion_runs) AS runs,
      (SELECT count(*)::int FROM source_policies) AS sources,
      (SELECT count(*)::int FROM policy_reviews) AS reviews,
      (SELECT count(*)::int FROM policies) AS public`))[0],
    runs: await db.query('SELECT id, trigger, request_id, status, commit_outcome, result, failures FROM ingestion_runs ORDER BY accepted_at LIMIT 5'),
    sources: await db.query('SELECT external_id, title FROM source_policies ORDER BY external_id LIMIT 5'),
    reviews: await db.query("SELECT id, status, COALESCE(raw_snapshot->>'plcyNm',raw_snapshot->'serviceList'->>'서비스명') AS title FROM policy_reviews ORDER BY id LIMIT 5"),
    locks: await lockRows(),
  };
}

before(async () => {
  directory = await mkdtemp('/tmp/mvp3-step31-');
  evidence.logDirectory = directory;
  apiPort = await freePort();
  origin = `http://127.0.0.1:${await freePort()}`;
  host = createDataSource(environment).setOptions({ entities: [], migrations: [] });
  await host.initialize();
  evidence.developmentBefore = (await host.query(`SELECT current_database() AS database,
    (SELECT count(*)::int FROM ingestion_runs) AS runs, (SELECT count(*)::int FROM source_policies) AS sources,
    (SELECT count(*)::int FROM policy_reviews) AS reviews, (SELECT count(*)::int FROM policies) AS public`))[0];
  await host.query(`CREATE DATABASE "${name}" TEMPLATE template0`);
  created = true;
  db = createDataSource({ ...environment, DATABASE_URL: url.href });
  await db.initialize();
  await db.runMigrations();
  evidence.postgres = (await db.query('SELECT version()'))[0].version;
  proxy = start(join(fixtures, 'admin-proxy.cjs'), {
    API_INTERNAL_URL: `http://127.0.0.1:${apiPort}`, PROXY_TEST_PORT: new URL(origin).port,
    NEXT_TELEMETRY_DISABLED: '1',
    DATABASE_URL: '', YOUTH_CENTER_API_KEY: '', ADMIN_PASSWORD_HASH: '', ADMIN_AUTH_SECRET: '',
  }, 'proxy', false);
  await proxy.wait('READY', () => true, 180000);
}, { timeout: 200000 });

beforeEach(async () => {
  const [{ database }] = await db.query('SELECT current_database() AS database');
  assert.equal(created, true);
  assert.match(name, /^mvp3_step31_[a-f0-9]{32}$/);
  assert.equal(database, name);
  assert.notEqual(database, new URL(environment.DATABASE_URL).pathname.slice(1));
  await db.query('TRUNCATE ingestion_runs, policy_reviews, source_policies, policies CASCADE');
});

afterEach(async (context) => {
  evidence.scenarios[context.name] ??= {};
  evidence.scenarios[context.name].database = await snapshot();
  for (const child of processes) {
    await kill(child);
    await writeFile(join(child.logDirectory, '..', `${child.child.pid}.txt`), child.output());
  }
  processes = [];
});

after(async () => {
  try {
    for (const child of processes) await kill(child);
    if (proxy?.child.exitCode === null && proxy.child.signalCode === null) {
      proxy.child.kill('SIGTERM');
      await Promise.race([proxy.finished, delay(15000).then(() => kill(proxy))]);
    }
    if (proxy) await writeFile(join(directory, 'proxy.txt'), proxy.output());
    if (db?.isInitialized) await db.destroy();
    if (created) {
      assert.match(name, /^mvp3_step31_[a-f0-9]{32}$/);
      await host.query(`DROP DATABASE "${name}" WITH (FORCE)`);
      evidence.remainingDatabases = await host.query('SELECT datname FROM pg_database WHERE datname = $1', [name]);
    }
    if (host?.isInitialized) {
      evidence.developmentAfter = (await host.query(`SELECT current_database() AS database,
        (SELECT count(*)::int FROM ingestion_runs) AS runs, (SELECT count(*)::int FROM source_policies) AS sources,
        (SELECT count(*)::int FROM policy_reviews) AS reviews, (SELECT count(*)::int FROM policies) AS public`))[0];
      assert.deepEqual(evidence.developmentAfter, evidence.developmentBefore);
    }
  } finally {
    if (host?.isInitialized) await host.destroy();
    await writeFile(evidencePath, JSON.stringify(evidence, null, 2));
  }
});

const orders = [ ['WEB', 'CLI', 'CRON'], ['WEB', 'CRON', 'CLI'], ['CLI', 'WEB', 'CRON'],
  ['CLI', 'CRON', 'WEB'], ['CRON', 'WEB', 'CLI'], ['CRON', 'CLI', 'WEB'] ];
for (const order of orders) test(`T3-28~33,50: ${order.join(' → ')} 선점과 중복 로그`, { skip: real, timeout: 30000 }, async (context) => {
  await startApi('API');
  let owner, runId;
  const requestId = randomUUID();
  const duplicates = [];
  for (const [index, trigger] of order.entries()) {
    if (trigger === 'WEB') {
      const response = await http('runs', { requestId });
      assert.equal(response.status, index === 0 ? 202 : 409);
      if (index === 0) { owner = api; runId = response.body.run.id; }
      else assert.equal(response.body.currentRunId, runId);
      duplicates.push(response);
    } else if (trigger === 'CLI') {
      const cli = startCli('API');
      if (index === 0) owner = cli;
      else {
        assert.deepEqual(await cli.finished, { code: 2, signal: null });
        assert.ok(cli.events.some(({ event }) => event === 'SCHEDULE_ABSENT'));
        assert.equal(cli.events.filter(({ event }) => event === 'EXTERNAL_REQUEST').length, 0);
        duplicates.push(cli.events.find(({ event }) => event === 'LOG').entry);
      }
    } else {
      api.child.send('CRON');
      if (index === 0) owner = api;
      // 웹의 중복 로그가 먼저 도착해도 예약 자체가 잠금을 시도할 때까지 선점 실행을 유지
      else duplicates.push((await api.wait('LOG', ({ entry }) => entry.trigger === 'CRON' && entry.status === 'ALREADY_RUNNING')).entry);
    }
    if (index === 0) {
      await owner.wait('PAUSED');
      const state = await status(requestId);
      runId ??= state.currentRun.id;
      assert.equal(state.isRunning, true);
      assert.equal(state.currentRun.id, runId);
      assert.equal(state.currentRun.trigger, trigger);
      const locks = await lockRows();
      assert.equal(locks.length, 1);
      assert.equal(locks[0].id, runId);
      assert.equal(locks[0].owner_backend_start, locks[0].actual_backend_start);
    }
  }
  // 같은 요청 재전송과 과거 상세 조회가 현재 실제 실행을 바꾸지 않음
  if (order[0] === 'WEB') {
    const same = await http('runs', { requestId });
    assert.equal(same.status, 200);
    assert.equal(same.body.run.id, runId);
  }
  assert.equal((await http(`runs/${runId}`)).body.run.id, runId);
  assert.equal((await snapshot()).counts.runs, 1);
  assert.equal(processes.flatMap(({ events }) => events).filter(({ event }) => event === 'EXTERNAL_REQUEST').length, 1);
  owner.child.send('RESUME');
  const result = await completed(runId, owner);
  if (order[0] === 'CLI') assert.deepEqual(await owner.finished, { code: 0, signal: null });
  for (const duplicate of duplicates.filter((entry) => entry.event)) {
    assert.equal(duplicate.status, 'ALREADY_RUNNING');
    assert.notEqual(duplicate.runId, runId);
    assert.deepEqual(await db.query('SELECT id FROM ingestion_runs WHERE id = $1', [duplicate.runId]), []);
  }
  assert.deepEqual((await snapshot()).counts, { runs: 1, sources: 2, reviews: 2, public: 0 });
  assert.deepEqual(await lockRows(), []);
  evidence.scenarios[context.name] = { requestId, ...result, duplicates };
});

for (const trigger of ['WEB', 'CLI', 'CRON']) for (const boundary of ['ACCEPTED', 'API', 'BEFORE_COMMIT', 'AFTER_COMMIT']) {
  test(`T3-38~39: ${trigger} ${boundary} 강제 종료와 HTTP 재시작`, { skip: real, timeout: 30000 }, async (context) => {
    await startApi(boundary);
    const requestId = randomUUID();
    let owner = api;
    if (trigger === 'WEB') assert.equal((await http('runs', { requestId })).status, 202);
    else if (trigger === 'CLI') owner = startCli(boundary);
    else api.child.send('CRON');
    await owner.wait('PAUSED');
    const before = await status(requestId);
    const runId = before.currentRun.id;
    const committed = boundary === 'AFTER_COMMIT';
    assert.equal(before.currentRun.commitOutcome, committed ? 'COMMITTED' : boundary === 'BEFORE_COMMIT' ? 'UNKNOWN' : 'NOT_COMMITTED');
    assert.equal((await snapshot()).counts.sources, committed ? 2 : 0);
    const ownerPid = (await lockRows())[0].owner_pid;
    assert.deepEqual(await kill(owner), { code: null, signal: 'SIGKILL' });
    await until(() => db.query('SELECT pid FROM pg_stat_activity WHERE pid = $1', [ownerPid]), (rows) => rows.length === 0);
    await kill(api);
    await startApi();
    // 첫 상태 API 호출 전에 부팅 시 기록 정리 결과를 DB에서 확인
    const [boot] = await db.query('SELECT status, commit_outcome FROM ingestion_runs WHERE id = $1', [runId]);
    assert.deepEqual(boot, { status: 'INTERRUPTED', commit_outcome: committed ? 'COMMITTED' : 'NOT_COMMITTED' });
    const after = await status(requestId);
    assert.equal(after.isRunning, false);
    assert.equal(after.lastRun.id, runId);
    assert.equal(after.lastRun.finishedAt, null);
    assert.equal(after.lastSuccessfulRun, null);
    assert.deepEqual(after.lastRun.failures, [{ stage: 'RUN_STATE', reason: 'PROCESS_INTERRUPTED' }]);
    if (committed) assert.deepEqual(after.lastRun.result, before.currentRun.result);
    else assert.equal(after.lastRun.result, null);
    assert.equal(owner.events.some(({ entry }) => entry?.event === 'RUN_FINISHED'), false);
    if (trigger === 'WEB') {
      const same = await http('runs', { requestId });
      assert.equal(same.status, 200);
      assert.equal(same.body.run.id, runId);
    }
    const response = await http('runs', { requestId: randomUUID() });
    assert.equal(response.status, 202);
    const next = await completed(response.body.run.id, api);
    assert.equal(next.run.result.reviewCreatedCount, committed ? 0 : 2);
    assert.deepEqual((await snapshot()).counts, { runs: 2, sources: 2, reviews: 2, public: 0 });
    assert.deepEqual(await lockRows(), []);
    evidence.scenarios[context.name] = { before, boot, after, next };
  });
}

/** 양쪽 요청을 실제로 받은 시각을 기록하고 부모가 허용한 뒤에만 응답하는 로컬 서버 */
async function startReplayServer() {
  let resume;
  const gate = new Promise((resolve) => { resume = resolve; });
  let failGov = false;
  const calls = [];
  const server = createHttpServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const youth = url.pathname.endsWith('/getPlcy');
    const call = { path: url.pathname, started: new Date().toISOString() };
    calls.push(call);
    await gate;
    let body;
    if (youth) {
      const youthPolicyList = [{ plcyNo: 'Y01', plcyNm: '청년 정책', refUrlAddr1: 'https://www.gov.kr/portal/rcvfvrSvc/dtlEx/G01' }];
      // 두 번째 실행에서는 최초에만 있던 원본이 한 번 누락
      if (!failGov) youthPolicyList.push({ plcyNo: 'Y02', plcyNm: '독서실 이용료' });
      body = { resultCode: 200, resultMessage: '성공', result: { youthPolicyList,
        pagging: { totCount: youthPolicyList.length, pageNum: 1, pageSize: Number(url.searchParams.get('pageSize')) } } };
    } else {
      const page = Number(url.searchParams.get('page'));
      const data = page === 1 ? [{ 서비스ID: 'G01', 서비스명: '정부24 사업' }] : [];
      body = { page, perPage: 1000, totalCount: 1, matchCount: 1, currentCount: data.length, data };
      if (failGov) res.statusCode = 403;
    }
    call.finished = new Date().toISOString();
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(body));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    origin: `http://127.0.0.1:${server.address().port}`, calls, resume,
    failNextGovRequest() { failGov = true; },
    close() {
      resume();
      server.closeAllConnections();
      server.close();
    },
  };
}

test('T4-14,16: 두 출처의 병렬 호출과 직렬 저장, 출처별 성공 이력', { skip: real, timeout: 70000 }, async (context) => {
  const replay = await startReplayServer();
  context.after(() => replay.close());
  const { calls } = replay;
  await startApi('BEFORE_COMMIT', replay.origin);
  const before = await snapshot();
  const requestId = randomUUID();
  const accepted = await Promise.all(['youthcenter', 'gov24'].map((source) => http('runs', { requestId, source })));
  assert.deepEqual(accepted.map(({ status }) => status), [202, 202]);
  const [youthId, govId] = accepted.map(({ body }) => body.run.id);
  assert.notEqual(youthId, govId);
  await until(() => calls.length, (n) => n === 2);
  const sessions = await db.query(`SELECT r.source,r.id,r.owner_pid,a.xact_start,
      (l.classid::bigint << 32) + l.objid::bigint AS key
    FROM ingestion_runs r JOIN pg_stat_activity a ON a.pid=r.owner_pid AND a.backend_start=r.owner_backend_start
    JOIN pg_locks l ON l.pid=a.pid WHERE l.locktype='advisory' AND l.granted ORDER BY r.source`);
  assert.deepEqual(sessions.map(({ source, xact_start, key }) => [source, xact_start, key]),
    [['gov24', null, '202610180002'], ['youthcenter', null, '202610180001']]);
  const same = await http('runs', { source: 'gov24', requestId });
  assert.equal(same.status, 200);
  assert.equal(same.body.run.id, govId);
  const duplicate = await http('runs', { source: 'gov24', requestId: randomUUID() });
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.body.currentRunId, govId);
  replay.resume();
  await api.wait('PAUSED');
  // 온통청년은 COMMIT 직전 정지, 정부24는 9회 호출을 마친 뒤 같은 전역 잠금을 대기
  const waiting = await until(() => db.query(`SELECT r.source,r.owner_pid,l.granted,pg_blocking_pids(l.pid) AS blockers,
    EXISTS (SELECT 1 FROM pg_locks x WHERE x.pid=l.pid AND x.relation='source_policies'::regclass) AS touched
    FROM pg_locks l JOIN ingestion_runs r ON l.pid=r.owner_pid
    WHERE l.locktype='advisory' AND l.classid=(202610180003::bigint >> 32)::oid
      AND l.objid=(202610180003::bigint & 4294967295)::oid AND l.objsubid=1 ORDER BY l.granted DESC`),
  (rows) => rows.length === 2, 40000);
  assert.deepEqual(waiting, [
    { source: 'youthcenter', owner_pid: sessions[1].owner_pid, granted: true, blockers: [], touched: true },
    { source: 'gov24', owner_pid: sessions[0].owner_pid, granted: false, blockers: [sessions[1].owner_pid], touched: false },
  ]);
  assert.equal((await snapshot()).counts.sources, 0);
  api.child.send('RESUME');
  const youth = await completed(youthId, api);
  const gov = await completed(govId, api);
  assert.equal(calls.length, 10);
  assert.equal(gov.logs.filter((e) => e.event === 'PAGE_ATTEMPT').length, 9);
  const pairs = await db.query(`SELECT id,decision,needs_review,revision,evidence->'codes' AS codes FROM policy_duplicate_relations`);
  assert.equal(pairs.length, 1);
  assert.equal(pairs[0].decision, 'UNDECIDED');
  assert.equal(pairs[0].needs_review, true);
  assert.equal(pairs[0].revision, 1);
  const first = await snapshot();
  assert.deepEqual(first.counts, { runs: 2, sources: 3, reviews: 3, public: 0 });

  // 정부24의 실패와 온통청년의 정상 누락이 출처별 실행 상태와 마지막 성공 시각에 각각 반영
  replay.failNextGovRequest();
  const secondId = randomUUID();
  const next = await Promise.all(['youthcenter', 'gov24'].map((source) => http('runs', { requestId: secondId, source })));
  assert.deepEqual(next.map(({ status }) => status), [202, 202]);
  const saved = await completed(next[0].body.run.id, api);
  await api.wait('LOG', ({ entry }) => entry.runId === next[1].body.run.id && entry.event === 'RUN_FINISHED');
  const failed = (await http(`status?source=gov24&requestId=${secondId}`)).body;
  assert.equal(failed.requestedRun.status, 'FAILED');
  assert.equal(failed.requestedRun.result, null);
  assert.equal(failed.lastSuccessfulRun.id, govId);
  assert.equal(failed.lastSuccessfulRun.collectedAt, gov.run.collectedAt);
  assert.equal(saved.run.result.counts.MISSING, 1);
  const repeated = await http('runs', { source: 'youthcenter', requestId: secondId });
  assert.equal(repeated.status, 200);
  assert.equal(repeated.body.run.id, saved.run.id);
  const counts = await db.query('SELECT external_id,missing_count FROM source_policies ORDER BY external_id');
  assert.deepEqual(counts.map((row) => row.missing_count), [0, 0, 1]);
  assert.deepEqual(await db.query('SELECT id,revision FROM policy_duplicate_relations'), [{ id: pairs[0].id, revision: 1 }]);
  assert.deepEqual(await db.query(`SELECT pid FROM pg_locks WHERE database=(SELECT oid FROM pg_database
    WHERE datname=current_database()) AND locktype='advisory'`), []);
  evidence.scenarios[context.name] = { before, requestId, sessions, calls, waiting, youth, gov, first, pairs, saved, failed, counts };
});

test('T4-16: 정부24 커밋 직후 API가 중지되면 부팅 때 확정 증거를 보존한다', { skip: real, timeout: 50000 }, async (context) => {
  const replay = await startReplayServer();
  context.after(() => replay.close());
  replay.resume();
  await startApi('AFTER_COMMIT', replay.origin);
  const input = { source: 'gov24', requestId: randomUUID() };
  const accepted = await http('runs', input);
  assert.equal(accepted.status, 202);
  await api.wait('PAUSED', () => true, 40000);
  const id = accepted.body.run.id;
  const before = await snapshot();
  assert.equal(before.runs[0].status, 'RUNNING');
  assert.equal(before.runs[0].commit_outcome, 'COMMITTED');
  await kill(api);
  await startApi('', replay.origin);
  // 상태 API의 복구 기회를 주기 전에 부팅 직후의 DB 행을 직접 확인
  const boot = await snapshot();
  assert.deepEqual(boot.runs[0], { ...before.runs[0], status: 'INTERRUPTED',
    failures: [{ stage: 'RUN_STATE', reason: 'PROCESS_INTERRUPTED' }] });
  const recovered = (await http(`status?source=gov24&requestId=${input.requestId}`)).body;
  assert.equal(recovered.requestedRun.id, id);
  assert.equal(recovered.lastSuccessfulRun, null);
  assert.deepEqual(recovered.requestedRun.result, before.runs[0].result);
  const same = await http('runs', input);
  assert.equal(same.status, 200);
  assert.equal(same.body.run.id, id);
  assert.equal(replay.calls.length, 9);
  assert.deepEqual((await snapshot()).counts, before.counts);
  evidence.scenarios[context.name] = { before, boot, recovered };
});

test('T3-40: API 강제 재시작 동안 독립 CLI 소유 세션과 진행 상태 유지', { skip: real, timeout: 30000 }, async (context) => {
  await startApi();
  const cli = startCli('API');
  await cli.wait('PAUSED');
  const before = await status();
  const locks = await lockRows();
  await kill(api);
  await startApi();
  const after = await status();
  assert.equal(after.isRunning, true);
  assert.deepEqual(after.currentRun, before.currentRun);
  assert.deepEqual(await lockRows(), locks);
  assert.equal((await http('runs', { requestId: randomUUID() })).status, 409);
  cli.child.send('RESUME');
  const result = await completed(before.currentRun.id, cli);
  assert.deepEqual(await cli.finished, { code: 0, signal: null });
  evidence.scenarios[context.name] = { before, after, locks, ...result };
});

for (const trigger of ['CLI', 'CRON']) test(`T3-29~30,50: 접수 응답 유실 뒤 ${trigger} 실행 중 원래 요청 재확인`, { skip: real, timeout: 30000 }, async (context) => {
  await startApi('ACCEPTANCE_RESPONSE');
  const requestId = randomUUID();
  const client = httpRequest(`${origin}/api/v1/admin/ingestion/runs`, { method: 'POST',
    headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' },
  });
  // 응답 수신 전에 끊은 클라이언트 소켓의 예상 오류만 회수
  client.on('error', () => {});
  const closed = new Promise((resolve) => client.once('close', resolve));
  client.end(JSON.stringify({ requestId }));
  try {
    await api.wait('PAUSED');
    client.destroy();
    await closed;
  } finally { client.destroy(); api.child.send('RESUME'); }
  const original = await until(() => status(requestId), (value) => Boolean(value.requestedRun));
  const first = await completed(original.requestedRun.id, api);
  await kill(api);
  await startApi('API');
  const owner = trigger === 'CLI' ? startCli('API') : api;
  if (trigger === 'CRON') api.child.send('CRON');
  await owner.wait('PAUSED');
  const during = await status(requestId);
  assert.equal(during.isRunning, true);
  assert.equal(during.currentRun.trigger, trigger);
  assert.notEqual(during.currentRun.id, first.run.id);
  assert.deepEqual(during.requestedRun, first.run);
  const same = await http('runs', { requestId });
  assert.equal(same.status, 200);
  assert.deepEqual(same.body.run, first.run);
  assert.deepEqual((await http(`runs/${first.run.id}`)).body.run, first.run);
  assert.equal((await snapshot()).counts.runs, 2);
  owner.child.send('RESUME');
  const next = await completed(during.currentRun.id, owner);
  assert.equal(next.run.result.reviewCreatedCount, 0);
  if (trigger === 'CLI') assert.deepEqual(await owner.finished, { code: 0, signal: null });
  evidence.scenarios[context.name] = { requestId, first, during, same, next };
});

for (const contender of ['POST', 'STATUS']) test(`T3-42: 종료 행 잠금 중 ${contender} 경쟁과 정상 종료 보존`, { skip: real, timeout: 30000 }, async (context) => {
  await startApi();
  const cli = startCli('FINISH_ROW');
  await cli.wait('PAUSED');
  assert.deepEqual(await lockRows(), []);
  const [previous] = await db.query('SELECT id, status, commit_outcome FROM ingestion_runs');
  assert.equal(previous.status, 'RUNNING');
  let returned = false;
  const pending = (contender === 'POST' ? http('runs', { requestId: randomUUID() }) : http('status'))
    .then((response) => { returned = true; return response; });
  await until(() => db.query(`SELECT pid FROM pg_stat_activity WHERE datname = current_database()
    AND wait_event_type = 'Lock' AND query LIKE '%FOR UPDATE%'`), (rows) => rows.length > 0, 3000);
  assert.equal(returned, false);
  cli.child.send('RESUME');
  const response = await pending;
  assert.equal(response.status, contender === 'POST' ? 202 : 200);
  assert.deepEqual(await cli.finished, { code: 0, signal: null });
  const old = await http(`runs/${previous.id}`);
  assert.equal(old.body.run.status, 'SUCCESS');
  if (contender === 'POST') await completed(response.body.run.id, api);
  else assert.equal(response.body.lastRun.status, 'SUCCESS');
  assert.equal((await snapshot()).counts.reviews, 2);
  evidence.scenarios[context.name] = { previous, response, old: old.body };
});

test('T3-42: 종료 파일 로그 지연 중 새 접수와 이전 상세 보존', { skip: real, timeout: 30000 }, async (context) => {
  await startApi();
  const cli = startCli('FINISH_LOG');
  await cli.wait('PAUSED');
  const previous = await status();
  assert.equal(previous.isRunning, false);
  assert.equal(previous.lastRun.status, 'SUCCESS');
  const accepted = await http('runs', { requestId: randomUUID() });
  assert.equal(accepted.status, 202);
  const next = await completed(accepted.body.run.id, api);
  cli.child.send('RESUME');
  assert.deepEqual(await cli.finished, { code: 0, signal: null });
  assert.deepEqual((await http(`runs/${previous.lastRun.id}`)).body.run, previous.lastRun);
  assert.equal((await status()).lastSuccessfulRun.id, next.run.id);
  evidence.scenarios[context.name] = { previous, next };
});

test('T3-43: 격리 DB 접속 중단은 프록시 503이며 복구 후 기존 실행 보존', { skip: real, timeout: 30000 }, async (context) => {
  await startApi();
  const accepted = await http('runs', { requestId: randomUUID() });
  assert.equal(accepted.status, 202);
  const before = await completed(accepted.body.run.id, api);
  // 개발 DB와 다른, 이번 실행이 만든 DB임을 다시 확인한 후에만 접속 차단
  const [{ database }] = await db.query('SELECT current_database() AS database');
  assert.equal(created, true);
  assert.equal(database, name);
  assert.match(name, /^mvp3_step31_[a-f0-9]{32}$/);
  assert.notEqual(database, new URL(environment.DATABASE_URL).pathname.slice(1));
  await db.destroy();
  let unavailable;
  try {
    await host.query(`ALTER DATABASE "${name}" ALLOW_CONNECTIONS false`);
    // 차단 대상 DB의 연결만 종료하며 부모의 관리 연결은 유지
    await host.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1', [name]);
    unavailable = await http('status');
    assert.equal(unavailable.status, 503);
    assert.notEqual(unavailable.body.isRunning, false);
    assert.equal('lastRun' in unavailable.body, false);
  } finally {
    await host.query(`ALTER DATABASE "${name}" ALLOW_CONNECTIONS true`);
    await db.initialize();
  }
  const recovered = await status();
  assert.equal(recovered.isRunning, false);
  assert.deepEqual(recovered.lastRun, before.run);
  assert.deepEqual(recovered.lastSuccessfulRun, before.run);
  evidence.scenarios[context.name] = { before, unavailable, recovered };
});

test('T3-31,33: 실제 온통청년 WEB → CLI → CRON 수집과 DB 및 파일 로그 대조', { skip: !real, timeout: 1200000 }, async (context) => {
  assert.ok(environment.YOUTH_CENTER_API_KEY, '실제 API 키가 필요합니다.');
  await startApi();
  const results = [];
  const accepted = await http('runs', { requestId: randomUUID() });
  assert.equal(accepted.status, 202);
  results.push(await completed(accepted.body.run.id, api, 360000));
  const cli = startCli();
  const cliStart = await cli.wait('LOG', ({ entry }) => entry.event === 'RUN_STARTED');
  results.push(await completed(cliStart.entry.runId, cli, 360000));
  assert.deepEqual(await cli.finished, { code: 0, signal: null });
  const oldIds = results.map(({ run }) => run.id);
  api.child.send('CRON');
  const cronStart = await api.wait('LOG', ({ entry }) => entry.event === 'RUN_STARTED' && !oldIds.includes(entry.runId));
  results.push(await completed(cronStart.entry.runId, api, 360000));
  assert.deepEqual(results.map(({ run }) => run.trigger), ['WEB', 'CLI', 'CRON']);
  assert.equal(new Set(results.map(({ run }) => run.id)).size, 3);
  assert.ok(results[0].run.result.counts.NEW > 0);
  const rows = await snapshot();
  assert.equal(rows.counts.runs, 3);
  assert.equal(rows.counts.public, 0);
  assert.deepEqual(rows.locks, []);
  evidence.scenarios[context.name] = { accepted, results };
});
