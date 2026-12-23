import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID, scryptSync } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { paceBrowserContext } from './api-pacing.mjs';
import { loginForAdminTests } from './admin-login.mjs';

const require = createRequire(import.meta.url);
const database = require('../../api/dist/database/data-source.js');
const { loadEnvironment } = require('../../api/dist/common/environment.js');
const { createApplication } = require('../../api/dist/main.js');
const { IngestionLogService } = require('../../api/dist/modules/ingestion/services/ingestion-log.service.js');
const { Logger } = require('@nestjs/common');
const { IngestionRunRepository } = require('../../api/dist/modules/ingestion/repositories/ingestion-run.repository.js');
const { IngestionLockService } = require('../../api/dist/modules/ingestion/connection/ingestion-lock.service.js');
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright');
const environment = loadEnvironment();
const name = `mvp3_step30_${randomUUID().replaceAll('-', '')}`;
const url = new URL(environment.DATABASE_URL);
url.pathname = `/${name}`;
const repository = new IngestionRunRepository();
const username = 'ingestion-reviewer';
const password = randomBytes(24).toString('base64url');
const counts = { counts: { NEW: 7, CHANGED: 2, UNCHANGED: 0, MISSING: 1 },
  reviewCreatedCount: 9, reviewSupersededCount: 2 };
const statusPath = '**/api/v1/admin/ingestion/status';
const detailPath = '**/api/v1/admin/ingestion/runs/*';
let host, db, api, app, child, project, browser, origin, cookies, logDirectory, created = false;

/** 테스트 웹이 사용할 임의의 로컬 포트 확보 */
async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** 별도 DB에 실제 Migration을 적용하고 실제 API와 프로덕션 웹 및 로그인 준비 */
before(async () => {
  Logger.overrideLogger(false);
  host = database.createDataSource(environment).setOptions({ entities: [], migrations: [] });
  await host.initialize();
  await host.query(`CREATE DATABASE "${name}" TEMPLATE template0`);
  created = true;
  db = database.createDataSource({ ...environment, DATABASE_URL: url.href });
  await db.initialize();
  await db.runMigrations();
  api = database.createDataSource({ ...environment, DATABASE_URL: url.href });
  origin = `http://127.0.0.1:${await freePort()}`;
  const salt = randomBytes(16);
  const factory = database.createDataSource;
  database.createDataSource = () => api;
  try {
    app = await createApplication({ ADMIN_USERNAME: username,
      ADMIN_PASSWORD_HASH: `scrypt$16384$8$1$${salt.toString('base64')}$${scryptSync(password, salt, 64).toString('base64')}`,
      ADMIN_AUTH_SECRET: randomBytes(32).toString('base64'), ADMIN_WEB_ORIGIN: origin, POLICY_SCHEDULE_ENABLED: 'false' });
  } finally { database.createDataSource = factory; }
  logDirectory = await mkdtemp('/tmp/mvp3-step30-logs-');
  Object.assign(app.get(IngestionLogService), { directory: logDirectory });
  await app.listen(0, '127.0.0.1');
  const webEnv = { ...process.env };
  for (const key of Object.keys(webEnv)) if (/PASSWORD|SECRET|TOKEN|KEY|DATABASE_URL/.test(key)) delete webEnv[key];
  child = spawn(process.execPath, [resolve('../api/test/fixtures/admin-proxy.cjs')], {
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'], env: { ...webEnv, NODE_OPTIONS: '', NEXT_TELEMETRY_DISABLED: '1',
      API_INTERNAL_URL: await app.getUrl(), PROXY_TEST_PORT: new URL(origin).port },
  });
  const output = [];
  child.stdout.on('data', (chunk) => output.push(chunk));
  child.stderr.on('data', (chunk) => output.push(chunk));
  await new Promise((resolve, reject) => {
    child.on('message', (message) => {
      if (message.event === 'PROJECT') project = message.path;
      if (message.event === 'READY') resolve();
    });
    child.once('error', reject);
    child.once('exit', async () => {
      await writeFile('/tmp/mvp3-step26-web-build.log', Buffer.concat(output));
      reject(new Error('검증 웹 시작 실패: /tmp/mvp3-step26-web-build.log 확인'));
    });
  });
  browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH });
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await loginForAdminTests(page, origin, username, password);
    cookies = await context.cookies();
  } finally { await context.close(); }
}, { timeout: 180000 });

beforeEach(async () => {
  // 이번 실행이 직접 만든 격리 DB인지 실제 접속 대상까지 확인한 뒤 초기화
  const [{ database: actual }] = await db.query('SELECT current_database() AS database');
  assert.equal(created, true);
  assert.match(name, /^mvp3_step30_[a-f0-9]{32}$/);
  assert.equal(actual, name);
  assert.notEqual(actual, new URL(environment.DATABASE_URL).pathname.slice(1));
  await db.query('TRUNCATE ingestion_runs, policy_reviews, source_policies, policies CASCADE');
});

/** 실패 시에도 이번 검증의 프로세스와 별도 DB만 정리 */
after(async () => {
  try { await browser?.close(); } finally {
    try {
      if (child && child.exitCode === null && child.signalCode === null) await new Promise((resolve) => {
        const timer = setTimeout(() => child.kill('SIGKILL'), 10000);
        child.once('exit', () => { clearTimeout(timer); resolve(); });
        child.kill('SIGTERM');
      });
      if (project?.startsWith(resolve('.next/admin-proxy-test-'))) await rm(project, { recursive: true, force: true, maxRetries: 3 });
    } finally {
      try { await app?.close(); } finally {
        try { if (db?.isInitialized) await db.destroy(); } finally {
          try {
            if (created) {
              await host.query(`DROP DATABASE "${name}" WITH (FORCE)`);
              if (process.env.STEP33_ACCEPTANCE === '1') {
                const remaining = await host.query('SELECT datname FROM pg_database WHERE datname = $1', [name]);
                assert.equal(remaining.length, 0);
                await writeFile('/tmp/step33-connected-cleanup.json', JSON.stringify({ database: name, remaining }, null, 2));
              }
            }
          }
          finally { if (host?.isInitialized) await host.destroy(); }
        }
      }
    }
  }
});

/** 실제 잠금과 저장소로 상태별 기록을 준비하고 활성 실행은 호출자가 잠금을 유지 */
async function seed({ trigger = 'CLI', status = 'SUCCESS', committed = status === 'SUCCESS',
  failures = [{ stage: 'LOCK_RELEASE', reason: 'CONNECTION_RELEASE_FAILED' }] } = {}) {
  const lock = new IngestionLockService(db);
  const connection = lock.createConnection();
  try {
    await connection.connect();
    assert.equal(await connection.tryLock(), true);
    const owner = await lock.getOwner(connection.runner);
    const run = await repository.createAccepted(connection.runner.manager, { trigger,
      requestId: trigger === 'WEB' ? randomUUID() : null, requestedBy: trigger === 'WEB' ? username : null, owner });
    if (status !== 'ACCEPTED') await repository.markRunning(connection.runner.manager, run.id, owner);
    if (committed) {
      await repository.markCommitUnknown(connection.runner.manager, run.id, owner);
      await connection.runner.startTransaction();
      // 합성 기록의 DB 시작 시각 이후로 실제 시간을 진행해 JS 밀리초 변환 뒤에도 시각 순서를 보존
      await connection.runner.query('SELECT pg_sleep(0.002)');
      const [{ now }] = await connection.runner.query('SELECT clock_timestamp() AS now');
      await repository.saveCommittedResult(connection.runner.manager, run.id, owner, counts, now);
      await connection.runner.commitTransaction();
    }
    if (status === 'SUCCESS') await repository.markSuccess(connection.runner.manager, run.id, owner);
    if (status === 'FAILED') await repository.markFailed(connection.runner.manager, run.id, owner, failures[0].stage, failures);
    if (status === 'INTERRUPTED') await repository.markInterrupted(connection.runner.manager, run.id, owner, [{ stage: 'RUN_STATE', reason: 'PROCESS_INTERRUPTED' }]);
    if (!['ACCEPTED', 'RUNNING'].includes(status)) await connection.close([]);
    return { id: run.id, connection };
  } catch (error) { await connection.close([]); throw error; }
}

/** 각 시나리오의 쿠키와 창을 분리하고 실제 서버의 호출 제한 유지 */
async function withPage(run, viewport = { width: 1280, height: 1000 }) {
  const context = await browser.newContext({ viewport });
  await paceBrowserContext(context);
  await context.addCookies(cookies);
  const page = await context.newPage();
  try { await run(page, context); } finally { await context.close(); }
}

/** 화면의 항목 이름으로 실제 표시값 확인 */
async function fact(region, label) {
  return region.locator('dl > div').filter({ has: region.page().getByText(label, { exact: true }) }).locator('dd').textContent();
}
const currentRegion = (page) => page.getByRole('region', { name: '현재 수집 상태', exact: true });
const detailRegion = (page) => page.getByRole('region', { name: '선택한 실행 상세', exact: true });

test('관리자 메뉴로 진입해 실제 API의 빈 상태를 표시한다', async () => {
  await withPage(async (page) => {
    await page.goto(`${origin}/admin/reviews`);
    await page.getByRole('link', { name: '수집 운영', exact: true }).click();
    await detailRegion(page).getByText('실행 기록 없음', { exact: true }).waitFor();
    await currentRegion(page).getByText('수집 대기 중', { exact: true }).waitFor();
    assert.equal(await page.getByRole('link', { name: '수집 운영', exact: true }).getAttribute('aria-current'), 'page');
    assert.equal(await fact(currentRegion(page), '마지막 정상 수집 시각'), '정상 수집 기록 없음');
    await page.screenshot({ path: '/tmp/mvp3-step26-empty.png', fullPage: true });
  });
});

test('마지막 실행 상세와 마지막 정상 수집 시각 및 여섯 집계를 실제 조회로 대조한다', async () => {
  const { id } = await seed();
  await withPage(async (page, context) => {
    await page.goto(`${origin}/admin/ingestion`);
    const detail = detailRegion(page);
    await detail.getByText('정상 종료', { exact: true }).waitFor();
    const response = await context.request.get(`${origin}/api/v1/admin/ingestion/runs/${id}`);
    assert.equal(response.status(), 200);
    const { run } = await response.json();
    assert.equal(await fact(detail, '실행 ID'), id);
    assert.equal(await fact(detail, '실행 방식'), '명령행 수집');
    assert.equal(await fact(detail, 'DB 반영 여부'), 'DB 반영 완료');
    for (const [label, value] of [['신규', 7], ['변경', 2], ['동일', 0], ['누락', 1], ['검수 생성', 9], ['검수 대체', 2]]) {
      assert.equal(await fact(detail, label), `${value}건`);
    }
    const lastNormal = currentRegion(page).locator('dl > div').filter({ hasText: '마지막 정상 수집 시각' }).locator('time');
    assert.equal(await lastNormal.getAttribute('datetime'), run.collectedAt);
    assert.match(await lastNormal.textContent(), /한국 시각/);
    await page.screenshot({ path: '/tmp/mvp3-step26-success.png', fullPage: true });
  });
});

test('현재 실행을 최근 종료 실행보다 먼저 선택하고 접수와 자동 수집을 표시한다', async () => {
  await seed();
  const active = await seed({ trigger: 'CRON', status: 'ACCEPTED', committed: false });
  try {
    await withPage(async (page) => {
      await page.goto(`${origin}/admin/ingestion`);
      await detailRegion(page).getByText('접수 완료', { exact: true }).waitFor();
      assert.equal(await fact(detailRegion(page), '실행 ID'), active.id);
      assert.equal(await fact(currentRegion(page), '현재 실행 ID'), active.id);
      assert.equal(await fact(currentRegion(page), '실행 방식'), '자동 수집');
      assert.equal(await fact(currentRegion(page), '시작 시각'), '시작 대기 중');
      await currentRegion(page).getByText('수집 중', { exact: true }).waitFor();
      await detailRegion(page).getByText('수집이 끝나면 확정 집계를 표시합니다.', { exact: true }).waitFor();
    });
  } finally { await active.connection.close([]); }
});

test('실행 중 DB 반영 확인 불가를 0건으로 바꾸지 않는다', async () => {
  const active = await seed({ status: 'RUNNING', committed: false });
  try {
    const owner = await new IngestionLockService(db).getOwner(active.connection.runner);
    await repository.markCommitUnknown(active.connection.runner.manager, active.id, owner);
    await withPage(async (page) => {
      await page.goto(`${origin}/admin/ingestion`);
      await detailRegion(page).getByText('실행 중', { exact: true }).waitFor();
      assert.equal(await fact(detailRegion(page), 'DB 반영 여부'), 'DB 반영 확인 중');
      await detailRegion(page).getByText('수집이 끝나면 확정 집계를 표시합니다.', { exact: true }).waitFor();
      assert.equal(await detailRegion(page).getByText('0건', { exact: true }).count(), 0);
    });
  } finally { await active.connection.close([]); }
});

test('새 실패 실행을 기본 선택하고 이전 마지막 정상 시각을 보존한다', async () => {
  const normal = await seed();
  const failed = await seed({ trigger: 'WEB', status: 'FAILED', committed: false,
    failures: [{ stage: 'API', reason: 'NON_RETRYABLE_HTTP', pageNum: 1, attempts: 1, httpStatus: 403 }] });
  await withPage(async (page, context) => {
    await page.goto(`${origin}/admin/ingestion`);
    await detailRegion(page).getByText('실패', { exact: true }).waitFor();
    assert.equal(await fact(detailRegion(page), '실행 ID'), failed.id);
    assert.equal(await fact(detailRegion(page), '실행 방식'), '웹 수동 수집');
    assert.equal(await fact(detailRegion(page), 'DB 반영 여부'), 'DB 미반영');
    await detailRegion(page).getByText('외부 API HTTP 오류로 수집을 중단했습니다.', { exact: true }).waitFor();
    const response = await context.request.get(`${origin}/api/v1/admin/ingestion/runs/${normal.id}`);
    const { run } = await response.json();
    assert.equal(await currentRegion(page).locator('time').first().getAttribute('datetime'), run.collectedAt);
  });
});

test('DB 반영 후 정리 실패와 확정 집계를 함께 표시한다', async () => {
  await seed({ status: 'FAILED', committed: true });
  await withPage(async (page) => {
    await page.goto(`${origin}/admin/ingestion`);
    await detailRegion(page).getByText('실패', { exact: true }).waitFor();
    assert.equal(await fact(detailRegion(page), 'DB 반영 여부'), 'DB 반영 완료');
    assert.equal(await fact(detailRegion(page), '신규'), '7건');
    await detailRegion(page).getByText('DB 연결 반환에 실패했습니다.', { exact: true }).waitFor();
    assert.equal(await fact(currentRegion(page), '마지막 정상 수집 시각'), '정상 수집 기록 없음');
    await page.screenshot({ path: '/tmp/mvp3-step26-committed-failure.png', fullPage: true });
  });
});

test('중단된 실행은 실제 종료 시각 확인 불가와 DB 반영 완료를 구분한다', async () => {
  await seed({ status: 'INTERRUPTED', committed: true });
  await withPage(async (page) => {
    await page.goto(`${origin}/admin/ingestion`);
    await detailRegion(page).getByText('실행 종료 결과 확인 불가', { exact: true }).waitFor();
    assert.equal(await fact(detailRegion(page), 'DB 반영 여부'), 'DB 반영 완료');
    assert.equal(await fact(detailRegion(page), '종료 시각'), '실제 종료 시각 확인 불가');
    assert.equal(await fact(detailRegion(page), '신규'), '7건');
  });
});

test('실제 잠금에 대응하는 기록이 없으면 실행 정보 확인 중으로 표시한다', async () => {
  const connection = new IngestionLockService(db).createConnection();
  try {
    await connection.connect();
    assert.equal(await connection.tryLock(), true);
    await withPage(async (page) => {
      await page.goto(`${origin}/admin/ingestion`);
      await currentRegion(page).getByText('수집 잠금 사용 중, 실행 정보 확인 중', { exact: true }).waitFor();
      await detailRegion(page).getByText('실행 기록 없음', { exact: true }).waitFor();
      assert.equal(await currentRegion(page).getByText('수집 대기 중', { exact: true }).count(), 0);
    });
  } finally { await connection.close([]); }
});

test('상태 확인 불가와 조회 실패를 수집 대기로 표시하지 않고 실제 재조회로 복구한다', async () => {
  await withPage(async (page) => {
    await page.route(statusPath, (route) => route.fulfill({ json: { source: 'youthcenter', checkedAt: new Date().toISOString(), isRunning: null,
      activityWarning: 'STATE_UNVERIFIED', currentRun: null, lastRun: null, lastSuccessfulRun: null, requestedRun: null } }));
    await page.goto(`${origin}/admin/ingestion`);
    await currentRegion(page).getByText('현재 수집 여부 확인 불가', { exact: true }).waitFor();
    await page.unroute(statusPath);
    await page.route(statusPath, (route) => route.fulfill({ status: 503, json: { message: '<script>비밀 원문</script>' } }));
    await page.getByRole('button', { name: '새로고침', exact: true }).click();
    await currentRegion(page).getByRole('alert').waitFor();
    assert.equal(await currentRegion(page).getByText('수집 대기 중', { exact: true }).count(), 0);
    assert.equal(await page.getByText('비밀 원문', { exact: false }).count(), 0);
    await page.screenshot({ path: '/tmp/mvp3-step26-status-error.png', fullPage: true });
    await page.unroute(statusPath);
    await page.getByRole('button', { name: '현재 상태 다시 조회', exact: true }).click();
    await currentRegion(page).getByText('수집 대기 중', { exact: true }).waitFor();
  });
});

test('상세의 404와 통신 오류는 현재 상태를 유지하고 영역별 재조회로 복구한다', async () => {
  await seed();
  await withPage(async (page) => {
    await page.route(detailPath, (route) => route.fulfill({ status: 404, json: { code: 'INGESTION_RUN_NOT_FOUND' } }));
    await page.goto(`${origin}/admin/ingestion`);
    await detailRegion(page).getByText('실행 기록을 찾을 수 없습니다.', { exact: true }).waitFor();
    await currentRegion(page).getByText('수집 대기 중', { exact: true }).waitFor();
    await page.unroute(detailPath);
    await page.route(detailPath, (route) => route.abort('failed'));
    await page.getByRole('button', { name: '실행 상세 다시 조회', exact: true }).click();
    await detailRegion(page).getByText('실행 상세를 불러오지 못했습니다. 다시 조회해 주세요.', { exact: true }).waitFor();
    await page.unroute(detailPath);
    await page.getByRole('button', { name: '실행 상세 다시 조회', exact: true }).click();
    await detailRegion(page).getByText('정상 종료', { exact: true }).waitFor();
  });
});

test('손상된 응답과 원문 실패 사유를 거부하고 알려지지 않은 코드는 고정 문구로 표시한다', async () => {
  const { id } = await seed({ status: 'FAILED', committed: false, failures: [{ stage: 'API', reason: 'NEW_FAILURE_CODE' }] });
  await withPage(async (page, context) => {
    await page.goto(`${origin}/admin/ingestion`);
    await detailRegion(page).getByText('상세 원인을 표시할 수 없는 오류가 발생했습니다.', { exact: true }).waitFor();
    const response = await context.request.get(`${origin}/api/v1/admin/ingestion/runs/${id}`);
    const raw = await response.json();
    raw.run.failures[0].reason = '<img src=x onerror="window.injected=true"> password=secret';
    await page.route(detailPath, (route) => route.fulfill({ json: raw }));
    await page.getByRole('button', { name: '새로고침', exact: true }).click();
    await detailRegion(page).getByRole('alert').waitFor();
    assert.equal(await page.evaluate(() => window.injected), undefined);
    assert.equal(await page.getByText('password=secret', { exact: false }).count(), 0);
  });
});

test('조회 401은 보호 화면을 제거하고 실제 로그인 화면으로 이동한다', async () => {
  await withPage(async (page, context) => {
    await page.route(statusPath, async (route) => {
      // 최초 인증 뒤 쿠키가 만료된 상황을 재현해 후속 인증 재확인도 실제 401 반환
      await context.clearCookies();
      await route.fulfill({ status: 401, json: { code: 'ADMIN_UNAUTHORIZED' } });
    });
    await page.goto(`${origin}/admin/ingestion`);
    await page.waitForURL('**/admin/login');
    await page.getByLabel('비밀번호', { exact: true }).waitFor();
    assert.equal(await page.getByRole('region', { name: '현재 수집 상태', exact: true }).count(), 0);
  });
});

test('390px 화면에서 모든 집계와 긴 실행 ID를 가로 넘침 없이 표시한다', async () => {
  await seed({ status: 'FAILED', committed: true });
  await withPage(async (page) => {
    await page.goto(`${origin}/admin/ingestion`);
    await detailRegion(page).getByText('실패', { exact: true }).waitFor();
    assert.equal(await detailRegion(page).getByText('공개 조회수 갱신', { exact: true }).count(), 0);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    await page.screenshot({ path: '/tmp/mvp3-step26-mobile.png', fullPage: true });
  }, { width: 390, height: 844 });
});

const listRegion = (page) => page.getByRole('region', { name: '실행 기록 목록', exact: true });

/** 실제 서버의 페이지 응답과 화면 반영 완료를 함께 확인 */
async function listAction(page, action) {
  const pending = page.waitForResponse((response) => /\/api\/v1\/admin\/ingestion\/runs\?/.test(response.url()));
  await action();
  const response = await pending;
  assert.equal(response.status(), 200);
  const data = await response.json();
  await listRegion(page).getByText(`총 ${data.pagination.total.toLocaleString('ko-KR')}건 · ${data.pagination.page}페이지`, { exact: true }).waitFor();
  return data;
}

/** 선택한 ID가 실제 상세 API의 결과로 표시될 때까지 확인 */
async function selected(page, id) {
  await page.waitForFunction((id) => [...document.querySelectorAll('[aria-labelledby="ingestion-detail-heading"] dl > div')]
      .some((node) => node.querySelector('dt')?.textContent === '실행 ID' && node.querySelector('dd')?.textContent === id), id);
}

test('실제 혼합 실행 42건의 페이지, 선택 주소, 새로고침과 상단 현재 상태를 유지한다', async () => {
  const rows = [];
  for (let i = 0; i < 41; i++) rows.push(await seed({ trigger: ['CLI', 'CRON', 'WEB'][i % 3],
    status: i % 3 === 0 ? 'FAILED' : 'SUCCESS', committed: i % 3 !== 0 }));
  const active = await seed({ status: 'RUNNING', committed: false });
  try {
    await withPage(async (page) => {
      const first = await listAction(page, () => page.goto(`${origin}/admin/ingestion`));
      assert.equal(first.pagination.total, 42);
      assert.equal(first.items.length, 20);
      await selected(page, active.id);
      await listAction(page, () => listRegion(page).getByRole('button', { name: '다음', exact: true }).click());
      const last = await listAction(page, () => listRegion(page).getByRole('button', { name: '다음', exact: true }).click());
      assert.equal(last.items.length, 2);
      const old = last.items.at(-1).id;
      await listRegion(page).getByRole('button').filter({ hasText: old }).click();
      await selected(page, old);
      assert.equal(new URL(page.url()).searchParams.get('runId'), old);
      assert.equal(await listRegion(page).getByRole('button').filter({ hasText: old }).getAttribute('aria-pressed'), 'true');
      assert.equal(await fact(currentRegion(page), '현재 실행 ID'), active.id);
      await listAction(page, () => listRegion(page).getByRole('button', { name: '이전', exact: true }).click());
      await selected(page, old);
      await listAction(page, () => page.getByRole('button', { name: '새로고침', exact: true }).click());
      await selected(page, old);
      await listRegion(page).getByText('총 42건 · 2페이지', { exact: true }).waitFor();
      await listAction(page, () => page.reload());
      await selected(page, old);
      assert.equal(await fact(currentRegion(page), '현재 실행 ID'), active.id);
      const fifty = await listAction(page, () => page.getByLabel('표시 개수').selectOption('50'));
      assert.equal(fifty.items.length, 42);
      const hundred = await listAction(page, () => page.getByLabel('표시 개수').selectOption('100'));
      assert.equal(hundred.pagination.limit, 100);
      await selected(page, old);
      await page.screenshot({ path: '/tmp/step27-list-desktop.png', fullPage: true });
      await writeFile('/tmp/step27-list-evidence.json', JSON.stringify({ first, last, selectedId: old, currentId: active.id }, null, 2));
    });
  } finally { await active.connection.close([]); }
});

test('선택 주소 직접 진입과 뒤로/앞으로 이동을 실제 상세 조회로 복원한다', async () => {
  const a = await seed(); const b = await seed();
  await withPage(async (page) => {
    await listAction(page, () => page.goto(`${origin}/admin/ingestion?runId=${a.id}`));
    await selected(page, a.id);
    await listRegion(page).getByRole('button').filter({ hasText: b.id }).click();
    await selected(page, b.id);
    await page.goBack(); await selected(page, a.id);
    await page.goForward(); await selected(page, b.id);
  });
});

test('느린 이전 상세 응답이 새 선택을 덮어쓰지 않는다', async () => {
  const a = await seed(); const b = await seed();
  await withPage(async (page, context) => {
    const json = await (await context.request.get(`${origin}/api/v1/admin/ingestion/runs/${a.id}`)).json();
    let release; let arrived;
    const gate = new Promise((resolve) => { release = resolve; });
    const received = new Promise((resolve) => { arrived = resolve; });
    await page.route(`**/api/v1/admin/ingestion/runs/${a.id}`, async (route) => { arrived(); await gate; try { await route.fulfill({ json }); } catch {} });
    await listAction(page, () => page.goto(`${origin}/admin/ingestion`));
    await selected(page, b.id);
    await listRegion(page).getByRole('button').filter({ hasText: a.id }).click();
    await received;
    await listRegion(page).getByRole('button').filter({ hasText: b.id }).click();
    await selected(page, b.id);
    release();
    await page.waitForTimeout(150);
    assert.equal(await fact(detailRegion(page), '실행 ID'), b.id);
  });
});

test('없는 ID와 잘못된 주소를 상세 오류로 표시하고 실제 목록 선택으로 복구한다', async () => {
  const a = await seed();
  await withPage(async (page) => {
    await listAction(page, () => page.goto(`${origin}/admin/ingestion?runId=${randomUUID()}`));
    await detailRegion(page).getByText('실행 기록을 찾을 수 없습니다.', { exact: true }).waitFor();
    await currentRegion(page).getByText('수집 대기 중', { exact: true }).waitFor();
    await listRegion(page).getByRole('button').filter({ hasText: a.id }).click(); await selected(page, a.id);
    await page.goto(`${origin}/admin/ingestion?runId=invalid`);
    await detailRegion(page).getByText('실행 ID 형식이 올바르지 않습니다. 목록에서 실행을 선택해 주세요.', { exact: true }).waitFor();
    await listRegion(page).getByRole('button').filter({ hasText: a.id }).click(); await selected(page, a.id);
  });
});

test('목록 오류는 실제 상태와 상세를 유지하고 재조회로 복구한다', async () => {
  const a = await seed();
  await withPage(async (page) => {
    await page.route('**/api/v1/admin/ingestion/runs?*', (route) => route.fulfill({ status: 503, json: {} }));
    await page.goto(`${origin}/admin/ingestion`); await selected(page, a.id);
    await listRegion(page).getByRole('alert').waitFor();
    await currentRegion(page).getByText('수집 대기 중', { exact: true }).waitFor();
    await page.unroute('**/api/v1/admin/ingestion/runs?*');
    await listAction(page, () => page.getByRole('button', { name: '목록 다시 조회', exact: true }).click());
    await selected(page, a.id);
  });
});

test('총 건수가 줄어든 초과 페이지를 한 번만 마지막 유효 페이지로 복구한다', async () => {
  for (let i = 0; i < 21; i++) await seed();
  await withPage(async (page, context) => {
    await listAction(page, () => page.goto(`${origin}/admin/ingestion`));
    const response = await context.request.get(`${origin}/api/v1/admin/ingestion/runs?page=1&limit=20`);
    const original = await response.json();
    const requests = [];
    await page.route('**/api/v1/admin/ingestion/runs?*', (route) => {
      const page = Number(new URL(route.request().url()).searchParams.get('page')); requests.push(page);
      return route.fulfill({ json: { items: page === 1 ? [original.items[0]] : [], pagination: { page, limit: 20, total: 1, totalPages: 1 } } });
    });
    await listRegion(page).getByRole('button', { name: '다음', exact: true }).click();
    await listRegion(page).getByText('총 1건 · 1페이지', { exact: true }).waitFor();
    assert.deepEqual(requests, [2, 1]);
  });
});

test('모바일 실제 목록에서 선택한 행과 상세를 가로 넘침 없이 표시한다', async () => {
  const a = await seed({ trigger: 'WEB' }); await seed({ trigger: 'CRON', status: 'FAILED', committed: true });
  await withPage(async (page) => {
    await listAction(page, () => page.goto(`${origin}/admin/ingestion`));
    await listRegion(page).getByRole('button').filter({ hasText: a.id }).click(); await selected(page, a.id);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.screenshot({ path: '/tmp/step27-list-mobile.png', fullPage: true });
  }, { width: 390, height: 844 });
});

/** 잠금을 보유한 실제 실행을 같은 저장소 경계에서 확정하고 종료 */
async function finishActive(active) {
  const owner = await new IngestionLockService(db).getOwner(active.connection.runner);
  await repository.markCommitUnknown(active.connection.runner.manager, active.id, owner);
  await active.connection.runner.startTransaction();
  const [{ now }] = await active.connection.runner.query('SELECT clock_timestamp() AS now');
  await repository.saveCommittedResult(active.connection.runner.manager, active.id, owner, counts, now);
  await active.connection.runner.commitTransaction();
  await repository.markSuccess(active.connection.runner.manager, active.id, owner);
  await active.connection.close([]);
}

/** 탭 숨김과 복귀 상태 및 두 이벤트를 함께 재현 */
async function visibility(page, value) {
  await page.evaluate((value) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value });
    document.dispatchEvent(new Event('visibilitychange'));
    if (value === 'visible') window.dispatchEvent(new Event('focus'));
  }, value);
}

/** 모든 조회가 끝나 다음 주기를 기다리는 상태 확인 */
async function settled(page) {
  await page.waitForFunction(() => {
    const button = [...document.querySelectorAll('button')].find((button) => button.textContent === '새로고침');
    return button && !button.disabled;
  });
}

test('자동 갱신이 실제 활성 실행의 종료 집계와 목록을 반영한 뒤 멈춘다', async () => {
  const active = await seed({ status: 'RUNNING', committed: false });
  try {
    await withPage(async (page) => {
      let requests = 0;
      page.on('request', (request) => { if (request.url().includes('/admin/ingestion/')) requests++; });
      await page.goto(`${origin}/admin/ingestion`);
      await detailRegion(page).getByText('실행 중', { exact: true }).waitFor();
      await settled(page);
      const beforeRows = await db.query('SELECT id, status, commit_outcome, result FROM ingestion_runs WHERE id = $1', [active.id]);
      await finishActive(active);
      await detailRegion(page).getByText('정상 종료', { exact: true }).waitFor();
      await currentRegion(page).getByText('수집 대기 중', { exact: true }).waitFor();
      await listRegion(page).getByText('정상 종료', { exact: true }).waitFor();
      await settled(page);
      const stopped = requests;
      await page.waitForTimeout(5600);
      assert.equal(requests, stopped);
      const rows = await db.query('SELECT id, status, commit_outcome, result FROM ingestion_runs WHERE id = $1', [active.id]);
      assert.equal(rows[0].status, 'SUCCESS');
      await writeFile('/tmp/step28-completion-evidence.json', JSON.stringify({ requests, beforeRows, rows }, null, 2));
      await page.screenshot({ path: '/tmp/step28-completed.png', fullPage: true });
    });
  } finally { await active.connection.close([]); }
});

test('숨긴 탭은 자동 조회를 멈추고 복귀 때 과거 상세와 목록 2페이지를 유지한다', async () => {
  for (let i = 0; i < 21; i++) await seed();
  const active = await seed({ status: 'RUNNING', committed: false });
  try {
    await withPage(async (page) => {
      await listAction(page, () => page.goto(`${origin}/admin/ingestion`));
      const second = await listAction(page, () => listRegion(page).getByRole('button', { name: '다음', exact: true }).click());
      const old = second.items.at(-1).id;
      await listRegion(page).getByRole('button').filter({ hasText: old }).click();
      await selected(page, old); await settled(page);
      await page.waitForResponse((response) => response.url().endsWith('/admin/ingestion/status'));
      await settled(page);
      await selected(page, old);
      await listRegion(page).getByText('총 22건 · 2페이지', { exact: true }).waitFor();
      await visibility(page, 'hidden');
      let requests = 0;
      page.on('request', (request) => { if (request.url().includes('/admin/ingestion/')) requests++; });
      await finishActive(active);
      await page.waitForTimeout(5600);
      assert.equal(requests, 0);
      let release; let arrived;
      const gate = new Promise((resolve) => { release = resolve; });
      const received = new Promise((resolve) => { arrived = resolve; });
      await page.route('**/api/v1/admin/auth/me', async (route) => { arrived(); await gate; try { await route.continue(); } catch {} });
      try {
        await visibility(page, 'visible');
        await received;
        await currentRegion(page).getByText('수집 대기 중', { exact: true }).waitFor();
        await selected(page, old);
        await listRegion(page).getByText('총 22건 · 2페이지', { exact: true }).waitFor();
        await settled(page);
        assert.equal(requests, 3);
        assert.equal(new URL(page.url()).searchParams.get('runId'), old);
        await page.screenshot({ path: '/tmp/step28-background-auth.png', fullPage: true });
      } finally { release(); }
      await page.unroute('**/api/v1/admin/auth/me');
      await listAction(page, () => page.getByRole('button', { name: '새로고침', exact: true }).click());
      await selected(page, old);
      await listRegion(page).getByText('총 22건 · 2페이지', { exact: true }).waitFor();
      for (const code of [503, 429]) {
        await page.route('**/api/v1/admin/auth/me', (route) => route.fulfill({ status: code,
          headers: code === 429 ? { 'Retry-After': '2' } : {}, json: {} }));
        await visibility(page, 'hidden'); await visibility(page, 'visible');
        await page.getByRole('button', { name: '인증 다시 확인', exact: true }).waitFor();
        await selected(page, old);
        await listRegion(page).getByText('총 22건 · 2페이지', { exact: true }).waitFor();
        assert.equal(await page.getByRole('region', { name: '현재 수집 상태', exact: true }).count(), 1);
        if (code === 429) assert.equal(await page.getByRole('button', { name: '인증 다시 확인', exact: true }).isDisabled(), true);
        await page.unroute('**/api/v1/admin/auth/me');
        if (code === 429) await page.waitForTimeout(2100);
        await page.getByRole('button', { name: '인증 다시 확인', exact: true }).click();
        await page.getByRole('button', { name: '인증 다시 확인', exact: true }).waitFor({ state: 'hidden' });
      }
    });
  } finally { await active.connection.close([]); }
});

test('느린 조회 중에는 자동 주기가 겹치지 않고 마지막 상세를 유지한다', async () => {
  const active = await seed({ status: 'RUNNING', committed: false });
  try {
    await withPage(async (page) => {
      await page.goto(`${origin}/admin/ingestion`);
      await selected(page, active.id); await settled(page);
      let release; let arrived; let requests = 0;
      const gate = new Promise((resolve) => { release = resolve; });
      const received = new Promise((resolve) => { arrived = resolve; });
      page.on('request', (request) => { if (request.url().includes('/admin/ingestion/')) requests++; });
      await page.route(statusPath, async (route) => { arrived(); await gate; try { await route.continue(); } catch {} });
      try {
        await received;
        await page.waitForTimeout(5500);
        assert.equal(requests, 3);
        assert.equal(await fact(detailRegion(page), '실행 ID'), active.id);
        assert.equal(await page.getByRole('button', { name: '새로고침', exact: true }).isDisabled(), true);
      } finally { release(); }
      await settled(page);
    });
  } finally { await active.connection.close([]); }
});

for (const format of ['seconds', 'date']) {
  test(`429 ${format} Retry-After 동안 자동과 수동 및 복귀 조회를 차단한 뒤 복구한다`, async () => {
    const active = await seed({ status: 'RUNNING', committed: false });
    try {
      await withPage(async (page) => {
        await page.goto(`${origin}/admin/ingestion`);
        await selected(page, active.id); await settled(page);
        let blocked = false; let until;
        await page.route(statusPath, (route) => {
          if (blocked) return route.continue();
          blocked = true;
          const header = format === 'seconds' ? '8' : new Date(Date.now() + 8000).toUTCString();
          until = format === 'seconds' ? Date.now() + 8000 : Date.parse(header);
          return route.fulfill({ status: 429, headers: { 'Retry-After': header }, json: {} });
        });
        await page.getByRole('button', { name: '새로고침', exact: true }).click();
        await currentRegion(page).getByText('요청이 많습니다. 잠시 후 다시 조회해 주세요.', { exact: true }).waitFor();
        assert.equal(await page.getByRole('button', { name: '새로고침', exact: true }).isDisabled(), true);
        let premature = 0;
        page.on('request', (request) => { if (request.url().includes('/admin/ingestion/') && Date.now() < until) premature++; });
        await visibility(page, 'hidden'); await visibility(page, 'visible');
        await page.waitForTimeout(Math.max(0, until - Date.now()) + 100);
        assert.equal(premature, 0);
        await currentRegion(page).getByText('수집 중', { exact: true }).waitFor();
        await selected(page, active.id);
      });
    } finally { await active.connection.close([]); }
  });
}

test('자동 갱신의 연결 오류는 마지막 상세를 보존하고 후속 조회로 복구한다', async () => {
  const active = await seed({ status: 'RUNNING', committed: false });
  try {
    await withPage(async (page) => {
      await page.goto(`${origin}/admin/ingestion`);
      await selected(page, active.id); await settled(page);
      await page.route(statusPath, (route) => route.abort('failed'));
      await page.route(detailPath, (route) => route.abort('failed'));
      await page.route('**/api/v1/admin/ingestion/runs?*', (route) => route.abort('failed'));
      await currentRegion(page).getByRole('alert').waitFor();
      await detailRegion(page).getByRole('alert').waitFor();
      await listRegion(page).getByRole('alert').waitFor();
      assert.equal(await currentRegion(page).getByText('수집 대기 중', { exact: true }).count(), 0);
      assert.equal(await fact(detailRegion(page), '실행 ID'), active.id);
      assert.equal(await detailRegion(page).getByText('0건', { exact: true }).count(), 0);
      await page.unroute(statusPath); await page.unroute(detailPath); await page.unroute('**/api/v1/admin/ingestion/runs?*');
      await currentRegion(page).getByText('수집 중', { exact: true }).waitFor();
      await detailRegion(page).getByRole('alert').waitFor({ state: 'hidden' });
      await listRegion(page).getByRole('alert').waitFor({ state: 'hidden' });
    });
  } finally { await active.connection.close([]); }
});

test('자동 조회의 실제 인증 만료는 보호 화면과 반복 조회를 제거한다', async () => {
  const active = await seed({ status: 'RUNNING', committed: false });
  try {
    await withPage(async (page, context) => {
      await page.goto(`${origin}/admin/ingestion`);
      await selected(page, active.id); await settled(page);
      await context.clearCookies();
      await page.waitForURL('**/admin/login');
      await page.getByLabel('비밀번호', { exact: true }).waitFor();
      assert.equal(await page.getByRole('region', { name: '선택한 실행 상세', exact: true }).count(), 0);
      let requests = 0;
      page.on('request', (request) => { if (request.url().includes('/admin/ingestion/')) requests++; });
      await page.waitForTimeout(5600);
      assert.equal(requests, 0);
      const [row] = await db.query('SELECT status FROM ingestion_runs WHERE id = $1', [active.id]);
      assert.equal(row.status, 'RUNNING');
    });
  } finally { await active.connection.close([]); }
});

test('상태 조회 사이에 종료돼 상세만 이전 실행 중 응답이어도 최종 결과를 다시 읽는다', async () => {
  const active = await seed({ status: 'RUNNING', committed: false });
  try {
    await withPage(async (page, context) => {
      await page.goto(`${origin}/admin/ingestion`);
      await selected(page, active.id); await settled(page);
      const stale = await (await context.request.get(`${origin}/api/v1/admin/ingestion/runs/${active.id}`)).json();
      assert.equal(stale.run.status, 'RUNNING');
      await finishActive(active);
      await page.route(detailPath, (route) => route.fulfill({ json: stale }));
      await page.getByRole('button', { name: '새로고침', exact: true }).click();
      await currentRegion(page).getByText('수집 대기 중', { exact: true }).waitFor();
      await settled(page);
      await detailRegion(page).getByText('실행 중', { exact: true }).waitFor();
      await page.unroute(detailPath);
      await detailRegion(page).getByText('정상 종료', { exact: true }).waitFor();
      assert.equal(await fact(detailRegion(page), 'DB 반영 여부'), 'DB 반영 완료');
    });
  } finally { await active.connection.close([]); }
});

const requestStorageKey = 'youth-kkultong:admin:ingestion-request:v1';
const pendingStatusPath = '**/api/v1/admin/ingestion/status?*';

/** 외부 응답만 보류하고 웹 접수부터 정책 저장까지 실제 수집 경로 유지 */
async function holdWebCollection(run) {
  const originalFetch = globalThis.fetch;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  globalThis.fetch = async (input, init) => {
    if (new URL(String(input)).hostname !== 'www.youthcenter.go.kr') return originalFetch(input, init);
    await gate;
    const pageSize = Number(new URL(String(input)).searchParams.get('pageSize'));
    return Response.json({ resultCode: 200, resultMessage: '성공', result: {
      pagging: { totCount: 1, pageNum: 1, pageSize },
      youthPolicyList: [{ plcyNo: 'step30-web-policy', plcyNm: '수집 시작 버튼 검증 정책', inqCnt: '7' }],
    } });
  };
  try { await run(release); }
  finally {
    release();
    // 다음 시나리오의 DB 정리 전에 접수한 서버 작업의 잠금 해제까지 대기
    for (let i = 0; i < 100; i++) {
      const [row] = await db.query("SELECT count(*)::int AS count FROM ingestion_runs WHERE status IN ('ACCEPTED', 'RUNNING')");
      if (!row.count) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    globalThis.fetch = originalFetch;
  }
}

/** 미확정 요청을 같은 탭의 실제 저장소에 준비 */
async function pendingRequest(page, requestId) {
  await page.goto(`${origin}/admin/ingestion`);
  await settled(page);
  await page.evaluate(({ key, requestId }) => sessionStorage.setItem(key, JSON.stringify({ version: 1, requestId })), { key: requestStorageKey, requestId });
  const checked = page.waitForResponse((response) => new URL(response.url()).pathname.endsWith('/ingestion/status')
    && new URL(response.url()).searchParams.get('requestId') === requestId.toLowerCase());
  await page.reload();
  await checked;
}

/** 실제 저장소에서 보관 중인 원래 요청을 확인 */
async function storedRequest(page) {
  return page.evaluate((key) => JSON.parse(sessionStorage.getItem(key) ?? 'null')?.requestId ?? null, requestStorageKey);
}

/** 수집 테이블별 실제 SELECT 결과를 보고서 자료로 보존 */
async function collectionSnapshot() {
  return {
    runs: await db.query('SELECT id, trigger, request_id, status, commit_outcome, result FROM ingestion_runs ORDER BY accepted_at LIMIT 5'),
    sources: await db.query('SELECT external_id, title FROM source_policies ORDER BY external_id LIMIT 5'),
    reviews: await db.query("SELECT id, status, raw_snapshot->>'plcyNm' AS title FROM policy_reviews ORDER BY id LIMIT 5"),
    totals: (await db.query('SELECT (SELECT count(*)::int FROM ingestion_runs) AS runs, (SELECT count(*)::int FROM source_policies) AS sources, (SELECT count(*)::int FROM policy_reviews) AS reviews, (SELECT count(*)::int FROM policies) AS public'))[0],
  };
}

test('수집 접수: 시작 버튼은 저장 확인 후 한 번만 접수하고 첫 페이지와 상세 및 확정 결과를 연결한다', async () => {
  for (let i = 0; i < 21; i++) await seed();
  await holdWebCollection(async (release) => withPage(async (page) => {
    await page.goto(`${origin}/admin/ingestion`);
    await listRegion(page).getByText('총 21건 · 1페이지', { exact: true }).waitFor();
    await currentRegion(page).getByText('수집 대기 중', { exact: true }).waitFor();
    await settled(page);
    await listAction(page, () => listRegion(page).getByRole('button', { name: '다음', exact: true }).click());
    await settled(page);
    const before = await collectionSnapshot();
    const posts = [];
    let savedBeforePost;
    await page.route('**/api/v1/admin/ingestion/runs', async (route) => {
      posts.push(route.request().postDataJSON());
      savedBeforePost = await storedRequest(page);
      await route.continue();
    });
    const accepted = page.waitForResponse((response) => response.request().method() === 'POST' && response.url().endsWith('/admin/ingestion/runs'));
    await page.getByRole('button', { name: '수집 시작', exact: true }).dblclick();
    const response = await accepted;
    assert.equal(response.status(), 202);
    const { run } = await response.json();
    await selected(page, run.id); await settled(page);
    assert.equal(posts.length, 1);
    assert.equal(savedBeforePost, run.requestId);
    assert.equal(await storedRequest(page), run.requestId);
    await listRegion(page).getByText('총 22건 · 1페이지', { exact: true }).waitFor();
    assert.equal(new URL(page.url()).searchParams.get('runId'), run.id);
    assert.equal(await page.getByRole('button', { name: '수집 시작', exact: true }).count(), 0);
    await page.screenshot({ path: '/tmp/step30-accepted.png', fullPage: true });
    release();
    await detailRegion(page).getByText('정상 종료', { exact: true }).waitFor();
    await page.waitForFunction((key) => sessionStorage.getItem(key) === null, requestStorageKey);
    const after = await collectionSnapshot();
    assert.equal(after.totals.sources, 1); assert.equal(after.totals.reviews, 1); assert.equal(after.totals.public, 0);
    await writeFile('/tmp/step30-browser-collection.json', JSON.stringify({ before, accepted: run, after }, null, 2));
    await page.screenshot({ path: '/tmp/step30-completed.png', fullPage: true });
  }));
});

test('수집 접수: 응답 유실과 새로고침 및 화면 재진입은 같은 ID로 조회하며 과거 상세를 유지한다', async () => {
  const old = await seed();
  await holdWebCollection(async (release) => withPage(async (page) => {
    let posts = 0;
    await page.route('**/api/v1/admin/ingestion/runs', async (route) => { posts++; await route.fetch(); await route.abort('failed'); });
    await page.goto(`${origin}/admin/ingestion`); await settled(page);
    await page.getByRole('button', { name: '수집 시작', exact: true }).click();
    await page.getByText('접수 응답을 확인하지 못했습니다. 원래 요청 ID로 접수 여부를 다시 확인합니다.', { exact: true }).waitFor();
    const id = await storedRequest(page); assert.ok(id);
    await page.reload(); await settled(page);
    assert.equal(await storedRequest(page), id);
    await page.getByRole('button', { name: '원래 요청 실행 보기', exact: true }).waitFor();
    await listRegion(page).getByRole('button').filter({ hasText: old.id }).click(); await selected(page, old.id);
    await page.getByRole('link', { name: '검수 대기', exact: true }).click();
    await page.goto(`${origin}/admin/ingestion?runId=${old.id}`); await selected(page, old.id); await settled(page);
    assert.equal(await storedRequest(page), id);
    assert.equal(posts, 1);
    release();
    await page.waitForFunction((key) => sessionStorage.getItem(key) === null, requestStorageKey);
    await selected(page, old.id);
    assert.equal(posts, 1);
    const rows = await db.query('SELECT id FROM ingestion_runs WHERE request_id = $1', [id]); assert.equal(rows.length, 1);
  }));
});

test('수집 접수: 미접수 NULL은 12회 확인 후 멈추고 명시적 재시도는 동일 ID를 사용한다', async () => {
  await holdWebCollection(async (release) => withPage(async (page) => {
    const id = randomUUID(); let statusCalls = 0; let posts = 0;
    page.on('request', (request) => { if (request.url().includes('/ingestion/status?')) statusCalls++; if (request.method() === 'POST' && request.url().endsWith('/ingestion/runs')) posts++; });
    await pendingRequest(page, id); await settled(page);
    await page.clock.install();
    while (statusCalls < 12) { await page.clock.runFor(5100); await settled(page); }
    await page.getByText('원래 요청의 접수 여부가 아직 불명확합니다. 요청 ID를 보관합니다. 수동으로 다시 확인해 주세요.', { exact: true }).waitFor();
    await page.clock.runFor(20000); await settled(page);
    assert.equal(statusCalls, 12); assert.equal(posts, 0); assert.equal(await storedRequest(page), id);
    await page.getByRole('button', { name: '원래 요청 다시 확인', exact: true }).click(); await settled(page);
    assert.equal(statusCalls, 13);
    const accepted = page.waitForResponse((response) => response.request().method() === 'POST' && response.url().endsWith('/ingestion/runs'));
    await page.getByRole('button', { name: '같은 요청으로 접수 재시도', exact: true }).click();
    const { run } = await (await accepted).json(); assert.equal(run.requestId, id); assert.equal(posts, 1);
    await page.clock.resume(); release();
    await detailRegion(page).getByText('정상 종료', { exact: true }).waitFor();
  }));
});

for (const trigger of ['CLI', 'CRON']) {
  test(`수집 접수: 다른 ${trigger} 실행은 원래 요청을 보존하고 새 POST를 막는다`, async () => {
    const active = await seed({ trigger, status: 'RUNNING', committed: false });
    try {
      await withPage(async (page) => {
        const id = randomUUID(); let posts = 0;
        page.on('request', (request) => { if (request.method() === 'POST' && request.url().endsWith('/ingestion/runs')) posts++; });
        await pendingRequest(page, id); await settled(page);
        assert.equal(await storedRequest(page), id);
        assert.equal(await page.getByRole('button', { name: '같은 요청으로 접수 재시도', exact: true }).isDisabled(), true);
        await finishActive(active);
        await currentRegion(page).getByText('수집 대기 중', { exact: true }).waitFor(); await settled(page);
        assert.equal(await storedRequest(page), id); assert.equal(posts, 0);
        assert.equal(await page.getByRole('button', { name: '같은 요청으로 접수 재시도', exact: true }).isEnabled(), true);
      });
    } finally { await active.connection.close([]); }
  });
}

test('수집 접수: 일시적 409와 조회 오류는 원래 ID를 보존하고 재조회만 한다', async () => {
  await withPage(async (page) => {
    let posts = 0;
    await page.route('**/api/v1/admin/ingestion/runs', (route) => { posts++; return route.fulfill({ status: 409, json: { code: 'INGESTION_ALREADY_RUNNING', currentRunId: null } }); });
    await page.goto(`${origin}/admin/ingestion`); await settled(page);
    await page.getByRole('button', { name: '수집 시작', exact: true }).click();
    await page.getByText('다른 수집이 진행 중이거나 접수를 확인 중입니다. 원래 요청 ID로 다시 확인합니다.', { exact: true }).waitFor();
    await settled(page);
    const id = await storedRequest(page); assert.ok(id);
    await page.route(pendingStatusPath, (route) => route.abort('failed'));
    await page.getByRole('button', { name: '원래 요청 다시 확인', exact: true }).click();
    await currentRegion(page).getByRole('alert').waitFor();
    assert.equal(await storedRequest(page), id); assert.equal(posts, 1);
    await page.unroute(pendingStatusPath);
    await page.reload(); await settled(page);
    assert.equal(await storedRequest(page), id); assert.equal(posts, 1);
  });
});

for (const operation of ['getItem', 'setItem', 'corrupt']) {
  test(`수집 접수: 저장소 ${operation} 오류는 POST 없이 조회를 제공하고 복구할 수 있다`, async () => {
    await withPage(async (page) => {
      let posts = 0;
      page.on('request', (request) => { if (request.method() === 'POST' && request.url().endsWith('/ingestion/runs')) posts++; });
      await page.goto(`${origin}/admin/ingestion`); await settled(page);
      if (operation === 'corrupt') {
        await page.evaluate((key) => sessionStorage.setItem(key, '{broken'), requestStorageKey);
        await page.reload();
      } else if (operation === 'getItem') {
        await page.addInitScript(() => { Storage.prototype.getItem = function () { throw new Error('검증용 접근 거부'); }; });
        await page.reload();
      } else {
        await page.evaluate(() => { window.savedSetItem = Storage.prototype.setItem; Storage.prototype.setItem = function () { throw new Error('검증용 저장 거부'); }; });
        await page.getByRole('button', { name: '수집 시작', exact: true }).click();
      }
      await page.getByRole('region', { name: '수집 요청 확인', exact: true }).getByRole('alert').waitFor();
      await currentRegion(page).getByText('수집 대기 중', { exact: true }).waitFor();
      await settled(page); assert.equal(posts, 0);
      assert.equal(await page.getByRole('button', { name: '수집 시작', exact: true }).isDisabled(), true);
      await page.evaluate(({ operation, key }) => {
        if (operation === 'corrupt') sessionStorage.removeItem(key);
        if (operation === 'setItem') Storage.prototype.setItem = window.savedSetItem;
        if (operation === 'getItem') Storage.prototype.getItem = function (key) { return this[key] ?? null; };
      }, { operation, key: requestStorageKey });
      await page.getByRole('button', { name: '저장소 확인 다시 시도', exact: true }).click(); await settled(page);
      assert.equal(await page.getByRole('button', { name: '수집 시작', exact: true }).isEnabled(), true);
    });
  });
}

test('수집 접수: 인증 만료와 재로그인 뒤에도 원래 ID를 보존하고 접수를 확인한다', async () => {
  await withPage(async (page, context) => {
    const id = randomUUID();
    await pendingRequest(page, id); await settled(page);
    await context.clearCookies();
    await page.waitForURL('**/admin/login');
    assert.equal(await storedRequest(page), id);
    assert.equal(await currentRegion(page).count(), 0);
    await loginForAdminTests(page, origin, username, password);
    await page.getByRole('link', { name: '수집 운영', exact: true }).click();
    await settled(page); assert.equal(await storedRequest(page), id);
    await page.getByRole('button', { name: '원래 요청 다시 확인', exact: true }).waitFor();
  });
});

test('수집 접수: 종료됐어도 UNKNOWN인 동일 요청은 보관하고 다른 실행 선택을 유지한다', async () => {
  const old = await seed();
  await withPage(async (page, context) => {
    await page.goto(`${origin}/admin/ingestion?runId=${old.id}`); await selected(page, old.id); await settled(page);
    const original = await (await context.request.get(`${origin}/api/v1/admin/ingestion/status`)).json();
    const id = randomUUID();
    const requestedRun = { ...original.lastRun, id: randomUUID(), requestId: id, trigger: 'WEB', requestedBy: username,
      status: 'INTERRUPTED', stage: 'RUN_STATE', commitOutcome: 'UNKNOWN', result: null, collectedAt: null, finishedAt: null,
      failures: [{ stage: 'RUN_STATE', reason: 'PROCESS_INTERRUPTED' }] };
    await page.route(pendingStatusPath, (route) => route.fulfill({ json: { ...original, requestedRun } }));
    await page.evaluate(({ key, id }) => sessionStorage.setItem(key, JSON.stringify({ version: 1, requestId: id })), { key: requestStorageKey, id });
    await page.reload(); await selected(page, old.id); await settled(page);
    assert.equal(await storedRequest(page), id);
    await page.getByText('원래 요청은 종료됐지만 DB 반영 여부를 확인 중입니다. 요청 ID를 보관합니다.', { exact: true }).waitFor();
    await page.getByRole('button', { name: '원래 요청 다시 확인', exact: true }).click(); await settled(page);
    assert.equal(await storedRequest(page), id); await selected(page, old.id);
  });
});

test('수집 접수: 실제 온통청년 수집을 시작 버튼에서 완료하고 DB를 대조한다', { skip: process.env.STEP30_REAL !== '1', timeout: 600000 }, async () => {
  await withPage(async (page) => {
    await page.goto(`${origin}/admin/ingestion`); await settled(page);
    const before = await collectionSnapshot();
    const accepted = page.waitForResponse((response) => response.request().method() === 'POST' && response.url().endsWith('/ingestion/runs'));
    await page.getByRole('button', { name: '수집 시작', exact: true }).click();
    const response = await accepted; assert.equal(response.status(), 202);
    const { run } = await response.json();
    await selected(page, run.id);
    await detailRegion(page).getByText('정상 종료', { exact: true }).waitFor({ timeout: 540000 });
    await page.waitForFunction((key) => sessionStorage.getItem(key) === null, requestStorageKey);
    const after = await collectionSnapshot();
    assert.equal(after.totals.runs, 1); assert.ok(after.totals.sources > 0);
    assert.equal(after.totals.sources, after.totals.reviews); assert.equal(after.totals.public, 0);
    const [row] = await db.query('SELECT id, status, commit_outcome, result FROM ingestion_runs WHERE id = $1', [run.id]);
    assert.equal(row.status, 'SUCCESS'); assert.equal(row.commit_outcome, 'COMMITTED');
    await writeFile('/tmp/step30-real-browser.json', JSON.stringify({ before, accepted: run, after, row }, null, 2));
    await page.screenshot({ path: '/tmp/step30-real-completed.png', fullPage: true });
  });
});

test('Step 33 최종 인수: 실제 수집부터 탐색과 일괄 검수, 공개 및 오류 복구까지 연결한다', {
  skip: process.env.STEP33_ACCEPTANCE !== '1', timeout: 600000,
}, async () => {
  await withPage(async (page, context) => {
    const evidence = { database: name, logDirectory, before: await collectionSnapshot(), posts: [] };
    // 응답을 대체하지 않고 실제 화면에서 발생한 쓰기 요청의 횟수만 관찰
    page.on('request', (request) => {
      if (request.method() === 'POST' && /\/admin\/(ingestion\/runs|reviews\/batch-(approve|reject))$/.test(new URL(request.url()).pathname)) {
        evidence.posts.push({ path: new URL(request.url()).pathname, body: request.postDataJSON() });
      }
    });
    try {
      await page.goto(`${origin}/admin/ingestion`); await settled(page);
      const accepted = page.waitForResponse((response) => response.request().method() === 'POST'
        && response.url().endsWith('/ingestion/runs'));
      await page.getByRole('button', { name: '수집 시작', exact: true }).click();
      const response = await accepted;
      assert.equal(response.status(), 202);
      evidence.accepted = (await response.json()).run;
      await selected(page, evidence.accepted.id);
      await detailRegion(page).getByText('정상 종료', { exact: true }).waitFor({ timeout: 540000 });
      await page.waitForFunction((key) => sessionStorage.getItem(key) === null, requestStorageKey);
      evidence.collected = await collectionSnapshot();
      assert.equal(evidence.collected.totals.runs, 1);
      assert.ok(evidence.collected.totals.sources > 20);
      assert.equal(evidence.collected.totals.sources, evidence.collected.totals.reviews);
      assert.equal(evidence.collected.totals.public, 0);
      assert.equal(evidence.collected.runs[0].status, 'SUCCESS');
      assert.equal(evidence.collected.runs[0].commit_outcome, 'COMMITTED');
      await page.screenshot({ path: '/tmp/step33-collected.png', fullPage: true });

      /** 조작에 따른 실제 목록 응답과 화면의 제목 순서를 대조 */
      async function reviewsAfter(action) {
        const pending = page.waitForResponse((result) => new URL(result.url()).pathname === '/api/v1/admin/reviews');
        await action();
        const result = await pending;
        assert.equal(result.status(), 200);
        const value = await result.json();
        await page.waitForFunction((titles) => JSON.stringify([...document.querySelectorAll('.admin-review-title h3')].map((el) => el.textContent))
          === JSON.stringify(titles), value.items.map((item) => item.title));
        return value;
      }
      await reviewsAfter(() => page.getByRole('link', { name: '검수 대기', exact: true }).click());
      await reviewsAfter(() => page.getByLabel('유형', { exact: true }).selectOption('NEW'));
      await reviewsAfter(() => page.getByLabel('정렬', { exact: true }).selectOption('NEWEST'));
      const second = await reviewsAfter(() => page.getByRole('button', { name: '다음', exact: true }).click());
      assert.equal(second.pagination.page, 2);
      await page.locator('.admin-review-title a').first().click();
      await page.locator('.review-detail-heading h3').waitFor();
      assert.deepEqual(await reviewsAfter(() => page.getByRole('link', { name: '← 검수 대기 목록으로', exact: true }).click()), second);
      assert.deepEqual(await reviewsAfter(() => page.reload()), second);
      evidence.restored = second.pagination;
      const approveTargets = second.items.slice(0, 2);
      const rejectTargets = second.items.slice(2, 4);

      /** 현재 페이지의 실제 후보 두 건을 키보드 확인으로 처리하고 결과와 DB를 대조 */
      async function batch(action, targets) {
        for (const target of targets) await page.locator(`.admin-review-row:has(a[href="/admin/reviews/${target.id}"]) input[type="checkbox"]`).check();
        const label = action === 'approve' ? '승인' : '거절';
        const open = page.getByRole('button', { name: `선택 ${label}`, exact: true });
        await open.focus(); await page.keyboard.press('Enter');
        const dialog = page.getByRole('dialog', { name: `선택 2건 ${label} 확인`, exact: true });
        await dialog.waitFor();
        assert.equal(await dialog.evaluate((el) => el.contains(document.activeElement)), true);
        await page.keyboard.press('Escape');
        assert.equal(await open.evaluate((el) => el === document.activeElement), true);
        await page.keyboard.press('Enter');
        if (action === 'reject') await page.getByLabel('공통 거절 사유', { exact: false }).fill('  Step 33 연결 인수 검증  ');
        const pending = page.waitForResponse(`**/api/v1/admin/reviews/batch-${action}`);
        const refreshed = page.waitForResponse((result) => new URL(result.url()).pathname === '/api/v1/admin/reviews');
        await dialog.getByRole('button', { name: `${label} 확정`, exact: true }).focus();
        await page.keyboard.press('Enter');
        const http = await pending;
        assert.equal(http.status(), 200);
        const result = await http.json();
        assert.deepEqual(result.summary, { total: 2, success: 2, conflict: 0, failed: 0, unknown: 0 });
        const list = await (await refreshed).json();
        await page.waitForFunction((titles) => JSON.stringify([...document.querySelectorAll('.admin-review-title h3')].map((el) => el.textContent))
          === JSON.stringify(titles), list.items.map((item) => item.title));
        await page.getByRole('heading', { name: `일괄 ${label} 결과`, exact: true }).waitFor();
        await page.getByRole('button', { name: '결과 보기', exact: true }).click();
        assert.equal(await page.getByRole('dialog').locator('.admin-batch-result-list > li').count(), 2);
        await page.screenshot({ path: `/tmp/step33-${action}.png`, fullPage: true });
        await page.keyboard.press('Escape');
        return result;
      }
      evidence.approval = await batch('approve', approveTargets);
      // 자동 목록 갱신이 끝난 뒤 현재 페이지에 남아 있는 후보만 다시 선택
      await page.locator(`a[href="/admin/reviews/${rejectTargets[0].id}"]`).waitFor();
      evidence.rejection = await batch('reject', rejectTargets);
      evidence.reviews = await db.query('SELECT id, status, rejection_reason, reviewed_by FROM policy_reviews WHERE id = ANY($1::uuid[]) ORDER BY id',
        [[...approveTargets, ...rejectTargets].map((target) => target.id)]);
      assert.equal(evidence.reviews.filter((row) => row.status === 'APPROVED').length, 2);
      assert.equal(evidence.reviews.filter((row) => row.status === 'REJECTED' && row.rejection_reason === 'Step 33 연결 인수 검증').length, 2);
      evidence.policies = await db.query('SELECT id, external_id, title FROM policies ORDER BY id');
      assert.equal(evidence.policies.length, 2);
      assert.deepEqual(evidence.policies.map((item) => item.external_id).sort(), approveTargets.map((item) => item.externalId).sort());

      // 마감 정책도 포함해 방금 승인한 공개 UUID와 실제 카드 및 상세를 확인
      await page.goto(`${origin}/policies`);
      const publicResponse = page.waitForResponse((result) => result.url().endsWith('/api/v1/policies/search')
        && result.request().postDataJSON()?.includeClosed === true);
      await page.getByLabel('마감 포함').check();
      evidence.publicSearch = await (await publicResponse).json();
      assert.deepEqual(evidence.publicSearch.items.map((item) => item.id).sort(), evidence.policies.map((item) => item.id).sort());
      await page.waitForFunction((ids) => JSON.stringify([...document.querySelectorAll('.policy-card-link')].map((el) => el.getAttribute('href')).sort())
        === JSON.stringify(ids.map((id) => `/policies/${id}`).sort()), evidence.policies.map((item) => item.id));
      await page.setViewportSize({ width: 390, height: 844 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await page.screenshot({ path: '/tmp/step33-public-mobile.png', fullPage: true });
      const policy = evidence.policies[0];
      const link = page.locator(`a[href="/policies/${policy.id}"]`).first();
      await link.focus(); await page.keyboard.press('Enter');
      await page.waitForURL(`**/policies/${policy.id}`);
      await page.getByRole('heading', { name: policy.title, exact: true }).waitFor();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await page.screenshot({ path: '/tmp/step33-public-detail-mobile.png', fullPage: true });

      await page.goto(`${origin}/admin/ingestion`); await settled(page);
      await listRegion(page).getByRole('button').filter({ hasText: evidence.accepted.id }).click();
      await selected(page, evidence.accepted.id);
      assert.equal(new URL(page.url()).searchParams.get('runId'), evidence.accepted.id);
      await page.reload(); await selected(page, evidence.accepted.id); await settled(page);
      await context.setOffline(true);
      await page.getByRole('button', { name: '새로고침', exact: true }).click();
      await currentRegion(page).getByRole('alert').waitFor();
      await detailRegion(page).getByText('아래는 마지막으로 확인한 상세입니다.', { exact: true }).waitFor();
      await page.screenshot({ path: '/tmp/step33-offline.png', fullPage: true });
      await context.setOffline(false);
      const recovered = page.waitForResponse((result) => new URL(result.url()).pathname === '/api/v1/admin/ingestion/status' && result.status() === 200);
      await page.getByRole('button', { name: '현재 상태 다시 조회', exact: true }).click();
      await recovered;
      // 버튼 활성화만으로 이전 오류가 사라졌다고 판단하지 않고 실제 응답의 화면 반영까지 확인
      await currentRegion(page).getByRole('alert').waitFor({ state: 'hidden' });
      await settled(page); await selected(page, evidence.accepted.id);
      assert.equal(await currentRegion(page).getByRole('alert').count(), 0);
      assert.equal(await fact(detailRegion(page), 'DB 반영 여부'), 'DB 반영 완료');
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await page.screenshot({ path: '/tmp/step33-recovered-mobile.png', fullPage: true });

      await context.clearCookies();
      const unauthorized = page.waitForResponse((result) => result.status() === 401 && result.url().includes('/api/v1/admin/'));
      await page.getByRole('button', { name: '새로고침', exact: true }).click();
      await unauthorized; await page.waitForURL('**/admin/login');
      assert.equal(await currentRegion(page).count(), 0);
      assert.equal(await page.evaluate(() => sessionStorage.getItem('youth-kkultong:admin:review-list:v1')), null);
      await loginForAdminTests(page, origin, username, password);
      await page.getByRole('link', { name: '수집 운영', exact: true }).click();
      await selected(page, evidence.accepted.id); await settled(page);
      assert.equal(await fact(detailRegion(page), 'DB 반영 여부'), 'DB 반영 완료');
      evidence.after = await collectionSnapshot();
      assert.equal(evidence.after.totals.public, 2);
      assert.equal(evidence.after.totals.sources, evidence.collected.totals.sources);
      assert.equal(evidence.after.totals.reviews, evidence.collected.totals.reviews);
      assert.equal(evidence.posts.length, 3);
      const logs = (await Promise.all((await readdir(logDirectory)).map((file) => readFile(resolve(logDirectory, file), 'utf8')))).join('\n');
      evidence.finishedLog = logs.split('\n').filter(Boolean).map((line) => JSON.parse(line))
        .find((entry) => entry.runId === evidence.accepted.id && entry.event === 'RUN_FINISHED');
      assert.equal(evidence.finishedLog.status, 'SUCCESS');
      assert.equal(evidence.finishedLog.commitOutcome, 'COMMITTED');
      assert.equal(evidence.finishedLog.counts.NEW, evidence.collected.totals.sources);
      evidence.complete = true;
    } finally {
      await context.setOffline(false);
      await writeFile('/tmp/step33-connected-acceptance.json', JSON.stringify(evidence, null, 2));
    }
  });
});

for (const state of [
  { status: 'FAILED', committed: false, outcome: 'NOT_COMMITTED' },
  { status: 'FAILED', committed: true, outcome: 'COMMITTED' },
  { status: 'INTERRUPTED', committed: false, outcome: 'NOT_COMMITTED' },
  { status: 'INTERRUPTED', committed: true, outcome: 'COMMITTED' },
]) {
  test(`수집 접수: 동일 요청 ${state.status}/${state.outcome} 확인 뒤 저장값을 정리한다`, async () => {
    const run = await seed({ ...state, trigger: 'WEB' });
    const [row] = await db.query('SELECT request_id FROM ingestion_runs WHERE id = $1', [run.id]);
    await withPage(async (page) => {
      await pendingRequest(page, row.request_id);
      await page.waitForFunction((key) => sessionStorage.getItem(key) === null, requestStorageKey);
      await selected(page, run.id);
      const [{ status, commit_outcome: outcome }] = await db.query('SELECT status, commit_outcome FROM ingestion_runs WHERE id = $1', [run.id]);
      assert.equal(status, state.status); assert.equal(outcome, state.outcome);
    });
  });
}

test('수집 접수: 15초 응답 제한 뒤 POST를 반복하지 않고 같은 ID의 실행을 확인한다', async () => {
  await holdWebCollection(async (release) => withPage(async (page) => {
    let posts = 0;
    await page.route('**/api/v1/admin/ingestion/runs', async (route) => {
      posts++;
      const response = await route.fetch();
      await new Promise((resolve) => setTimeout(resolve, 20000));
      try { await route.fulfill({ response }); } catch {}
    });
    await page.goto(`${origin}/admin/ingestion`); await settled(page);
    const began = Date.now();
    await page.getByRole('button', { name: '수집 시작', exact: true }).click();
    await page.getByText('접수 중', { exact: true }).waitFor();
    await page.getByText('접수 중', { exact: true }).waitFor({ state: 'hidden' });
    assert.ok(Date.now() - began >= 14500 && Date.now() - began < 19000);
    await page.getByRole('button', { name: '원래 요청 실행 보기', exact: true }).waitFor();
    const id = await storedRequest(page); assert.ok(id); assert.equal(posts, 1);
    release();
    await page.waitForFunction((key) => sessionStorage.getItem(key) === null, requestStorageKey);
    assert.equal(posts, 1);
  }));
});

test('수집 접수: 모바일 화면에서 원래 요청 확인과 재시도 버튼이 넘치지 않는다', async () => {
  await withPage(async (page) => {
    await pendingRequest(page, randomUUID()); await settled(page);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.screenshot({ path: '/tmp/step30-pending-mobile.png', fullPage: true });
  }, { width: 390, height: 844 });
});

test('수집 접수: 대문자 UUID 저장값도 같은 요청으로 확인하고 종료 뒤 정리한다', async () => {
  const run = await seed({ trigger: 'WEB' });
  const [row] = await db.query('SELECT request_id FROM ingestion_runs WHERE id = $1', [run.id]);
  await withPage(async (page) => {
    await pendingRequest(page, row.request_id.toUpperCase());
    await page.waitForFunction((key) => sessionStorage.getItem(key) === null, requestStorageKey);
    await selected(page, run.id);
  });
});

test('수집 접수: 종료 뒤 저장소 정리 오류도 ID를 보존하고 저장소 재확인으로 복구한다', async () => {
  const run = await seed({ trigger: 'WEB' });
  const [row] = await db.query('SELECT request_id FROM ingestion_runs WHERE id = $1', [run.id]);
  await withPage(async (page) => {
    await page.addInitScript((key) => {
      window.savedRemoveItem = Storage.prototype.removeItem;
      Storage.prototype.removeItem = function (name) {
        if (name === key) throw new Error('검증용 정리 거부');
        return window.savedRemoveItem.call(this, name);
      };
    }, requestStorageKey);
    await pendingRequest(page, row.request_id); await settled(page);
    await page.getByText('종료 결과는 확인했지만 요청 ID를 저장소에서 정리하지 못했습니다. 저장소 확인을 다시 시도해 주세요.', { exact: true }).waitFor();
    assert.equal(await storedRequest(page), row.request_id);
    await page.evaluate(() => { Storage.prototype.removeItem = window.savedRemoveItem; });
    await page.getByRole('button', { name: '저장소 확인 다시 시도', exact: true }).click();
    await page.waitForFunction((key) => sessionStorage.getItem(key) === null, requestStorageKey);
  });
});
