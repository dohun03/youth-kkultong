import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID, scryptSync } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { paceBrowserContext } from './api-pacing.mjs';
import { loginForAdminTests } from './admin-login.mjs';

const require = createRequire(import.meta.url);
const database = require('../../api/dist/database/data-source.js');
const { loadEnvironment } = require('../../api/dist/common/environment.js');
const { createApplication } = require('../../api/dist/main.js');
const { Logger } = require('@nestjs/common');
const { IngestionRun } = require('../../api/dist/modules/ingestion/entities/ingestion-run.entity.js');
const { IngestionRunRepository } = require('../../api/dist/modules/ingestion/repositories/ingestion-run.repository.js');
const { IngestionLockService } = require('../../api/dist/modules/ingestion/services/ingestion-lock.service.js');
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright');
const environment = loadEnvironment();
const name = `mvp3_step26_${randomUUID().replaceAll('-', '')}`;
const url = new URL(environment.DATABASE_URL);
url.pathname = `/${name}`;
const repository = new IngestionRunRepository();
const username = 'ingestion-reviewer';
const password = randomBytes(24).toString('base64url');
const counts = { counts: { NEW: 7, CHANGED: 2, UNCHANGED: 0, MISSING: 1 },
  reviewCreatedCount: 9, reviewSupersededCount: 2, publicViewUpdatedCount: 3 };
const statusPath = '**/api/v1/admin/ingestion/status';
const detailPath = '**/api/v1/admin/ingestion/runs/*';
let host, db, api, app, child, project, browser, origin, cookies, created = false;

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
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await loginForAdminTests(page, origin, username, password);
    cookies = await context.cookies();
  } finally { await context.close(); }
}, { timeout: 180000 });

beforeEach(async () => { await db.getRepository(IngestionRun).deleteAll(); });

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
          try { if (created) await host.query(`DROP DATABASE "${name}" WITH (FORCE)`); }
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

test('마지막 실행 상세와 마지막 정상 수집 시각 및 일곱 집계를 실제 조회로 대조한다', async () => {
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
    for (const [label, value] of [['신규', 7], ['변경', 2], ['동일', 0], ['누락', 1], ['검수 생성', 9], ['검수 대체', 2], ['공개 조회수 갱신', 3]]) {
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
    await page.route(statusPath, (route) => route.fulfill({ json: { checkedAt: new Date().toISOString(), isRunning: null,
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
    assert.equal(await fact(detailRegion(page), '공개 조회수 갱신'), '3건');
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
