const assert = require('node:assert/strict');
const { test } = require('node:test');
const { spawn, spawnSync } = require('node:child_process');
const { createHash, randomBytes, scryptSync } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { Client } = require('pg');

const root = path.resolve(__dirname, '../../../..');
const image = process.env.STEP34_IMAGE ?? 'youth-kkultong-mvp3-step34:8ba5d9c';
const baseline = path.resolve(root, process.env.STEP34_BASELINE ?? 'backups/mvp3-step18-20261119-121231');
const sourceDb = process.env.STEP34_SOURCE_DB ?? 'youth-kkultong-db-1';
const sourceApi = process.env.STEP34_SOURCE_API ?? 'youth-kkultong-api-1';
const tables = [['policies', 'id'], ['source_policies', 'id'], ['policy_reviews', 'id'],
  ['regions', 'code'], ['migrations', 'id'], ['ingestion_runs', 'id']];

/** 인증정보가 섞일 수 있는 원문 대신 명령 종류와 종료 코드만 오류에 포함 */
function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: root, timeout: 60000, maxBuffer: 64 * 1024 * 1024, ...options });
  assert.equal(result.status, 0, `${command} ${args[0]} 실패 (종료 ${result.status})`);
  return result.stdout;
}

/** Docker 설정을 메모리에서만 해석 */
function inspect(name) { return JSON.parse(run('docker', ['inspect', name]).toString())[0]; }
/** 백업 파일과 로그의 바이트 무결성 계산 */
function sha(bytes) { return createHash('sha256').update(bytes).digest('hex'); }

/** 진행 조건을 실제 상태로 확인하며 제한 시간 내 대기 */
async function until(read, ready, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await read();
    if (ready(value)) return value;
    await delay(500);
  }
  throw new Error('실제 실행 상태 확인 시간 초과');
}

/** 원본 컨테이너의 비밀 설정은 출력하지 않고 DB 행 해시와 로그 해시만 수집 */
function originalSnapshot(settings) {
  const url = new URL(settings.DATABASE_URL);
  const selects = tables.map(([table, key]) => `SELECT '${table}' AS name,count(*)::int AS count,
    md5(coalesce(string_agg(to_jsonb(t)::text,'' ORDER BY "${key}"),'')) AS checksum FROM "${table}" t`);
  const rows = run('docker', ['exec', sourceDb, 'psql', '-X', '-q', '-v', 'ON_ERROR_STOP=1',
    '-U', decodeURIComponent(url.username), '-d', decodeURIComponent(url.pathname.slice(1)), '-Atc',
    `BEGIN READ ONLY; SELECT json_agg(t) FROM (${selects.join(' UNION ALL ')}) t; COMMIT;`]);
  const logs = run('docker', ['exec', sourceApi, 'sh', '-c',
    'cd /app/logs && find . -type f -exec sha256sum {} \\;']).toString().trim().split('\n').sort();
  return { rows: JSON.parse(rows.toString()), logs, scheduleEnabled: settings.POLICY_SCHEDULE_ENABLED };
}

/** 전체 행의 정렬된 해시로 시각 정밀도와 NULL을 포함한 실제 데이터 보존 확인 */
async function snapshot(client, includeRuns = true) {
  const result = {};
  for (const [table, key] of tables.filter(([table]) => includeRuns || table !== 'ingestion_runs')) {
    result[table] = (await client.query(`SELECT count(*)::int AS count,
      md5(coalesce(string_agg(to_jsonb(t)::text,'' ORDER BY "${key}"),'')) AS checksum FROM "${table}" t`)).rows[0];
  }
  return result;
}

/** 민감한 인자는 환경으로 전달하고 출력을 가린 뒤 실제 프로세스 종료 상태 보존 */
function start(command, args, environment, output, secrets) {
  const childEnvironment = { ...process.env, ...environment };
  // 하위 Node 검증을 독립 실행해 부모 테스트의 재귀 실행 방지 표시가 실제 검증을 생략하지 않도록 정리
  delete childEnvironment.NODE_TEST_CONTEXT;
  const child = spawn(command, args, { cwd: root, env: childEnvironment,
    stdio: ['ignore', 'pipe', 'pipe'], timeout: 600000 });
  let text = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { text += String(chunk); });
  const finished = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => {
      for (const secret of secrets.filter(Boolean)) text = text.replaceAll(secret, '[REDACTED]');
      fs.writeFileSync(output, text, { mode: 0o600 });
      resolve({ code, signal });
    });
  });
  return { child, finished };
}

test('T3-27,33~34,47: MVP2 백업 복원 → 새 이미지 Migration·API·실제 CLI → 실행 증거 포함 재백업·복원', { timeout: 900000 }, async () => {
  process.umask(0o077);
  const suffix = randomBytes(6).toString('hex');
  const prefix = `mvp3-step34-${suffix}`;
  const names = { db: `${prefix}-db`, api: `${prefix}-api`, cli: `${prefix}-cli`, failed: `${prefix}-failed` };
  const volume = `${prefix}-logs`;
  const artifact = path.join(root, 'backups', `${prefix}-${Date.now()}`);
  fs.mkdirSync(artifact, { mode: 0o700 });
  const report = { status: 'RUNNING', startedAt: new Date().toISOString(), image, baseline: path.relative(root, baseline), phases: [] };
  const settings = Object.fromEntries(inspect(sourceApi).Config.Env.map((entry) => {
    const index = entry.indexOf('='); return [entry.slice(0, index), entry.slice(index + 1)];
  }));
  assert.ok(settings.YOUTH_CENTER_API_KEY, '실제 외부 수집 키가 필요합니다.');
  const password = randomBytes(24).toString('hex');
  const adminPassword = randomBytes(24).toString('base64url');
  const salt = randomBytes(16);
  const adminSecret = randomBytes(32).toString('base64');
  const secrets = [password, adminPassword, adminSecret, settings.YOUTH_CENTER_API_KEY];
  const origin = 'http://localhost:3000';
  const beforeOriginal = originalSnapshot(settings);
  fs.writeFileSync(path.join(artifact, 'original-before.json'), JSON.stringify(beforeOriginal, null, 2));
  let client, rollback, active, networkCreated = false, volumeCreated = false, success = false;
  let phase = 'BASELINE';
  try {
    const dump = fs.readFileSync(path.join(baseline, 'database.dump'));
    assert.equal(sha(dump), fs.readFileSync(path.join(baseline, 'database.sha256'), 'utf8').split(/\s+/)[0]);
    report.baselineDumpSha256 = sha(dump);
    const oldLogs = fs.readFileSync(path.join(baseline, 'logs/policies-import.jsonl'));
    run('tar', ['-C', path.join(baseline, 'logs'), '-cf', path.join(artifact, 'before-migration-logs.tar'), '.']);
    const imageId = inspect(image).Id;
    report.imageId = imageId;
    run('docker', ['network', 'create', prefix]); networkCreated = true;
    run('docker', ['volume', 'create', volume]); volumeCreated = true;
    run('docker', ['run', '--detach', '--name', names.db, '--network', prefix, '--network-alias', 'db',
      '--env', 'POSTGRES_PASSWORD', '--env', 'POSTGRES_USER=youth_kkultong', '--env', 'POSTGRES_DB=youth_rehearsal',
      '--publish', '127.0.0.1::5432', '--tmpfs', '/var/lib/postgresql/data', 'postgres:17.11-bookworm'],
    { env: { ...process.env, POSTGRES_PASSWORD: password } });
    await until(async () => spawnSync('docker', ['exec', names.db, 'pg_isready', '-h', '127.0.0.1', '-U', 'youth_kkultong']).status, (code) => code === 0);
    const port = run('docker', ['port', names.db, '5432']).toString().trim().split(':')[1];
    const url = `postgresql://youth_kkultong:${password}@127.0.0.1:${port}/youth_rehearsal`;
    const internalUrl = `postgresql://youth_kkultong:${password}@db:5432/youth_rehearsal`;
    secrets.push(url, internalUrl);
    client = new Client({ connectionString: url, options: '-c timezone=Asia/Seoul' });
    await client.connect();
    assert.equal((await client.query("SELECT count(*)::int AS n FROM pg_tables WHERE schemaname='public'")).rows[0].n, 0);
    run('docker', ['exec', '-i', names.db, 'pg_restore', '-U', 'youth_kkultong', '-d', 'youth_rehearsal',
      '--exit-on-error', '--single-transaction', '--no-owner', '--no-acl'], { input: dump });
    const legacy = await snapshot(client, false);
    assert.equal(legacy.migrations.count, 3);
    assert.ok(legacy.policies.count > 0 && legacy.policy_reviews.count > 0);
    assert.equal((await client.query("SELECT to_regclass('ingestion_runs') AS name")).rows[0].name, null);
    // 복원 환경의 구버전 API·CLI는 기동하지 않고 실제 접속 수와 공통 수집 잠금으로 쓰기 중단 확인
    const writers = (await client.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()')).rows[0].n;
    assert.equal(writers, 0);
    assert.equal((await client.query('SELECT pg_try_advisory_lock(202610180001::bigint) AS acquired')).rows[0].acquired, true);
    const dumpOutput = fs.openSync(path.join(artifact, 'before-migration.dump'), 'wx', 0o600);
    try {
      run('docker', ['exec', names.db, 'pg_dump', '-U', 'youth_kkultong', '-d', 'youth_rehearsal', '-Fc', '--no-owner', '--no-acl'],
        { stdio: ['ignore', dumpOutput, 'pipe'] });
    } finally { fs.closeSync(dumpOutput); }
    const archive = fs.readFileSync(path.join(artifact, 'before-migration-logs.tar'));
    run('docker', ['run', '--rm', '-i', '--user', '0', '--network', 'none', '--mount', `type=volume,src=${volume},dst=/logs`,
      'postgres:17.11-bookworm', 'sh', '-c', 'tar -C /logs -xf - && chown -R 1000:1000 /logs'], { input: archive });
    const environment = { DATABASE_URL: internalUrl, TZ: 'Asia/Seoul', POLICY_SCHEDULE_ENABLED: 'false',
      YOUTH_CENTER_API_KEY: settings.YOUTH_CENTER_API_KEY, YOUTH_CENTER_PAGE_SIZE: '50',
      YOUTH_CENTER_REQUEST_DELAY_MS: '3000', YOUTH_CENTER_MAX_ATTEMPTS: '3', POLICY_IMPORT_BATCH_SIZE: '200' };
    const common = ['--network', prefix, '--mount', `type=volume,src=${volume},dst=/app/logs`,
      ...Object.keys(environment).flatMap((key) => ['--env', key])];
    phase = 'MIGRATION';
    const migration = start('docker', ['run', '--rm', ...common, image, 'npm', 'run', 'migration:run', '--workspace', 'apps/api'],
      environment, path.join(artifact, 'migration.log'), secrets);
    active = migration;
    assert.equal((await migration.finished).code, 0, '새 이미지 Migration 실패'); active = null;
    const migrated = await snapshot(client);
    for (const [table] of tables.filter(([table]) => !['ingestion_runs', 'migrations'].includes(table))) assert.deepEqual(migrated[table], legacy[table], `Migration 중 ${table} 변경`);
    assert.equal(migrated.migrations.count, 4); assert.equal(migrated.ingestion_runs.count, 0);
    assert.equal((await client.query('SELECT pg_advisory_unlock(202610180001::bigint) AS released')).rows[0].released, true);
    report.migration = { legacy, migrated, writers, legacyWritersStarted: false, preserved: true };
    report.phases.push('BASELINE_RESTORED', 'WRITERS_STOPPED', 'PRE_MIGRATION_BACKUP', 'MIGRATION_APPLIED');
    console.log(`전환 Migration 완료: 공개 ${legacy.policies.count}건, 검수 ${legacy.policy_reviews.count}건 보존`);
    phase = 'API_SWITCH';
    const adminValues = { ADMIN_USERNAME: 'step34-reviewer', ADMIN_WEB_ORIGIN: origin,
      ADMIN_PASSWORD_HASH: `scrypt$16384$8$1$${salt.toString('base64')}$${scryptSync(adminPassword, salt, 64).toString('base64')}`,
      ADMIN_AUTH_SECRET: adminSecret };
    run('docker', ['run', '--detach', '--name', names.api, '--publish', '127.0.0.1::4000', ...common,
      ...Object.keys(adminValues).flatMap((key) => ['--env', key]), image],
    { env: { ...process.env, ...environment, ...adminValues } });
    assert.equal(inspect(names.api).Image, imageId);
    const apiPort = run('docker', ['port', names.api, '4000']).toString().trim().split(':')[1];
    const base = `http://127.0.0.1:${apiPort}/api/v1`;
    await until(async () => {
      try { return (await fetch(`${base}/health`, { signal: AbortSignal.timeout(2000) })).status; }
      catch { return 0; }
    }, (status) => status === 200);
    let cookie;
    /** 실제 관리자 인증과 요청 출처 검사를 통과한 HTTP 응답만 반환 */
    async function request(route, body, expected = 200) {
      const response = await fetch(`${base}${route}`, { method: body === undefined ? 'GET' : 'POST',
        headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body === undefined ? {} : { Origin: origin, 'Content-Type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30000) });
      assert.equal(response.status, expected, `${route} HTTP 상태 불일치`);
      return { body: await response.json(), cookie: response.headers.get('set-cookie')?.split(';')[0] };
    }
    await request('/admin/ingestion/runs', undefined, 401);
    cookie = (await request('/admin/auth/login', { username: adminValues.ADMIN_USERNAME, password: adminPassword })).cookie;
    assert.ok(cookie);
    const initialStatus = (await request('/admin/ingestion/status')).body;
    assert.equal(initialStatus.isRunning, false); assert.equal(initialStatus.activityWarning, null);
    assert.equal(initialStatus.lastRun, null);
    const pending = (await request('/admin/reviews?status=PENDING&limit=100')).body;
    assert.ok(pending.items.every((row) => Object.hasOwn(row, 'importance')));
    const publishedBefore = (await client.query('SELECT id, to_jsonb(p)-\'view_count\'-\'updated_at\' AS stable FROM policies p ORDER BY id')).rows;
    const historyBefore = (await client.query("SELECT id, to_jsonb(r) AS value FROM policy_reviews r WHERE status<>'PENDING' ORDER BY id")).rows;
    report.api = { imageId: inspect(names.api).Image, initialStatus, pendingCount: pending.pagination.total,
      unauthenticatedStatus: 401, loginStatus: 200 };
    report.resources = { ...names, network: prefix, logVolume: volume };
    report.phases.push('NEW_API_READY');
    fs.writeFileSync(path.join(artifact, 'verification.json'), JSON.stringify(report, null, 2));

    phase = 'FIRST_COLLECTION';
    console.log('동일 이미지의 실제 CLI 첫 수집 시작: 페이지 크기 50, 요청 간격 3초');
    const cli = start('docker', ['run', '--rm', '--name', names.cli, ...common, image, 'node', 'apps/api/dist/cli/import-policies.js'],
      environment, path.join(artifact, 'first-collection.log'), secrets);
    active = cli;
    const accepted = await until(async () => (await request('/admin/ingestion/status')).body,
      (value) => value.currentRun?.trigger === 'CLI');
    const runId = accepted.currentRun.id;
    assert.equal(inspect(names.cli).Image, imageId);
    report.firstCollection = { runId, imageId, accepted: accepted.currentRun };
    assert.equal((await cli.finished).code, 0, '새 이미지 실제 CLI 수집 실패'); active = null;
    const current = (await request('/admin/ingestion/status')).body;
    const detail = (await request(`/admin/ingestion/runs/${runId}`)).body.run;
    assert.equal(current.isRunning, false); assert.equal(current.activityWarning, null);
    assert.equal(detail.status, 'SUCCESS'); assert.equal(detail.commitOutcome, 'COMMITTED');
    assert.equal(current.lastSuccessfulRun.id, runId);
    assert.equal(current.lastSuccessfulRun.collectedAt, detail.collectedAt);
    const [saved] = (await client.query('SELECT to_jsonb(r) AS value FROM ingestion_runs r WHERE id=$1', [runId])).rows;
    assert.equal(saved.value.status, detail.status); assert.deepEqual(saved.value.result, detail.result);
    const logsAfter = run('docker', ['exec', names.api, 'cat', '/app/logs/policies-import.jsonl']);
    assert.equal(logsAfter.subarray(0, oldLogs.length).equals(oldLogs), true, '기존 로그 접두부 변경');
    const finishedLog = logsAfter.toString().trim().split('\n').map(JSON.parse)
      .find((entry) => entry.runId === runId && entry.event === 'RUN_FINISHED');
    assert.equal(finishedLog.status, 'SUCCESS'); assert.equal(finishedLog.commitOutcome, 'COMMITTED');
    assert.deepEqual(detail.result.counts, { ...finishedLog.counts, MISSING: finishedLog.missingCount });
    assert.equal(detail.result.reviewCreatedCount, finishedLog.reviewCreatedCount);
    assert.deepEqual((await client.query('SELECT id, to_jsonb(p)-\'view_count\'-\'updated_at\' AS stable FROM policies p ORDER BY id')).rows,
      publishedBefore, '미승인 수집에서 공개 UUID·본문 변경');
    assert.deepEqual((await client.query("SELECT id, to_jsonb(r) AS value FROM policy_reviews r WHERE id=ANY($1::uuid[]) ORDER BY id",
      [historyBefore.map((row) => row.id)])).rows, historyBefore, '기존 검수 이력 변경');
    report.firstCollection = { ...report.firstCollection, detail, db: saved.value, finishedLog,
      publicUuidsAndBodiesPreserved: true, processedHistoryPreserved: true, legacyLogPrefixPreserved: true };
    report.phases.push('FIRST_CLI_SUCCESS');
    console.log(`실제 첫 수집 완료: ${JSON.stringify(detail.result.counts)}`);

    // 정상 실행과 실패·NULL 집계 모두 실제 진입점으로 생성해 백업 복원에서 함께 대조
    phase = 'FAILURE_EVIDENCE';
    const committedBeforeFailure = await snapshot(client);
    const failure = start('docker', ['run', '--rm', '--name', names.failed, ...common, image, 'node', 'apps/api/dist/cli/import-policies.js'],
      { ...environment, YOUTH_CENTER_API_KEY: '' }, path.join(artifact, 'missing-key-collection.log'), secrets);
    active = failure;
    assert.equal((await failure.finished).code, 1, '키 누락 CLI의 실패 종료 확인 실패'); active = null;
    const failed = (await request('/admin/ingestion/status')).body;
    assert.equal(failed.lastRun.status, 'FAILED'); assert.equal(failed.lastRun.commitOutcome, 'NOT_COMMITTED');
    assert.equal(failed.lastRun.result, null); assert.equal(failed.lastSuccessfulRun.id, runId);
    const afterFailure = await snapshot(client);
    for (const [table] of tables.filter(([table]) => table !== 'ingestion_runs')) assert.deepEqual(afterFailure[table], committedBeforeFailure[table], `실패 수집 중 ${table} 변경`);
    report.failedCollection = failed.lastRun;
    report.runSamples = (await client.query('SELECT to_jsonb(r) AS value FROM ingestion_runs r ORDER BY accepted_at LIMIT 5')).rows.map((row) => row.value);
    report.phases.push('FAILED_RUN_RECORDED');

    phase = 'BACKUP_RESTORE';
    // 실제로 기동했던 새 API를 중지하고 접속·활성 실행이 사라진 뒤 같은 검증기로 백업과 별도 빈 DB 복원
    run('docker', ['stop', '--time', '120', names.api]);
    assert.equal(inspect(names.api).State.Running, false);
    assert.equal((await client.query("SELECT count(*)::int AS n FROM ingestion_runs WHERE status IN ('ACCEPTED','RUNNING')")).rows[0].n, 0);
    await client.end(); client = null;
    const backupDirectory = path.join(artifact, 'current-state');
    const backupCheck = start(process.execPath, ['--test', 'apps/api/test/live/backup-restore.live.cjs'], {
      BACKUP_SOURCE_DB: names.db, BACKUP_SOURCE_API: names.api, BACKUP_DIRECTORY: backupDirectory,
    }, path.join(artifact, 'backup-verification.log'), secrets);
    active = backupCheck;
    assert.equal((await backupCheck.finished).code, 0, '실행 증거를 포함한 백업 복원 검증 실패'); active = null;
    const verified = JSON.parse(fs.readFileSync(path.join(backupDirectory, 'verification.json'), 'utf8'));
    assert.equal(verified.status, 'PASS'); assert.equal(verified.rowAndSchemaEquality, true);
    assert.equal(verified.source.ingestion_runs.count, 2);
    assert.equal(verified.ingestionApi.total, 2); assert.equal(verified.ingestionApi.details, 2);
    assert.equal(verified.ingestionApi.lastSuccessfulRunId, runId);
    report.backupRestore = verified;
    report.phases.push('MVP3_BACKUP_RESTORED');
    console.log('실행 2건과 정책·검수·지역·Migration·로그의 별도 빈 DB 복원 통과');

    phase = 'ROLLBACK_RESTORE';
    client = new Client({ connectionString: url, options: '-c timezone=Asia/Seoul' }); await client.connect();
    await client.query('CREATE DATABASE youth_rollback TEMPLATE template0');
    const rollbackUrl = new URL(url); rollbackUrl.pathname = '/youth_rollback';
    rollback = new Client({ connectionString: rollbackUrl.href, options: '-c timezone=Asia/Seoul' }); await rollback.connect();
    assert.equal((await rollback.query("SELECT count(*)::int AS n FROM pg_tables WHERE schemaname='public'")).rows[0].n, 0);
    run('docker', ['exec', '-i', names.db, 'pg_restore', '-U', 'youth_kkultong', '-d', 'youth_rollback',
      '--exit-on-error', '--single-transaction', '--no-owner', '--no-acl'], { input: fs.readFileSync(path.join(artifact, 'before-migration.dump')) });
    assert.deepEqual(await snapshot(rollback, false), legacy);
    assert.equal((await rollback.query("SELECT to_regclass('ingestion_runs') AS name")).rows[0].name, null);
    report.rollback = { beforeMigrationRowsRestored: true, ingestionRunsAbsent: true, rows: legacy };
    report.phases.push('PRE_MIGRATION_BACKUP_RESTORED');
    success = true;
  } catch (error) {
    report.failure = { phase, name: error.name, message: error.message };
    // 실패한 실제 외부 호출도 단계·안전한 원인·로그를 남긴 뒤 검증 자원을 정리
    try {
      if (client && (await client.query("SELECT to_regclass('ingestion_runs') AS name")).rows[0].name) {
        report.failureRuns = (await client.query(`SELECT id,status,stage,commit_outcome,result,failures
          FROM ingestion_runs ORDER BY accepted_at DESC LIMIT 5`)).rows;
      }
    } catch { report.failureReadbackUnavailable = true; }
    try {
      if (volumeCreated) {
        let logs = run('docker', ['run', '--rm', '--network', 'none', '--mount',
          `type=volume,src=${volume},dst=/logs,readonly`, 'postgres:17.11-bookworm',
          'cat', '/logs/policies-import.jsonl']).toString();
        for (const secret of secrets.filter(Boolean)) logs = logs.replaceAll(secret, '[REDACTED]');
        fs.writeFileSync(path.join(artifact, 'failed-ingestion.jsonl'), logs);
      }
    } catch { report.failureLogUnavailable = true; }
    throw error;
  } finally {
    phase = 'CLEANUP';
    const cleanupErrors = [];
    for (const connection of [client, rollback]) {
      try { await connection?.end(); } catch { cleanupErrors.push('DB_CONNECTION'); }
    }
    // 실패 중인 Docker 명령도 종료한 뒤 이번 검증이 만든 정확한 이름의 자원만 제거
    if (active && active.child.exitCode === null && active.child.signalCode === null) {
      active.child.kill('SIGTERM');
      try { await active.finished; } catch { cleanupErrors.push('CHILD_PROCESS'); }
    }
    for (const name of Object.values(names)) {
      try {
        const found = run('docker', ['ps', '-a', '--filter', `name=^/${name}$`, '--format', '{{.Names}}']).toString().trim();
        if (found) run('docker', ['rm', '--force', name]);
      } catch { cleanupErrors.push(name); }
    }
    try { if (volumeCreated) run('docker', ['volume', 'rm', volume]); } catch { cleanupErrors.push('LOG_VOLUME'); }
    try { if (networkCreated) run('docker', ['network', 'rm', prefix]); } catch { cleanupErrors.push('NETWORK'); }
    try {
      const afterOriginal = originalSnapshot(settings);
      fs.writeFileSync(path.join(artifact, 'original-after.json'), JSON.stringify(afterOriginal, null, 2));
      report.originalUnchanged = JSON.stringify(afterOriginal) === JSON.stringify(beforeOriginal);
      if (!report.originalUnchanged) cleanupErrors.push('ORIGINAL_CHANGED');
    } catch { cleanupErrors.push('ORIGINAL_READBACK'); }
    report.cleanupSucceeded = cleanupErrors.length === 0;
    report.cleanupErrors = cleanupErrors;
    report.status = success && report.cleanupSucceeded ? 'PASS' : 'FAIL';
    report.finishedAt = new Date().toISOString();
    fs.writeFileSync(path.join(artifact, 'verification.json'), JSON.stringify(report, null, 2));
    const files = fs.readdirSync(artifact).filter((file) => fs.statSync(path.join(artifact, file)).isFile() && file !== 'SHA256SUMS');
    fs.writeFileSync(path.join(artifact, 'SHA256SUMS'), files.map((file) => `${sha(fs.readFileSync(path.join(artifact, file)))}  ${file}\n`).join(''));
    console.log(`전환·복원 검증 ${report.status}: ${path.relative(root, artifact)}`);
    assert.equal(report.cleanupSucceeded, true, '검증 정리 또는 기존 데이터 보존 실패');
  }
});
