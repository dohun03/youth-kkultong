const assert = require('node:assert/strict');
const { test } = require('node:test');
const { spawnSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { Client } = require('pg');

const root = path.resolve(__dirname, '../../../..');
const backup = path.resolve(root, process.env.MVP4_BACKUP ?? 'backups/mvp3-step35-1796045204051/after');
const artifacts = path.resolve(root, '.local/mvp4-step1', `live-${Date.now()}`);
const container = `youth-kkultong-mvp4-step1-${process.pid}`;
const beforeApi = `${container}-before-api`;
const network = `${container}-network`;
const password = randomUUID();
const originalTables = ['policies', 'source_policies', 'policy_reviews', 'ingestion_runs', 'regions'];
const allTables = [...originalTables, 'policy_duplicate_relations', 'policy_duplicate_groups', 'ingestion_schedule_settings', 'migrations'];
const evidence = { checks: [], samples: {} };
fs.mkdirSync(artifacts, { recursive: true, mode: 0o700 });

/** 실행 명령의 인증값은 출력하지 않고 실패한 작업과 별도 로그만 보관 */
function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: root, timeout: 60000, maxBuffer: 64 * 1024 * 1024, ...options });
  if (result.status !== 0) {
    fs.writeFileSync(path.join(artifacts, 'command-error.log'), String(result.stderr).replaceAll(password, '****'));
  }
  assert.equal(result.status, 0, `${command} ${args[0]} 실패, command-error.log 확인`);
  return result.stdout;
}

/** 전체 행 비교에서 새 컬럼을 제외할 수 있도록 최초 컬럼 목록을 고정 */
async function snapshot(client, tables, columns) {
  const result = {};
  for (const table of tables) {
    const key = table === 'regions' ? 'code' : table === 'ingestion_schedule_settings' ? 'source' : 'id';
    const selection = columns ? columns[table].map((column) => `"${column}"`).join(',') : '*';
    result[table] = (await client.query(`SELECT count(*)::int AS count,
      md5(coalesce(string_agg(to_jsonb(t)::text, '' ORDER BY "${key}"), '')) AS checksum
      FROM (SELECT ${selection} FROM public."${table}") t`)).rows[0];
  }
  return result;
}

/** 원문과 양쪽 검수 스냅샷 전건의 온통청년 저장 해시를 대조 */
async function verifyHashes(client) {
  const { createYouthCenterPolicyContentHash: hash } = require('../../dist/modules/ingestion/sources/youth-center/youth-center-policy.hash.js');
  let count = 0;
  for (const table of ['policies', 'source_policies']) {
    for (const row of (await client.query(`SELECT raw_json,content_hash FROM ${table}`)).rows) {
      assert.equal(hash(row.raw_json), row.content_hash); count++;
    }
  }
  for (const row of (await client.query('SELECT raw_snapshot,content_hash,base_raw_snapshot,base_content_hash FROM policy_reviews')).rows) {
    assert.equal(hash(row.raw_snapshot), row.content_hash); count++;
    if (row.base_raw_snapshot !== null) { assert.equal(hash(row.base_raw_snapshot), row.base_content_hash); count++; }
  }
  return count;
}

/** 실제 HTTP 검색의 전체 페이지와 UUID 상세를 수집 */
async function publicSnapshot(origin) {
  const items = [];
  for (let page = 1; ; page++) {
    const response = await fetch(`${origin}/api/v1/policies/search`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ page, limit: 50, includeClosed: true, sort: 'newest' }) });
    assert.equal(response.status, 200);
    const body = await response.json(); items.push(...body.items);
    if (page >= body.pagination.totalPages) { assert.equal(items.length, body.pagination.total); break; }
  }
  const details = [];
  for (const item of items.slice(0, 5)) {
    const response = await fetch(`${origin}/api/v1/policies/${item.id}`);
    assert.equal(response.status, 200); details.push(await response.json());
  }
  return { items, details };
}

/** 제약 위반은 세이브포인트로 격리하고 원래 행을 보존 */
async function rejected(client, label, sql, code = '23514', values = []) {
  await client.query('SAVEPOINT invalid_write');
  let actual;
  try { await client.query(sql, values); } catch (error) { actual = error.code; }
  await client.query('ROLLBACK TO SAVEPOINT invalid_write');
  assert.equal(actual, code, label); evidence.checks.push({ label, code });
}

/** 새 스키마의 자료형, 범위, 쌍과 지연 외래 키를 실제 쓰기로 검증 */
async function verifyConstraints(client) {
  await client.query('BEGIN');
  try {
    for (const [label, sql, code] of [
      ['예약 출처', "UPDATE ingestion_schedule_settings SET source='invalid'"],
      ['예약 시 범위', 'UPDATE ingestion_schedule_settings SET hour=24'],
      ['예약 분 범위', 'UPDATE ingestion_schedule_settings SET minute=-1'],
      ['예약 버전', 'UPDATE ingestion_schedule_settings SET revision=0'],
      ['분야 미등록 코드', "UPDATE policies SET categories=ARRAY['INVALID']"],
      ['분야 NULL 원소', "UPDATE source_policies SET categories=ARRAY[NULL]::text[]"],
      ['검수 분야 미등록', "UPDATE policy_reviews SET categories=ARRAY['INVALID']"],
      ['조건 키 누락', `UPDATE policies SET condition_states='{"age":"KNOWN"}'`],
      ['조건 값 자료형', `UPDATE policies SET condition_states='{"age":null,"job":"KNOWN","school":"KNOWN","region":"KNOWN"}'`],
      ['조건 미등록 상태', `UPDATE policies SET condition_states='{"age":"INVALID","job":"KNOWN","school":"KNOWN","region":"KNOWN"}'`],
      ['미소속 숨김', 'UPDATE source_policies SET duplicate_hidden=true'],
      ['없는 그룹', "UPDATE source_policies SET duplicate_group_id='00000000-0000-4000-8000-000000000001'", '23503'],
      ['실행 출처', "UPDATE ingestion_runs SET source='invalid'"],
      ['신규 집계 소수', `UPDATE ingestion_runs SET result=jsonb_set(result,'{reviewCreatedCount}','0.5')`],
      ['과거 집계 초과', `UPDATE ingestion_runs SET result=jsonb_set(result,'{publicViewUpdatedCount}','2147483648')`],
      ['집계 NULL', `UPDATE ingestion_runs SET result=jsonb_set(result,'{reviewSupersededCount}','null')`],
      ['실패 기능 값', `UPDATE ingestion_runs SET status='FAILED',failures='[{"stage":"API","reason":"FAILED","endpoint":"invalid"}]'`],
      ['실패 비밀 필드', `UPDATE ingestion_runs SET status='FAILED',failures='[{"stage":"API","reason":"FAILED","key":"secret"}]'`],
    ]) await rejected(client, label, sql, code);
    const ids = (await client.query('SELECT id FROM source_policies ORDER BY id LIMIT 3')).rows.map((row) => row.id);
    const relation = `INSERT INTO policy_duplicate_relations (left_source_policy_id,right_source_policy_id,decision,is_candidate,needs_review,evidence)
      VALUES ($1,$2,'UNDECIDED',true,true,'{}')`;
    await rejected(client, '자기 쌍', relation, '23514', [ids[0], ids[0]]);
    await rejected(client, '역순 쌍', relation, '23514', [ids[1], ids[0]]);
    await client.query(relation, [ids[0], ids[1]]);
    await rejected(client, '중복 쌍', relation, '23505', [ids[0], ids[1]]);
    await rejected(client, '후보 재검수 상태', 'UPDATE policy_duplicate_relations SET needs_review=false');
    await rejected(client, '근거 객체', "UPDATE policy_duplicate_relations SET evidence='[]'");
    await rejected(client, '관계 이력 배열', "UPDATE policy_duplicate_relations SET history='{}'");
    await rejected(client, '관계 버전', 'UPDATE policy_duplicate_relations SET revision=0');
    const group = randomUUID();
    await client.query(`INSERT INTO policy_duplicate_groups (id,status,representative_source_policy_id) VALUES ($1,'ACTIVE',$2)`, [group, ids[0]]);
    // 대표 행이 아직 소속되지 않아도 INSERT는 허용하고 제약 검사 시점에 거부
    await rejected(client, '같은 그룹 소속 대표', 'SET CONSTRAINTS ALL IMMEDIATE', '23503');
    await client.query('UPDATE source_policies SET duplicate_group_id=$1 WHERE id=ANY($2::uuid[])', [group, ids.slice(0, 2)]);
    await client.query('SET CONSTRAINTS ALL IMMEDIATE');
    await rejected(client, '다른 그룹의 대표', 'UPDATE policy_duplicate_groups SET representative_source_policy_id=$1', '23503', [ids[2]]);
    await rejected(client, '사용 중 그룹 삭제', 'DELETE FROM policy_duplicate_groups', '23503');
    await rejected(client, '그룹 해시', "UPDATE policy_duplicate_groups SET pending_representative_content_hash='invalid'");
    await rejected(client, '종료 그룹 대표', "UPDATE policy_duplicate_groups SET status='CLOSED'");

    const request = randomUUID();
    const insertRun = `INSERT INTO ingestion_runs (source,trigger,request_id,requested_by,owner_pid,owner_backend_start)
      VALUES ($1,'WEB',$2,'migration-test',1,now())`;
    await client.query(insertRun, ['youthcenter', request]); await client.query(insertRun, ['gov24', request]);
    await rejected(client, '출처별 활성 실행', insertRun, '23505', ['gov24', randomUUID()]);
    await client.query(`UPDATE ingestion_runs SET status='INTERRUPTED',failures='[{"stage":"API","reason":"FAILED","endpoint":"serviceList"}]' WHERE request_id=$1`, [request]);
    await rejected(client, '출처와 요청 유일성', insertRun, '23505', ['gov24', request]);
    const common = { counts: { NEW: 0, CHANGED: 0, UNCHANGED: 1, MISSING: 0 }, reviewCreatedCount: 0, reviewSupersededCount: 0 };
    await client.query(`UPDATE ingestion_runs SET result=$1 WHERE commit_outcome='COMMITTED'`, [common]);
    assert.ok((await client.query("SELECT count(*)::int AS count FROM ingestion_runs WHERE result IS NOT NULL AND NOT result ? 'publicViewUpdatedCount'")).rows[0].count > 0);
  } finally { await client.query('ROLLBACK'); }
}

/** 복원 후 전체 행, 인덱스와 시퀀스의 동등성 비교 자료 */
async function structure(client) {
  return {
    indexes: (await client.query("SELECT tablename,indexname FROM pg_indexes WHERE schemaname='public' ORDER BY 1,2")).rows,
    constraints: (await client.query(`SELECT c.relname,k.conname,k.contype,k.convalidated,k.condeferrable,k.condeferred
      FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' ORDER BY 1,2`)).rows,
    sequence: (await client.query('SELECT last_value::text,is_called FROM migrations_id_seq')).rows,
  };
}

test('MVP3 운영 규모 백업에서 실제 CLI 이관과 HTTP 공개 보존 및 복원', { timeout: 240000 }, async (t) => {
  let client; let restored; let finalRestore; let app; let created = false; let apiCreated = false; let networkCreated = false; let completed = false;
  try {
    for (const line of fs.readFileSync(path.join(backup, 'SHA256SUMS'), 'utf8').trim().split('\n')) {
      const [expected, file] = line.split(/\s+/);
      const actual = createHash('sha256').update(fs.readFileSync(path.join(backup, file))).digest('hex');
      assert.equal(actual, expected); evidence[file] = actual;
    }
    run('docker', ['network', 'create', network]); networkCreated = true;
    run('docker', ['run', '-d', '--name', container, '--network', network, '-e', 'POSTGRES_USER=mvp4', '-e', 'POSTGRES_PASSWORD',
      '-e', 'POSTGRES_DB=mvp4_step1', '-e', 'TZ=Asia/Seoul', '-p', '127.0.0.1::5432', 'postgres:17.11-bookworm'],
    { env: { ...process.env, POSTGRES_PASSWORD: password } }); created = true;
    const port = JSON.parse(run('docker', ['inspect', container]))[0].NetworkSettings.Ports['5432/tcp'][0].HostPort;
    const url = `postgresql://mvp4:${password}@127.0.0.1:${port}/mvp4_step1`;
    for (let attempt = 0; ; attempt++) {
      const ready = spawnSync('docker', ['exec', container, 'pg_isready', '-U', 'mvp4', '-d', 'mvp4_step1']);
      if (ready.status === 0) break; assert.ok(attempt < 50); await delay(200);
    }
    run('docker', ['exec', '-i', container, 'pg_restore', '-U', 'mvp4', '-d', 'mvp4_step1', '--no-owner', '--no-privileges', '--exit-on-error'],
      { input: fs.readFileSync(path.join(backup, 'production.dump')) });
    client = new Client({ connectionString: url, options: '-c timezone=Asia/Seoul' }); await client.connect();
    evidence.environment = { container, port, version: (await client.query('SHOW server_version')).rows[0].server_version };
    assert.match(evidence.environment.version, /^17\./);
    const columns = {};
    for (const table of originalTables) columns[table] = (await client.query(`SELECT column_name FROM information_schema.columns
      WHERE table_schema='public' AND table_name=$1 ORDER BY ordinal_position`, [table])).rows.map((row) => row.column_name);
    evidence.before = await snapshot(client, originalTables, columns);
    evidence.hashesBefore = await verifyHashes(client);
    const { loadEnvironmentValues } = require('../../dist/common/environment.js');
    const env = { ...loadEnvironmentValues(), ...process.env, DATABASE_URL: url, POLICY_SCHEDULE_ENABLED: 'false', TZ: 'Asia/Seoul', YOUTH_CENTER_API_KEY: '' };
    const environmentKeys = ['DATABASE_URL', 'POLICY_SCHEDULE_ENABLED', 'TZ', 'YOUTH_CENTER_API_KEY', 'ADMIN_USERNAME', 'ADMIN_PASSWORD_HASH', 'ADMIN_AUTH_SECRET', 'ADMIN_WEB_ORIGIN'];
    const apiArgs = ['run', '-d', '--name', beforeApi, '--network', network, '-p', '127.0.0.1::4000'];
    for (const key of environmentKeys) if (env[key] !== undefined) apiArgs.push('-e', key);
    apiArgs.push('youth-kkultong-api:latest');
    evidence.previousApiImage = JSON.parse(run('docker', ['image', 'inspect', 'youth-kkultong-api:latest']))[0].Id;
    run('docker', apiArgs, { env: { ...env, DATABASE_URL: `postgresql://mvp4:${password}@${container}:5432/mvp4_step1` } }); apiCreated = true;
    const apiPort = JSON.parse(run('docker', ['inspect', beforeApi]))[0].NetworkSettings.Ports['4000/tcp'][0].HostPort;
    const beforeOrigin = `http://127.0.0.1:${apiPort}`;
    for (let attempt = 0; ; attempt++) {
      try { if ((await fetch(`${beforeOrigin}/api/v1/health`)).ok) break; } catch {}
      assert.ok(attempt < 100, '이전 API 시작 실패'); await delay(200);
    }
    const publicBefore = await publicSnapshot(beforeOrigin);
    run('docker', ['stop', beforeApi]); run('docker', ['rm', beforeApi]); apiCreated = false;
    assert.equal((await client.query("SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()")).rows[0].count, 0);
    assert.equal((await client.query("SELECT count(*)::int AS count FROM ingestion_runs WHERE status IN ('ACCEPTED','RUNNING')")).rows[0].count, 0);
    console.log('복원과 이전 HTTP 공개 집합 확인 완료');

    await t.test('표준 npm Migration 진입점과 재실행', async () => {
      const log = run('npm', ['run', 'migration:run'], { env }).toString();
      fs.writeFileSync(path.join(artifacts, 'migration-run.log'), log);
      const summary = log.match(/MVP4 공통 값 이관 집계: (\{[^\n]+\})/);
      assert.ok(summary); evidence.backfill = JSON.parse(summary[1]);
      const show = run('npm', ['run', 'migration:show'], { env }).toString();
      fs.writeFileSync(path.join(artifacts, 'migration-show.log'), show);
      assert.match(show, /\[X\] 5 AddCommonPolicyStorage1796770800000/);
      assert.match(run('npm', ['run', 'migration:run'], { env }).toString(), /No migrations are pending/);
    });
    await t.test('기존 행 전체와 해시 및 검수 이력 불변', async () => {
      evidence.after = await snapshot(client, originalTables, columns);
      assert.deepEqual(evidence.after, evidence.before);
      evidence.hashesAfter = await verifyHashes(client); assert.equal(evidence.hashesBefore, evidence.hashesAfter);
      evidence.statuses = (await client.query('SELECT status,count(*)::int FROM policy_reviews GROUP BY status ORDER BY status')).rows;
      evidence.newTables = (await client.query(`SELECT
        (SELECT count(*)::int FROM policy_duplicate_relations) AS relations,
        (SELECT count(*)::int FROM policy_duplicate_groups) AS groups,
        (SELECT count(*)::int FROM source_policies WHERE normalized_title IS NULL) AS missing_titles,
        (SELECT count(*)::int FROM policies WHERE condition_states IS NULL) AS missing_states`)).rows[0];
      assert.deepEqual(evidence.newTables, { relations: 0, groups: 0, missing_titles: 0, missing_states: 0 });
      evidence.samples.schedules = (await client.query('SELECT * FROM ingestion_schedule_settings ORDER BY source')).rows;
      assert.deepEqual(evidence.samples.schedules.map(({ source, enabled, hour, minute, revision }) => ({ source, enabled, hour, minute, revision })),
        ['gov24', 'youthcenter'].map((source) => ({ source, enabled: false, hour: 4, minute: 0, revision: 1 })));
    });
    await t.test('CHECK와 유일성 및 대표 지연 외래 키', async () => { await verifyConstraints(client); });
    await t.test('현재 API의 실제 공개 검색 전체와 기존 UUID 상세', async () => {
      Object.assign(process.env, env);
      app = await require('../../dist/main.js').createApplication(); await app.listen(0, '127.0.0.1');
      const current = await publicSnapshot(await app.getUrl());
      assert.deepEqual(current, publicBefore); evidence.public = { count: current.items.length, details: current.details.length, unchanged: true };
      await app.close(); app = null;
    });
    for (const [table, select] of [
      ['policies', 'id,categories,target_text,condition_states'], ['source_policies', 'id,categories,normalized_title,duplicate_group_id,duplicate_hidden'],
      ['policy_reviews', 'id,categories,status'], ['ingestion_runs', 'id,source,status,result,failures'],
    ]) evidence.samples[table] = (await client.query(`SELECT ${select} FROM ${table} ORDER BY id LIMIT 5`)).rows;
    evidence.indexes = (await client.query("SELECT tablename,indexname,indexdef FROM pg_indexes WHERE schemaname='public' ORDER BY 1,2")).rows;
    evidence.structure = await structure(client);

    await t.test('새 관계와 예약 및 신규 실행을 포함한 백업 복원', async () => {
      const dump = run('docker', ['exec', container, 'pg_dump', '-U', 'mvp4', '-d', 'mvp4_step1', '-Fc', '--no-owner', '--no-privileges']);
      fs.writeFileSync(path.join(artifacts, 'migrated.dump'), dump);
      run('docker', ['exec', container, 'createdb', '-U', 'mvp4', 'mvp4_restore']);
      run('docker', ['exec', '-i', container, 'pg_restore', '-U', 'mvp4', '-d', 'mvp4_restore', '--no-owner', '--no-privileges', '--exit-on-error'], { input: dump });
      restored = new Client({ connectionString: url.replace('/mvp4_step1', '/mvp4_restore'), options: '-c timezone=Asia/Seoul' }); await restored.connect();
      assert.deepEqual(await snapshot(restored, allTables), await snapshot(client, allTables));
      assert.deepEqual(await structure(restored), evidence.structure);
      await verifyConstraints(restored);
      // 본 이관 DB는 그대로 두고 복원본에서만 신규 관계, 대표와 실행을 확정
      const ids = (await restored.query('SELECT id FROM source_policies ORDER BY id LIMIT 2')).rows.map((row) => row.id);
      const group = randomUUID(); await restored.query('BEGIN');
      await restored.query(`INSERT INTO policy_duplicate_groups (id,status,representative_source_policy_id,history)
        VALUES ($1,'ACTIVE',$2,'[{"action":"CREATE","actor":null}]')`, [group, ids[0]]);
      await restored.query('UPDATE source_policies SET duplicate_group_id=$1 WHERE id=ANY($2::uuid[])', [group, ids]);
      await restored.query(`INSERT INTO policy_duplicate_relations (left_source_policy_id,right_source_policy_id,decision,is_candidate,needs_review,evidence)
        VALUES ($1,$2,'SAME',true,false,'{"ruleVersion":1}')`, ids);
      await restored.query("UPDATE ingestion_schedule_settings SET hour=5,minute=30,revision=2 WHERE source='gov24'");
      await restored.query(`INSERT INTO ingestion_runs (source,trigger,status,stage,commit_outcome,result,owner_pid,owner_backend_start,started_at,collected_at,finished_at)
        VALUES ('gov24','CLI','SUCCESS','COMPLETE','COMMITTED','{"counts":{"NEW":1,"CHANGED":0,"UNCHANGED":0,"MISSING":0},"reviewCreatedCount":1,"reviewSupersededCount":0}',1,now(),now(),now(),now())`);
      await restored.query('COMMIT');
      const enriched = run('docker', ['exec', container, 'pg_dump', '-U', 'mvp4', '-d', 'mvp4_restore', '-Fc', '--no-owner', '--no-privileges']);
      fs.writeFileSync(path.join(artifacts, 'with-new-records.dump'), enriched);
      run('docker', ['exec', container, 'createdb', '-U', 'mvp4', 'mvp4_restore_again']);
      run('docker', ['exec', '-i', container, 'pg_restore', '-U', 'mvp4', '-d', 'mvp4_restore_again', '--no-owner', '--no-privileges', '--exit-on-error'], { input: enriched });
      finalRestore = new Client({ connectionString: url.replace('/mvp4_step1', '/mvp4_restore_again'), options: '-c timezone=Asia/Seoul' }); await finalRestore.connect();
      evidence.restore = await snapshot(finalRestore, allTables);
      assert.deepEqual(evidence.restore, await snapshot(restored, allTables));
      assert.deepEqual(await structure(finalRestore), await structure(restored));
      evidence.samples.relations = (await finalRestore.query('SELECT * FROM policy_duplicate_relations LIMIT 5')).rows;
      evidence.samples.groups = (await finalRestore.query('SELECT * FROM policy_duplicate_groups LIMIT 5')).rows;
      evidence.backupChecksums = { migrated: createHash('sha256').update(dump).digest('hex'), enriched: createHash('sha256').update(enriched).digest('hex') };
    });
    assert.deepEqual(await snapshot(client, originalTables, columns), evidence.before);
    evidence.final = await snapshot(client, allTables);
    completed = true;
  } finally {
    if (app) await app.close();
    for (const connection of [client, restored, finalRestore]) if (connection) await connection.end();
    if (apiCreated) {
      const logs = spawnSync('docker', ['logs', beforeApi]);
      fs.writeFileSync(path.join(artifacts, 'before-api.log'), `${logs.stdout}\n${logs.stderr}`.replaceAll(password, '****'));
      spawnSync('docker', ['rm', '-f', beforeApi]);
    }
    if (created && (!completed || process.env.MVP4_KEEP_DB !== '1')) run('docker', ['rm', '-f', '-v', container]);
    else if (created) {
      fs.writeFileSync(path.join(artifacts, 'database.env'), `DATABASE_URL=postgresql://mvp4:${password}@127.0.0.1:${evidence.environment.port}/mvp4_step1\n`, { mode: 0o600 });
    }
    if (networkCreated && (!completed || process.env.MVP4_KEEP_DB !== '1')) run('docker', ['network', 'rm', network]);
    evidence.completed = completed;
    fs.writeFileSync(path.join(artifacts, 'evidence.json'), JSON.stringify(evidence, null, 2));
    console.log(`검증 근거: ${path.relative(root, artifacts)}`);
  }
});
