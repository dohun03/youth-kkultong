import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID, scryptSync } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { paceBrowserContext } from './api-pacing.mjs';

const require = createRequire(import.meta.url);
const database = require('../../api/dist/database/data-source.js');
const { loadEnvironment } = require('../../api/dist/common/environment.js');
const { createApplication } = require('../../api/dist/main.js');
const { Logger } = require('@nestjs/common');
const { Policy } = require('../../api/dist/modules/policies/entities/policy.entity.js');
const { SourcePolicy } = require('../../api/dist/modules/policies/entities/source-policy.entity.js');
const { PolicyReview } = require('../../api/dist/modules/policies/entities/policy-review.entity.js');
const { PolicyRepository } = require('../../api/dist/modules/policies/repositories/policy.repository.js');
const { PolicyReviewRepository } = require('../../api/dist/modules/policies/repositories/policy-review.repository.js');
const { PolicyReviewsWriteService } = require('../../api/dist/modules/policies/services/reviews/policy-reviews-write.service.js');
const { PolicyReviewsBatchService } = require('../../api/dist/modules/policies/services/reviews/policy-reviews-batch.service.js');
const { normalizePolicyTitleV1 } = require('../../api/dist/modules/ingestion/normalization/policy-common-v1.js');
const { transformYouthCenterPolicy: transform } = require('../../api/dist/modules/ingestion/sources/youth-center/youth-center-policy.transform.js');
const { createYouthCenterPolicyContentHash: hash } = require('../../api/dist/modules/ingestion/sources/youth-center/youth-center-policy.hash.js');
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright');
const schema = `mvp3_step5_test_${randomUUID().replaceAll('-', '')}`;
const username = 'importance-reviewer';
const password = randomBytes(24).toString('base64url');
const listPath = /\/api\/v1\/admin\/reviews\?/;
const fixtures = {};
let admin, connection, app, child, regressionChild, project, browser, origin, cookies, created = false;

/** 실제 웹과 검증용 API가 사용할 임의의 로컬 포트를 확보 */
async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** 실제 스냅샷과 해시를 가진 후보를 준비하며 경고 자료만 SQL로 차이 없음 상태를 재현 */
async function prepare(group, index) {
  const base = { plcyNo: `importance-${group}-${index}`, plcyNm: `대기 검증 ${group} ${String(index).padStart(3, '0')}`,
    plcyExplnCn: '기존 설명', plcySprtCn: '기존 지원', plcyKywdNm: '기존 키워드', inqCnt: '10' };
  const field = { HIGH: 'plcySprtCn', NORMAL: 'plcyExplnCn', LOW: 'plcyKywdNm', NEW: 'plcySprtCn',
    UNKNOWN: '<script>미분류</script>', WARNING: 'plcySprtCn' }[group];
  const raw = { ...base, [field]: '변경 내용' };
  return connection.transaction(async (manager) => {
    let published = null;
    if (group !== 'NEW') {
      const id = await new PolicyRepository().saveApprovedPolicy(manager, { ...transform(base), contentHash: hash(base) }, null);
      published = await manager.getRepository(Policy).findOneByOrFail({ id });
    }
    const source = await manager.getRepository(SourcePolicy).save({ source: 'youthcenter', externalId: raw.plcyNo,
      title: raw.plcyNm, normalizedTitle: normalizePolicyTitleV1(raw.plcyNm), rawJson: raw, contentHash: hash(raw), viewCount: 10,
      firstCollectedAt: new Date(), lastCollectedAt: new Date(), lastCollectionResult: 'NEW', missingCount: 0 });
    await new PolicyReviewsWriteService(new PolicyReviewRepository(loadEnvironment()))
      .saveReviewChanges(manager, [], [{ sourcePolicy: source, basePolicy: published }], new Date());
    const review = await manager.getRepository(PolicyReview).findOneByOrFail({ sourcePolicyId: source.id });
    await manager.query(`UPDATE "${schema}".policy_reviews SET created_at = $1 WHERE id = $2`,
      [new Date(Date.now() - (index + 2) * 60000), review.id]);
    if (group === 'WARNING') await manager.query(`UPDATE "${schema}".policy_reviews SET base_raw_snapshot = raw_snapshot WHERE id = $1`, [review.id]);
    return { id: review.id, title: raw.plcyNm };
  });
}

/** 격리 DB와 실제 NestJS 및 Next.js 프로덕션 프록시를 준비하고 합성 계정으로 로그인 */
before(async () => {
  assert.ok(process.env.DATABASE_URL, '격리 테스트 DB 연결이 필요합니다.');
  Logger.overrideLogger(false);
  admin = database.createDataSource(loadEnvironment()).setOptions({ entities: [], migrations: [] });
  await admin.initialize();
  await admin.query(`CREATE SCHEMA "${schema}"`);
  created = true;
  connection = database.createDataSource(loadEnvironment()).setOptions({ schema,
    extra: { options: `-c timezone=Asia/Seoul -c search_path=${schema}` } });
  origin = `http://127.0.0.1:${await freePort()}`;
  const salt = randomBytes(16);
  const factory = database.createDataSource;
  database.createDataSource = () => connection;
  try {
    app = await createApplication({ ADMIN_USERNAME: username,
      ADMIN_PASSWORD_HASH: `scrypt$16384$8$1$${salt.toString('base64')}$${scryptSync(password, salt, 64).toString('base64')}`,
      ADMIN_AUTH_SECRET: randomBytes(32).toString('base64'), ADMIN_WEB_ORIGIN: origin, POLICY_SCHEDULE_ENABLED: 'false' });
  } finally { database.createDataSource = factory; }
  await connection.runMigrations();
  for (const [group, count] of [['HIGH', 2], ['NEW', 34], ['NORMAL', 34], ['LOW', 33], ['UNKNOWN', 1], ['WARNING', 1]]) {
    for (let index = 0; index < count; index++) fixtures[`${group}-${index}`] = await prepare(group, index);
  }
  await app.listen(0, '127.0.0.1');
  const webEnv = { ...process.env };
  for (const key of Object.keys(webEnv)) if (/PASSWORD|SECRET|TOKEN|KEY|DATABASE_URL/.test(key)) delete webEnv[key];
  child = spawn(process.execPath, [resolve('../api/test/fixtures/admin-proxy.cjs')], {
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'], env: { ...webEnv, NODE_OPTIONS: '', NEXT_TELEMETRY_DISABLED: '1',
      API_INTERNAL_URL: await app.getUrl(), PROXY_TEST_PORT: new URL(origin).port },
  });
  const webOutput = [];
  child.stdout.on('data', (chunk) => webOutput.push(chunk));
  child.stderr.on('data', (chunk) => webOutput.push(chunk));
  await new Promise((resolve, reject) => {
    child.on('message', (message) => {
      if (message.event === 'PROJECT') project = message.path;
      if (message.event === 'READY') resolve();
    });
    child.once('error', reject);
    child.once('exit', async () => {
      await writeFile('/tmp/admin-importance-web-build.log', Buffer.concat(webOutput));
      reject(new Error('검증용 웹 준비 실패: /tmp/admin-importance-web-build.log 확인'));
    });
  });
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.goto(`${origin}/admin/login`);
    await page.getByLabel('아이디', { exact: true }).fill(username);
    await page.getByLabel('비밀번호', { exact: true }).fill(password);
    await page.getByRole('button', { name: '로그인', exact: true }).click();
    await page.getByRole('heading', { name: '검수 대기', exact: true }).waitFor();
    cookies = await context.cookies();
  } finally { await context.close(); }
}, { timeout: 180000 });

/** 이번 테스트가 만든 브라우저, 웹, API와 스키마를 실패 후에도 정리 */
after(async () => {
  try { await browser?.close(); } finally {
    try {
      for (const ownedChild of [regressionChild, child]) {
        if (ownedChild && ownedChild.exitCode === null && ownedChild.signalCode === null) {
          await new Promise((resolve) => {
            const timer = setTimeout(() => ownedChild.kill('SIGKILL'), 10000);
            ownedChild.once('exit', () => { clearTimeout(timer); resolve(); }); ownedChild.kill('SIGTERM');
          });
        }
      }
      if (project?.startsWith(resolve('.next/admin-proxy-test-'))) await rm(project, { recursive: true, force: true, maxRetries: 3 });
    } finally {
      try { await app?.close(); } finally {
        try { if (connection?.isInitialized) await connection.destroy(); } finally {
          try { if (created && admin?.isInitialized) await admin.query(`DROP SCHEMA "${schema}" CASCADE`); }
          finally { if (admin?.isInitialized) await admin.destroy(); }
        }
      }
    }
  }
});

/** 테스트마다 브라우저 상태를 분리하고 실제 API 응답을 화면과 대조 */
async function withPage(run, viewport = { width: 1280, height: 900 }) {
  const context = await browser.newContext({ viewport });
  await paceBrowserContext(context);
  await context.addCookies(cookies);
  const page = await context.newPage();
  try { await run(page, context); } finally { await context.close(); }
}

/** 조작으로 발생한 실제 API 응답과 화면의 전체 제목 순서를 대조 */
async function listAfter(page, action) {
  const pending = page.waitForResponse(listPath);
  await action();
  const response = await pending;
  assert.equal(response.status(), 200);
  const value = await response.json();
  await page.waitForFunction((titles) => JSON.stringify([...document.querySelectorAll('.admin-review-title h3')].map((el) => el.textContent))
    === JSON.stringify(titles), value.items.map((row) => row.title));
  return value;
}

/** 격리 서버의 합성 계정으로 지정한 브라우저 파일을 실행하고 개별 결과를 보관 */
async function runBrowserTests(files, logPath) {
  const directory = await mkdtemp(join(tmpdir(), 'mvp3-step5-credentials-'));
  try {
    const file = join(directory, 'synthetic.txt');
    await writeFile(file, `아이디: ${username}\n비밀번호: ${password}\n`, { mode: 0o600 });
    const output = [];
    const existingEnv = { ...process.env, WEB_TEST_URL: origin, ADMIN_TEST_CREDENTIALS_FILE: file };
    // 부모 테스트의 표시를 넘기면 Node가 재귀 실행으로 판단하므로 독립 실행 환경으로 분리
    delete existingEnv.NODE_TEST_CONTEXT;
    const check = spawn(process.execPath, ['--test', '--test-reporter=spec', '--test-concurrency=1', ...files], {
      env: existingEnv, stdio: ['ignore', 'pipe', 'pipe'],
    });
    regressionChild = check;
    check.stdout.on('data', (chunk) => { output.push(chunk); process.stdout.write(chunk); });
    check.stderr.on('data', (chunk) => { output.push(chunk); process.stderr.write(chunk); });
    const code = await new Promise((resolve, reject) => { check.once('error', reject); check.once('close', resolve); });
    const report = Buffer.concat(output).toString('utf8');
    await writeFile(logPath, report);
    assert.ok(Number(/ℹ tests (\d+)/.exec(report)?.[1]) > 0, '기존 회귀 테스트가 실제 실행되어야 합니다.');
    assert.equal(code, 0, `브라우저 회귀 실패: ${logPath} 확인`);
  } finally { await rm(directory, { recursive: true, force: true }); }
}

test('기존 목록, 상세와 접근성 브라우저 회귀도 새 계약으로 통과한다', async () => {
  await runBrowserTests(['test/admin-reviews.browser.mjs', 'test/admin-review-detail.browser.mjs',
    'test/admin-accessibility.browser.mjs', 'test/admin-history.browser.mjs', 'test/admin-missing.browser.mjs', 'test/admin-auth.browser.mjs'],
  '/tmp/mvp3-step5-existing-browser.log');
}, { timeout: 600000 });

test('실제 API의 105건을 중요도, 유형, 세 정렬과 20/50/100건 조건으로 탐색한다', async () => {
  await withPage(async (page) => {
    let value = await listAfter(page, () => page.goto(`${origin}/admin/reviews`));
    assert.equal(value.pagination.total, 105);
    assert.equal(new URL(page.url()).pathname, '/admin/reviews');
    assert.equal(await page.getByLabel('정렬', { exact: true }).inputValue(), 'IMPORTANCE');
    for (const limit of [100, 50, 20]) {
      value = await listAfter(page, () => page.getByLabel('표시 개수', { exact: true }).selectOption(String(limit)));
      assert.equal(value.items.length, limit);
      assert.equal(value.pagination.total, 105);
    }
    value = await listAfter(page, () => page.getByLabel('변경 중요도', { exact: true }).selectOption('HIGH'));
    assert.equal(value.pagination.total, 4);
    assert.ok((await page.locator('.admin-review-kind').allTextContents()).every((label) => label.trim() === '변경 [중요]'));
    value = await listAfter(page, () => page.getByLabel('유형', { exact: true }).selectOption('NEW'));
    assert.equal(value.pagination.total, 34);
    assert.equal(await page.getByLabel('변경 중요도', { exact: true }).inputValue(), '');
    assert.equal(await page.getByLabel('변경 중요도', { exact: true }).isDisabled(), true);
    await listAfter(page, () => page.getByLabel('유형', { exact: true }).selectOption('CHANGED'));
    await listAfter(page, () => page.getByLabel('변경 중요도', { exact: true }).selectOption('NORMAL'));
    for (const sort of ['OLDEST', 'NEWEST']) {
      value = await listAfter(page, () => page.getByLabel('정렬', { exact: true }).selectOption(sort));
      assert.equal(value.pagination.total, 34);
      assert.ok(value.items.every((row) => row.importance === 'NORMAL'));
    }
    await page.getByLabel('정책 제목', { exact: true }).fill('없는 제목');
    value = await listAfter(page, () => page.getByRole('button', { name: '검색', exact: true }).click());
    assert.equal(value.pagination.total, 0);
    await page.getByRole('heading', { name: '검색 조건에 맞는 검수 대기 정책이 없습니다.', exact: true }).waitFor();
    await listAfter(page, () => page.getByRole('button', { name: '조건 초기화', exact: true }).click());
    await page.screenshot({ path: '/tmp/mvp3-step5-list.png', fullPage: true });
  });
});

test('상세에 네 분류와 안전한 미분류 키 및 손상 스냅샷 경고를 표시한다', async () => {
  await withPage(async (page) => {
    for (const [group, label] of [['NEW', '신규'], ['HIGH', '변경 [중요]'], ['NORMAL', '변경 [일반]'], ['LOW', '변경 [경미]']]) {
      await page.goto(`${origin}/admin/reviews/${fixtures[`${group}-0`].id}`);
      await page.locator('.review-detail-heading').waitFor();
      assert.equal((await page.locator('.review-detail-badges .admin-review-kind').textContent()).trim(), label);
    }
    await page.goto(`${origin}/admin/reviews/${fixtures['UNKNOWN-0'].id}`);
    await page.getByText('미분류 필드가 있어 중요로 분류했습니다.', { exact: true }).waitFor();
    assert.ok((await page.locator('.review-notices').textContent()).includes('<script>미분류</script>'));
    assert.equal(await page.locator('.review-notices script').count(), 0);
    await page.screenshot({ path: '/tmp/mvp3-step5-detail.png', fullPage: true });
    await page.goto(`${origin}/admin/reviews/${fixtures['WARNING-0'].id}`);
    await page.getByText(/분류 확인 필요: 비교 자료/).waitFor();
  });
});

test('초과 페이지는 마지막 유효 페이지로 한 번 복구하고 재차 감소하면 반복 요청 대신 오류를 표시한다', async () => {
  for (const repeat of [false, true]) await withPage(async (page) => {
    const pages = [];
    let recovering = false;
    await page.route(listPath, async (route) => {
      const query = new URL(route.request().url()).searchParams;
      const current = Number(query.get('page')); pages.push(current);
      if (current === 6) { recovering = true; return route.fulfill({ json: { items: [], pagination: { page: 6, limit: 20, total: 21, totalPages: 2 } } }); }
      if (recovering && current === 2) {
        if (repeat) return route.fulfill({ json: { items: [], pagination: { page: 2, limit: 20, total: 1, totalPages: 1 } } });
        const actual = await route.fetch(); const value = await actual.json();
        return route.fulfill({ json: { items: value.items.slice(0, 1), pagination: { page: 2, limit: 20, total: 21, totalPages: 2 } } });
      }
      return route.continue();
    });
    await listAfter(page, () => page.goto(`${origin}/admin/reviews`));
    await page.getByRole('button', { name: '마지막', exact: true }).click();
    if (repeat) await page.getByRole('heading', { name: '목록을 불러오지 못했습니다', exact: true }).waitFor();
    else await page.waitForFunction(() => document.querySelector('.admin-pagination [aria-current="page"]')?.textContent === '2');
    assert.deepEqual(pages, [1, 6, 2]);
  });
});

test('대기 기간은 미래 시각, 분과 시간 및 일을 표시하고 분 단위로 갱신한다', async () => {
  await withPage(async (page, context) => {
    const response = await context.request.get(`${origin}/api/v1/admin/reviews`);
    const actual = await response.json();
    const now = Date.now();
    await page.clock.install({ time: new Date(now) });
    const ages = [-60000, 30000, 3.6 * 60000, 2.5 * 3600000, 3.5 * 86400000];
    await page.route(listPath, (route) => route.fulfill({ json: {
      items: ages.map((age, index) => ({ ...actual.items[index], createdAt: new Date(now - age).toISOString() })),
      pagination: { page: 1, limit: 20, total: 5, totalPages: 1 },
    } }));
    await page.goto(`${origin}/admin/reviews`);
    await page.locator('.admin-review-waiting').first().waitFor();
    assert.deepEqual(await page.locator('.admin-review-waiting').allTextContents(), ['방금', '방금', '3분', '2시간', '3일']);
    await page.clock.runFor(60000);
    assert.deepEqual(await page.locator('.admin-review-waiting').allTextContents(), ['방금', '1분', '4분', '2시간', '3일']);
  });
});

test('모바일에서 필터와 100건 선택 및 상세 안내에 가로 넘침이 없다', async () => {
  await withPage(async (page) => {
    await listAfter(page, () => page.goto(`${origin}/admin/reviews`));
    await listAfter(page, () => page.getByLabel('표시 개수', { exact: true }).selectOption('100'));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    for (const label of ['유형', '변경 중요도', '정렬', '표시 개수']) {
      assert.ok(await page.getByLabel(label, { exact: true }).evaluate((element) => element.getBoundingClientRect().width >= 120));
    }
    await page.screenshot({ path: '/tmp/mvp3-step5-mobile.png', fullPage: true });
    await page.goto(`${origin}/admin/reviews/${fixtures['UNKNOWN-0'].id}`);
    await page.getByText('미분류 필드가 있어 중요로 분류했습니다.', { exact: true }).waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  }, { width: 390, height: 844 });
});

test('실제 검색과 중요도 조건 및 페이지는 상세 복귀와 새로고침 후 첫 요청부터 복원한다 (T3-14)', async () => {
  await withPage(async (page) => {
    await listAfter(page, () => page.goto(`${origin}/admin/reviews`));
    await page.getByLabel('정책 제목', { exact: true }).fill('대기 검증');
    await listAfter(page, () => page.getByRole('button', { name: '검색', exact: true }).click());
    await listAfter(page, () => page.getByLabel('유형', { exact: true }).selectOption('CHANGED'));
    await listAfter(page, () => page.getByLabel('변경 중요도', { exact: true }).selectOption('NORMAL'));
    await listAfter(page, () => page.getByLabel('정렬', { exact: true }).selectOption('NEWEST'));
    const expected = await listAfter(page, () => page.getByRole('button', { name: '다음', exact: true }).click());
    assert.deepEqual(expected.pagination, { page: 2, limit: 20, total: 34, totalPages: 2 });
    assert.ok(expected.items.every((row) => row.kind === 'CHANGED' && row.importance === 'NORMAL'));
    const requests = [];
    page.on('request', (request) => { if (listPath.test(request.url())) requests.push(new URL(request.url()).searchParams); });
    await page.getByLabel('정책 제목', { exact: true }).fill('제출하지 않은 검색어');
    await page.locator('.admin-review-title a').first().click();
    await page.locator('.review-detail-heading h3').waitFor();
    assert.equal(await page.locator('.review-detail-badges .admin-review-kind').textContent(), '변경 [일반]');
    const returned = await listAfter(page, () => page.getByRole('link', { name: '← 검수 대기 목록으로', exact: true }).click());
    assert.deepEqual(returned, expected);
    assert.equal(requests.length, 1);
    requests.length = 0;
    const reloaded = await listAfter(page, () => page.reload());
    assert.deepEqual(reloaded, expected);
    assert.equal(requests.length, 1);
    assert.deepEqual(Object.fromEntries(requests[0]), { status: 'PENDING', page: '2', limit: '20', sort: 'NEWEST',
      keyword: '대기 검증', kind: 'CHANGED', importance: 'NORMAL' });
    assert.equal(await page.getByLabel('정책 제목', { exact: true }).inputValue(), '대기 검증');
    await listAfter(page, () => page.getByLabel('표시 개수', { exact: true }).selectOption('50'));
    const resized = await listAfter(page, () => page.reload());
    assert.deepEqual(resized.pagination, { page: 1, limit: 50, total: 34, totalPages: 1 });
    assert.equal(resized.items.length, 34);
  });
});


test('실제 API 목록의 현재 페이지 선택을 표시하고 재조회 및 페이지 변경에 초기화한다', async () => {
  await withPage(async (page) => {
    const value = await listAfter(page, () => page.goto(`${origin}/admin/reviews`));
    const all = page.getByRole('checkbox', { name: '현재 페이지 전체 선택', exact: true });
    await all.check();
    assert.equal(await page.locator('.admin-review-select input:checked').count(), value.items.length);
    await page.screenshot({ path: '/tmp/mvp3-step13-desktop.png', fullPage: true });
    await listAfter(page, () => page.getByRole('button', { name: '다음', exact: true }).click());
    assert.equal(await page.locator('.admin-review-select input:checked').count(), 0);
    await all.check();
    await listAfter(page, () => page.getByRole('button', { name: '새로고침', exact: true }).click());
    assert.equal(await page.locator('.admin-review-select input:checked').count(), 0);
    await page.setViewportSize({ width: 390, height: 844 });
    await all.check();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.screenshot({ path: '/tmp/mvp3-step13-live-mobile.png', fullPage: true });
  });
});

test('Step 14 확인 모달과 결과 및 기존 선택 브라우저 회귀를 격리 서버에서 검증한다', async () => {
  await runBrowserTests(['test/admin-batch-reviews.browser.mjs', 'test/admin-reviews.browser.mjs'], '/tmp/mvp3-step14-browser.log');
}, { timeout: 600000 });

test('Step 15 상태 재확인과 Step 16 선택, 확인, 부분 결과 및 목록 화면 회귀를 격리 서버에서 검증한다', async () => {
  await runBrowserTests(['test/admin-batch-reviews.browser.mjs', 'test/admin-reviews.browser.mjs'], '/tmp/mvp3-step16-browser.log');
}, { timeout: 600000 });

/** 실제 후보 UPDATE마다 짧은 DB 지연을 넣고 HTTP 종료와 업무 완료를 별도로 관찰 */
async function withSlowBatch(action, seconds, run) {
  const service = app.get(PolicyReviewsBatchService);
  const original = service[action];
  const pending = [];
  const observation = { calls: 0, startedAt: 0, finishedAt: 0, closedAt: 0, responseFinished: false, result: null };
  const server = app.getHttpServer();
  const observeRequest = (request, response) => {
    if (request.url !== `/api/v1/admin/reviews/batch-${action}`) return;
    response.once('close', () => {
      observation.closedAt = Date.now(); observation.responseFinished = response.writableFinished;
    });
  };
  await connection.query(`CREATE FUNCTION "${schema}".step16_delay() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN PERFORM pg_sleep(TG_ARGV[0]::double precision); RETURN NEW; END $$`);
  try {
    assert.ok([0.26, 0.36].includes(seconds));
    await connection.query(`CREATE TRIGGER step16_delay BEFORE UPDATE OF status ON "${schema}".policy_reviews
      FOR EACH ROW WHEN (OLD.status = 'PENDING' AND NEW.status IN ('APPROVED', 'REJECTED'))
      EXECUTE FUNCTION "${schema}".step16_delay('${seconds}')`);
    // 본래 서비스와 트랜잭션은 그대로 실행하고 반환 결과와 완료 시각만 관찰
    service[action] = function (...args) {
      observation.calls++; observation.startedAt = Date.now();
      const execution = original.apply(this, args).then((value) => {
        observation.result = value; return value;
      }).finally(() => { observation.finishedAt = Date.now(); });
      pending.push(execution);
      return execution;
    };
    server.on('request', observeRequest);
    await run(observation);
  } finally {
    // 실패해도 이미 접수한 100건이 끝난 뒤 트리거와 관찰 훅을 정리
    await Promise.allSettled(pending);
    service[action] = original;
    server.off('request', observeRequest);
    await connection.query(`DROP TRIGGER IF EXISTS step16_delay ON "${schema}".policy_reviews`);
    await connection.query(`DROP FUNCTION "${schema}".step16_delay()`);
  }
}

/** 별도 탭에 갔다 돌아오는 이벤트로 실제 인증을 재확인하고 같은 모달의 생존 확인 */
async function returnToBatchTab(page, context, selector) {
  const dialog = await page.locator(selector).elementHandle();
  const other = await context.newPage();
  try {
    await other.goto('about:blank'); await other.bringToFront();
    const checked = page.waitForResponse('**/api/v1/admin/auth/me');
    await page.bringToFront();
    // headless 환경에서도 브라우저의 복귀 이벤트를 명시적으로 전달
    await page.evaluate(() => { window.dispatchEvent(new Event('focus')); document.dispatchEvent(new Event('visibilitychange')); });
    assert.equal((await checked).status(), 200);
    assert.equal(await dialog.evaluate((element) => element.isConnected && element.open), true);
  } finally { await other.close(); }
}

for (const [action, seconds, start] of [['approve', 0.26, 50000], ['reject', 0.36, 60000]]) {
  test(`Step 16 실제 100건 ${action}의 30초 ${seconds < 0.3 ? '전 응답' : '초과 연결 종료와 재확인'} 및 탭 복귀를 검수한다`, { timeout: 100000 }, async () => {
    for (let index = 0; index < 100; index++) await prepare('NEW', start + index);
    await withSlowBatch(action, seconds, async (observation) => {
      await withPage(async (page, context) => {
        await listAfter(page, () => page.goto(`${origin}/admin/reviews`));
        await page.getByLabel('정책 제목', { exact: true }).fill(`대기 검증 NEW ${String(start).slice(0, 2)}`);
        await listAfter(page, () => page.getByRole('button', { name: '검색', exact: true }).click());
        const snapshot = await listAfter(page, () => page.getByLabel('표시 개수', { exact: true }).selectOption('100'));
        assert.equal(snapshot.items.length, 100);
        let writes = 0;
        page.on('request', (request) => { if (request.url().endsWith(`/batch-${action}`)) writes++; });
        const label = action === 'approve' ? '승인' : '거절';
        await page.getByRole('checkbox', { name: '현재 페이지 전체 선택', exact: true }).check();
        await page.getByRole('button', { name: `선택 ${label}`, exact: true }).click();
        if (action === 'reject') await page.getByLabel('공통 거절 사유', { exact: false }).fill('100건 프록시 종료 검증');
        const response = page.waitForResponse(action === 'approve' ? '**/api/v1/admin/reviews/batch-approve'
          : '**/api/v1/admin/reviews/batch-status', { timeout: 45000 });
        await page.getByRole('button', { name: `${label} 확정`, exact: true }).click();
        await page.getByRole('status').filter({ hasText: '선택 100건을 처리' }).waitFor();
        await returnToBatchTab(page, context, '.admin-batch-dialog');
        assert.equal(await page.getByRole('button', { name: `${label} 확정`, exact: true }).isDisabled(), true);
        await page.getByRole('status').filter({ hasText: '선택 100건을 처리' }).waitFor();
        const http = await response;
        assert.equal(http.status(), 200);
        const value = await http.json();
        await page.getByRole('heading', { name: `일괄 ${label} 결과`, exact: true }).waitFor();
        const observedMs = Date.now() - observation.startedAt;
        if (action === 'approve') {
          assert.ok(observedMs >= 25000 && observedMs < 30000, `30초 전 응답: ${observedMs}ms`);
          assert.deepEqual(value.summary, { total: 100, success: 100, conflict: 0, failed: 0, unknown: 0 });
          assert.deepEqual(value.items.map(({ id }) => id), snapshot.items.map(({ id }) => id));
        } else {
          assert.ok(observedMs >= 29000 && observedMs < 35000, `30초 경계 재확인: ${observedMs}ms`);
          assert.equal(observation.finishedAt, 0, '연결 종료 뒤에도 뒤 후보 처리가 계속 진행 중');
          assert.ok(observation.closedAt > 0);
          assert.equal(observation.responseFinished, false);
          assert.ok(value.items.some((item) => item.status === 'REJECTED'));
          assert.ok(value.items.some((item) => item.status === 'PENDING'));
        }
        await page.getByRole('button', { name: '결과 보기', exact: true }).click();
        assert.equal(await page.locator('.admin-batch-result-list li').count(), 100);
        assert.deepEqual(await page.locator('.admin-batch-result-list strong').allTextContents(), snapshot.items.map(({ title }) => title));
        await returnToBatchTab(page, context, '.admin-batch-result-dialog');
        if (action === 'reject') {
          // 자동 batch-status가 뒤 후보의 실제 완료를 관찰해도 원래 응답은 확인 필요로 유지
          await page.waitForFunction(() => [...document.querySelectorAll('.admin-batch-result-list li')]
            .filter((row) => row.textContent.includes('현재 DB 상태: 거절 상태 확인')).length === 100, null, { timeout: 25000 });
          assert.deepEqual(await page.locator('.admin-batch-result-dialog .admin-batch-count').allTextContents(),
            ['성공 0건', '충돌 0건', '실패 0건', '확인 필요 100건']);
          assert.ok(observation.finishedAt > observation.closedAt);
        }
        assert.deepEqual(observation.result.summary, { total: 100, success: 100, conflict: 0, failed: 0, unknown: 0 });
        for (const { id } of snapshot.items) {
          const saved = await connection.getRepository(PolicyReview).findOneByOrFail({ id });
          assert.equal(saved.status, action === 'approve' ? 'APPROVED' : 'REJECTED');
          assert.equal(saved.reviewedBy, username);
          assert.ok(saved.closedAt);
          const published = await connection.getRepository(Policy).findBy({ externalId: saved.rawSnapshot.plcyNo });
          assert.equal(published.length, action === 'approve' ? 1 : 0);
          if (action === 'reject') assert.equal(saved.rejectionReason, '100건 프록시 종료 검증');
        }
        await page.screenshot({ path: `/tmp/mvp3-step16-${action}.png`, fullPage: true });
        await page.getByRole('button', { name: '닫기', exact: true }).click();
        const summary = await page.locator('.admin-batch-summary').textContent();
        await listAfter(page, () => page.getByRole('button', { name: '새로고침', exact: true }).click());
        assert.equal(await page.locator('.admin-batch-summary').textContent(), summary);
        assert.equal(await page.locator('.admin-review-select input:checked').count(), 0);
        assert.equal(writes, 1); assert.equal(observation.calls, 1);
        console.log(JSON.stringify({ scenario: `Step16-${action}`, observedMs,
          serverMs: observation.finishedAt - observation.startedAt,
          closedMs: observation.closedAt - observation.startedAt, writes }));
      });
    });
  });
}

test('Step 16 브라우저 취소 없이도 실제 Next.js 프록시가 30초에 연결을 닫고 서버는 100건을 끝낸다', { timeout: 100000 }, async () => {
  const targets = [];
  for (let index = 0; index < 100; index++) targets.push(await prepare('NEW', 70000 + index));
  const reviews = await connection.getRepository(PolicyReview).findBy(targets.map(({ id }) => ({ id })));
  await withSlowBatch('approve', 0.36, async (observation) => {
    // HTTP 클라이언트는 45초를 기다리게 해 프록시 자체의 30초 제한을 독립 검증
    const response = await fetch(`${origin}/api/v1/admin/reviews/batch-approve`, {
      method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', Cookie: cookies.map(({ name, value }) => `${name}=${value}`).join('; ') },
      body: JSON.stringify({ items: reviews.map(({ id, contentHash, baseContentHash }) => ({ id, contentHash, baseContentHash })) }),
      signal: AbortSignal.timeout(45000),
    }).then(async (http) => ({ status: http.status, body: await http.text() }), () => ({ status: 0 }));
    const closedMs = Date.now() - observation.startedAt;
    assert.ok(closedMs >= 29000 && closedMs < 35000, `프록시 자체 제한: ${closedMs}ms`);
    assert.ok(response.status === 0 || response.status >= 500);
    assert.equal(observation.finishedAt, 0);
    assert.equal(observation.responseFinished, false);
    const deadline = Date.now() + 25000;
    while (!observation.finishedAt && Date.now() < deadline) await delay(100);
    assert.deepEqual(observation.result?.summary, { total: 100, success: 100, conflict: 0, failed: 0, unknown: 0 });
    const status = await fetch(`${origin}/api/v1/admin/reviews/batch-status`, {
      method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', Cookie: cookies.map(({ name, value }) => `${name}=${value}`).join('; ') },
      body: JSON.stringify({ ids: targets.map(({ id }) => id) }),
    });
    assert.equal(status.status, 200);
    const observed = await status.json();
    assert.deepEqual(observed.items.map(({ id }) => id), targets.map(({ id }) => id));
    assert.ok(observed.items.every((item) => item.found && item.status === 'APPROVED' && item.reviewedBy === username));
    assert.equal(observation.calls, 1);
    console.log(JSON.stringify({ scenario: 'Step16-proxy', closedMs, serverMs: observation.finishedAt - observation.startedAt }));
  });
});

for (const action of ['approve', 'reject']) {
  test(`Step 15 실제 ${action} 저장 후 응답만 유실해도 batch-status로 확인하고 처리 POST를 반복하지 않는다`, async () => {
    const target = await prepare(action === 'approve' ? 'NEW' : 'HIGH', action === 'approve' ? 4001 : 4002);
    await withPage(async (page) => {
      let writes = 0, queries = 0;
      await listAfter(page, () => page.goto(`${origin}/admin/reviews`));
      await page.getByLabel('정책 제목', { exact: true }).fill(target.title);
      await listAfter(page, () => page.getByRole('button', { name: '검색', exact: true }).click());
      await page.route(`**/api/v1/admin/reviews/batch-${action}`, async (route) => {
        writes++;
        // 실제 프록시와 API에서 COMMIT한 뒤 브라우저에 전달할 응답만 유실
        const http = await route.fetch();
        assert.equal(http.status(), 200);
        assert.equal((await http.json()).items[0].outcome, 'SUCCESS');
        await route.abort('failed');
      });
      await page.route('**/api/v1/admin/reviews/batch-status', async (route) => {
        queries++;
        assert.deepEqual(route.request().postDataJSON(), { ids: [target.id] });
        const http = await route.fetch();
        assert.equal(http.status(), 200);
        await route.fulfill({ response: http });
      });
      const label = action === 'approve' ? '승인' : '거절';
      await page.getByRole('checkbox', { name: '현재 페이지 전체 선택', exact: true }).check();
      await page.getByRole('button', { name: `선택 ${label}`, exact: true }).click();
      if (action === 'reject') await page.getByLabel('공통 거절 사유', { exact: false }).fill('  실제 응답 유실 검증  ');
      await page.getByRole('button', { name: `${label} 확정`, exact: true }).click();
      await page.getByRole('button', { name: '결과 보기', exact: true }).click();
      await page.getByText(`현재 DB 상태: ${label} 상태 확인`, { exact: true }).waitFor();
      assert.deepEqual(await page.locator('.admin-batch-result-list .admin-badge').allTextContents(), ['확인 필요']);
      assert.deepEqual(await page.locator('.admin-batch-result-dialog .admin-batch-count').allTextContents(), ['성공 0건', '충돌 0건', '실패 0건', '확인 필요 1건']);
      const saved = await connection.getRepository(PolicyReview).findOneByOrFail({ id: target.id });
      assert.equal(saved.status, action === 'approve' ? 'APPROVED' : 'REJECTED');
      assert.equal(saved.reviewedBy, username);
      if (action === 'reject') {
        assert.equal(saved.rejectionReason, '실제 응답 유실 검증');
        await page.getByText('거절 사유: 실제 응답 유실 검증', { exact: true }).waitFor();
      }
      await page.screenshot({ path: `/tmp/mvp3-step15-live-${action}.png`, fullPage: true });
      assert.equal(writes, 1);
      assert.equal(queries, 1);
    });
  });
}

test('Step 15 실제 대기 조회 후 다른 요청이 거절해도 원래 요청의 성공으로 바꾸지 않는다', async () => {
  const target = await prepare('HIGH', 4003);
  await withPage(async (page, context) => {
    let writes = 0;
    await listAfter(page, () => page.goto(`${origin}/admin/reviews`));
    await page.getByLabel('정책 제목', { exact: true }).fill(target.title);
    const snapshot = await listAfter(page, () => page.getByRole('button', { name: '검색', exact: true }).click());
    await page.route('**/api/v1/admin/reviews/batch-approve', (route) => { writes++; return route.abort('failed'); });
    await page.getByRole('checkbox', { name: '현재 페이지 전체 선택', exact: true }).check();
    await page.getByRole('button', { name: '선택 승인', exact: true }).click();
    await page.locator('input[name="confirmYouthRelevance"]').check();
    await page.getByRole('button', { name: '승인 확정', exact: true }).click();
    await page.getByRole('button', { name: '결과 보기', exact: true }).click();
    await page.getByText('현재 DB 상태: 아직 대기', { exact: true }).waitFor();
    const { id, contentHash, baseContentHash } = snapshot.items[0];
    const other = await context.request.post(`${origin}/api/v1/admin/reviews/batch-reject`, {
      headers: { Origin: origin }, data: { items: [{ id, contentHash, baseContentHash }], reason: '다른 요청에서 거절' },
    });
    assert.equal(other.status(), 200);
    assert.equal((await other.json()).items[0].outcome, 'SUCCESS');
    await page.getByRole('dialog').getByRole('button', { name: '상태 다시 조회', exact: true }).click();
    await page.getByText('현재 DB 상태: 거절 상태 확인', { exact: true }).waitFor();
    await page.getByText('거절 사유: 다른 요청에서 거절', { exact: true }).waitFor();
    assert.equal(await page.locator('.admin-batch-result-list .is-unknown').count(), 1);
    assert.equal(writes, 1);
  });
});

test('Step 14 실제 일괄 승인에서 성공, 다른 요청의 처리 충돌과 없는 후보를 구분하고 결과를 유지한다', async () => {
  const targets = [];
  for (const index of [2001, 2002, 2003, 2004]) targets.push(await prepare('NEW', index));
  await withPage(async (page, context) => {
    await listAfter(page, () => page.goto(`${origin}/admin/reviews`));
    await page.getByLabel('정책 제목', { exact: true }).fill('대기 검증 NEW 200');
    const snapshot = await listAfter(page, () => page.getByRole('button', { name: '검색', exact: true }).click());
    assert.equal(snapshot.items.length, 4);
    // 화면이 읽은 뒤 별도 실제 요청이 먼저 한 후보를 확정하고, 다른 후보는 격리 DB에서 삭제
    const previous = snapshot.items[0];
    const earlier = await context.request.post(`${origin}/api/v1/admin/reviews/batch-approve`, {
      headers: { Origin: origin }, data: { items: [{ id: previous.id, contentHash: previous.contentHash, baseContentHash: previous.baseContentHash }] },
    });
    assert.equal(earlier.status(), 200);
    assert.equal((await earlier.json()).items[0].outcome, 'SUCCESS');
    await connection.getRepository(PolicyReview).delete(snapshot.items[1].id);
    await page.getByRole('checkbox', { name: '현재 페이지 전체 선택', exact: true }).check();
    await page.getByRole('button', { name: '선택 승인', exact: true }).click();
    const response = page.waitForResponse('**/api/v1/admin/reviews/batch-approve');
    await page.locator('input[name="confirmYouthRelevance"]').check();
    await page.getByRole('button', { name: '승인 확정', exact: true }).click();
    const http = await response;
    assert.equal(http.status(), 200);
    const value = await http.json();
    assert.deepEqual(value.summary, { total: 4, success: 2, conflict: 1, failed: 1, unknown: 0 });
    assert.deepEqual(value.items.map((item) => item.outcome), ['CONFLICT', 'FAILED', 'SUCCESS', 'SUCCESS']);
    await page.getByRole('heading', { name: '검색 조건에 맞는 검수 대기 정책이 없습니다.', exact: true }).waitFor();
    assert.equal(await page.locator('.admin-batch-result-list').count(), 0);
    await page.getByRole('button', { name: '결과 보기', exact: true }).click();
    await page.locator('.admin-batch-result-list li').last().waitFor();
    assert.deepEqual(await page.locator('.admin-batch-result-list strong').allTextContents(), snapshot.items.map((item) => item.title));
    for (const item of value.items.filter((item) => item.outcome === 'SUCCESS')) {
      const saved = await connection.getRepository(PolicyReview).findOneByOrFail({ id: item.id });
      assert.equal(saved.status, 'APPROVED');
      assert.equal(saved.reviewedBy, username);
      const published = await connection.getRepository(Policy).findOneByOrFail({ id: item.result.policyId });
      assert.equal(published.contentHash, saved.contentHash);
      assert.equal(published.viewCount, 10);
    }
    await page.getByRole('button', { name: '닫기', exact: true }).click();
    await listAfter(page, () => page.getByRole('button', { name: '새로고침', exact: true }).click());
    await page.getByRole('button', { name: '결과 보기', exact: true }).click();
    assert.equal(await page.locator('.admin-batch-result-list li').count(), 4);
    await page.screenshot({ path: '/tmp/mvp3-step14-live-approve.png', fullPage: true });
  });
});

test('Step 14 실제 일괄 거절은 trim한 공통 사유를 저장하고 기존 공개 UUID와 내용을 유지한다', async () => {
  const targets = [await prepare('HIGH', 3001), await prepare('HIGH', 3002)];
  const beforePolicies = await connection.getRepository(Policy).findBy(targets.map(({ title }) => ({ title })));
  assert.equal(beforePolicies.length, 2);
  await withPage(async (page) => {
    await listAfter(page, () => page.goto(`${origin}/admin/reviews`));
    await page.getByLabel('정책 제목', { exact: true }).fill('대기 검증 HIGH 300');
    const snapshot = await listAfter(page, () => page.getByRole('button', { name: '검색', exact: true }).click());
    assert.equal(snapshot.items.length, 2);
    await page.getByRole('checkbox', { name: '현재 페이지 전체 선택', exact: true }).check();
    await page.getByRole('button', { name: '선택 거절', exact: true }).click();
    await page.getByLabel('공통 거절 사유', { exact: false }).fill('  일괄 거절 검증 사유  ');
    const response = page.waitForResponse('**/api/v1/admin/reviews/batch-reject');
    await page.getByRole('button', { name: '거절 확정', exact: true }).click();
    const http = await response;
    assert.equal(http.status(), 200);
    assert.deepEqual((await http.json()).summary, { total: 2, success: 2, conflict: 0, failed: 0, unknown: 0 });
    await page.getByRole('heading', { name: '일괄 거절 결과', exact: true }).waitFor();
    for (const { id } of targets) {
      const saved = await connection.getRepository(PolicyReview).findOneByOrFail({ id });
      assert.equal(saved.status, 'REJECTED');
      assert.equal(saved.rejectionReason, '일괄 거절 검증 사유');
      assert.equal(saved.reviewedBy, username);
    }
    const afterPolicies = await connection.getRepository(Policy).findBy(beforePolicies.map(({ id }) => ({ id })));
    assert.deepEqual(afterPolicies, beforePolicies);
    await page.getByRole('button', { name: '결과 보기', exact: true }).click();
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.screenshot({ path: '/tmp/mvp3-step14-live-reject-mobile.png', fullPage: true });
  });
});
