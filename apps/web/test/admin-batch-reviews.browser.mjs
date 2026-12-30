import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { loginForAdminTests } from './admin-login.mjs';
import { paceBrowserContext } from './api-pacing.mjs';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright');
const origin = process.env.WEB_TEST_URL ?? 'http://localhost:3000';
const credentials = await readFile(process.env.ADMIN_TEST_CREDENTIALS_FILE, 'utf8');
const username = /^아이디: (.+)$/m.exec(credentials)?.[1];
const password = /^비밀번호: (.+)$/m.exec(credentials)?.[1];
const listPath = /\/api\/v1\/admin\/reviews\?/;
const batchPath = /\/api\/v1\/admin\/reviews\/batch-(approve|reject)$/;
const statusPath = '**/api/v1/admin/reviews/batch-status';
let browser, cookies;

/** 실제 인증 쿠키를 준비하며 처리 API는 테스트별 합성 응답만 사용 */
before(async () => {
  assert.ok(username && password, '관리자 테스트 계정 파일이 필요합니다.');
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext();
  await paceBrowserContext(context);
  try {
    const page = await context.newPage();
    await loginForAdminTests(page, origin, username, password);
    await page.locator('.admin-review-summary').waitFor();
    cookies = await context.cookies();
  } finally { await context.close(); }
}, { timeout: 90000 });
after(async () => { await browser?.close(); });

/** 제목과 신규 및 변경 해시를 가진 합성 후보를 제공 */
function rows(count = 4) {
  return Array.from({ length: count }, (_, index) => ({
    id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
    sourcePolicyId: '00000000-0000-4000-8001-000000000001', source: 'youthcenter', externalId: `batch-${index}`,
    title: `일괄 검수 정책 ${index + 1}`, kind: index % 2 ? 'CHANGED' : 'NEW', status: 'PENDING',
    contentHash: 'a'.repeat(64), baseContentHash: index % 2 ? 'b'.repeat(64) : null,
    importance: index % 2 ? 'HIGH' : null, unclassifiedFields: [], classificationWarning: null,
    createdAt: new Date().toISOString(), closedAt: null, reviewedBy: null, rejectionReason: null, supersededReason: null,
  }));
}

/** 실제 화면을 유지하며 목록과 쓰기 API를 합성 데이터로 격리 */
async function withPage(run, count = 4) {
  const context = await browser.newContext();
  await paceBrowserContext(context);
  await context.addCookies(cookies);
  const page = await context.newPage();
  const data = rows(count), posts = [];
  await page.route(listPath, (route) => {
    const params = new URL(route.request().url()).searchParams;
    const limit = Number(params.get('limit')), current = Number(params.get('page'));
    return route.fulfill({ json: { items: data.slice((current - 1) * limit, current * limit),
      pagination: { page: current, limit, total: data.length, totalPages: Math.ceil(data.length / limit) } } });
  });
  await page.route(batchPath, (route) => {
    // 각 시나리오가 응답을 지정하기 전에도 실제 사이트 쓰기로 빠지지 않도록 차단
    posts.push(route.request().postDataJSON());
    return route.fulfill({ json: responseFor(route.request()) });
  });
  await page.route(statusPath, (route) => route.fulfill({ json: statusFor(route.request()) }));
  try {
    await page.goto(`${origin}/admin/reviews`);
    await page.locator('.admin-review-summary').waitFor();
    await run(page, data, posts);
  } finally { await context.close(); }
}

/** 요청 순서의 성공 또는 지정한 네 결과를 집계해 실제 API 계약으로 반환 */
function responseFor(request, outcomes) {
  const approved = request.url().endsWith('approve');
  const items = request.postDataJSON().items.map(({ id }, index) => {
    const outcome = outcomes?.[index] ?? 'SUCCESS';
    return outcome === 'SUCCESS' ? { id, outcome, result: { id, status: approved ? 'APPROVED' : 'REJECTED',
      policyId: approved ? '00000000-0000-4000-8001-000000000001' : null, closedAt: new Date().toISOString() } }
      : { id, outcome, code: outcome === 'FAILED' ? 'REVIEW_NOT_FOUND' : 'REVIEW_OUTCOME_UNKNOWN', message: '<script>SQL 비밀 원문</script>' };
  });
  return { items, summary: { total: items.length, ...Object.fromEntries([
    ['success', 'SUCCESS'], ['conflict', 'CONFLICT'], ['failed', 'FAILED'], ['unknown', 'UNKNOWN'],
  ].map(([key, outcome]) => [key, items.filter((item) => item.outcome === outcome).length])) } };
}

/** 상태 재조회는 요청 순서의 현재 관측값을 반환하며 실제 정책과 분리 */
function statusFor(request, statuses = []) {
  return { checkedAt: '2026-11-19T01:00:00.000Z', items: request.postDataJSON().ids.map((id, index) => {
    const status = statuses[index] ?? 'PENDING';
    return status === 'MISSING' ? { id, found: false } : { id, found: true, status,
      contentHash: 'a'.repeat(64), baseContentHash: null,
      reviewedBy: ['APPROVED', 'REJECTED'].includes(status) ? '<script>다른 관리자</script>' : null,
      closedAt: status === 'PENDING' ? null : '2026-11-19T00:59:00.000Z',
      rejectionReason: status === 'REJECTED' ? '<script>거절 사유</script>\n다음 줄' : null,
      supersededReason: status === 'SUPERSEDED' ? 'SOURCE_CHANGED' : null };
  }) };
}

/** 실제 클릭 시간에 영향을 받지 않도록 가상 시계를 멈추고 경계값을 직접 진행 */
async function installClock(page) {
  await page.clock.install();
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 1000));
}

/** 다음 자동 조회의 요청과 완료를 가상 시계로 진행 */
async function nextStatus(page, milliseconds = 3100) {
  const response = page.waitForResponse(statusPath);
  await page.clock.runFor(milliseconds);
  await response;
  await page.waitForFunction(() => ![...document.querySelectorAll('.admin-batch-status-controls button')].some((el) => el.disabled));
}

/** 현재 페이지를 선택하고 해당 확인 모달을 열기 */
async function open(page, action = '승인') {
  await page.getByRole('checkbox', { name: '현재 페이지 전체 선택', exact: true }).check();
  await page.getByRole('button', { name: `선택 ${action}`, exact: true }).click();
  await page.getByRole('dialog').waitFor();
}

/** 결과를 자동으로 열지 않고 페이지 요약에서 사용자가 요청할 때만 내역을 표시 */
async function showResults(page) {
  await page.locator('.admin-batch-result').waitFor();
  assert.equal(await page.locator('.admin-batch-result-dialog').count(), 0);
  assert.equal(await page.locator('.admin-batch-result-list').count(), 0);
  await page.getByRole('button', { name: '결과 보기', exact: true }).click();
  await page.locator('.admin-batch-result-dialog').waitFor();
}

test('선택이 없으면 두 작업을 막고 승인 모달의 초점 순환, Escape와 취소는 요청 없이 복귀한다 (T3-17)', async () => {
  await withPage(async (page, data, posts) => {
    assert.equal(await page.getByRole('button', { name: '선택 승인', exact: true }).isDisabled(), true);
    assert.equal(await page.getByRole('button', { name: '선택 거절', exact: true }).isDisabled(), true);
    await open(page);
    assert.ok((await page.getByRole('dialog').textContent()).includes(`선택 ${data.length}건 승인 확인`));
    assert.ok((await page.getByRole('dialog').textContent()).includes('공개에 반영'));
    assert.equal(await page.getByRole('button', { name: '승인 확정' }).evaluate((el) => el === document.activeElement), true);
    for (let index = 0; index < 5; index++) {
      await page.keyboard.press('Tab');
      assert.equal(await page.evaluate(() => document.querySelector('dialog').contains(document.activeElement)), true);
    }
    await page.keyboard.press('Shift+Tab');
    assert.equal(await page.evaluate(() => document.querySelector('dialog').contains(document.activeElement)), true);
    await page.keyboard.press('Escape');
    await page.getByRole('dialog').waitFor({ state: 'detached' });
    assert.equal(await page.getByRole('button', { name: '선택 승인', exact: true }).evaluate((el) => el === document.activeElement), true);
    await page.getByRole('button', { name: '선택 거절', exact: true }).click();
    assert.equal(await page.getByLabel('공통 거절 사유', { exact: false }).evaluate((el) => el === document.activeElement), true);
    await page.getByRole('button', { name: '취소', exact: true }).click();
    assert.equal(await page.getByRole('button', { name: '선택 거절', exact: true }).evaluate((el) => el === document.activeElement), true);
    assert.equal(posts.length, 0);
  });
});

test('거절 영향과 필수 사유, 공백 및 1001자를 검사하고 1000자 공통 사유를 trim해 전송한다 (T3-17)', async () => {
  await withPage(async (page, data, posts) => {
    await open(page, '거절');
    await page.getByText('거절한 내용과 같은 해시가 다시 수집돼도 자동으로 검수 대기에 등록되지 않습니다. 다른 내용으로 변경되면 새 검수 대상이 될 수 있습니다.', { exact: true }).waitFor();
    const input = page.getByLabel('공통 거절 사유', { exact: false });
    for (const text of ['', '   ', '가'.repeat(1001)]) {
      await input.fill(text);
      await page.getByRole('button', { name: '거절 확정', exact: true }).click();
      await page.getByRole('dialog').getByRole('alert').waitFor();
      assert.equal(posts.length, 0);
      assert.equal(await input.evaluate((el) => el === document.activeElement), true);
    }
    await input.fill(`  ${'가'.repeat(1000)}  `);
    await page.getByRole('button', { name: '거절 확정', exact: true }).click();
    await page.getByRole('heading', { name: '일괄 거절 결과', exact: true }).waitFor();
    assert.equal(posts.length, 1);
    assert.deepEqual(posts[0], { items: data.map(({ id, contentHash, baseContentHash }) => ({ id, contentHash, baseContentHash })), reason: '가'.repeat(1000) });
    assert.equal(await page.locator('.admin-review-select input:checked').count(), 0);
    assert.equal(await page.evaluate(() => sessionStorage.getItem('youth-kkultong:admin:review-list:v1').includes('가')), false);
  });
});

test('처리 중 연속 확정과 Escape 및 닫기를 막고 탭 복귀 인증 대기에도 대상과 결과를 보존한다 (T3-25)', async () => {
  await withPage(async (page, data) => {
    let release, received = 0;
    const held = new Promise((resolve) => { release = resolve; });
    await page.route(batchPath, async (route) => { received++; await held; await route.fulfill({ json: responseFor(route.request()) }); });
    await open(page);
    const posted = page.waitForRequest(batchPath);
    await page.locator('input[name="confirmYouthRelevance"]').check();
    await page.getByRole('button', { name: '승인 확정' }).evaluate((button) => { button.click(); button.click(); });
    await posted;
    try {
      await page.getByRole('status').filter({ hasText: `선택 ${data.length}건을 처리` }).waitFor();
      await page.keyboard.press('Escape');
      assert.equal(await page.getByRole('button', { name: '취소', exact: true }).isDisabled(), true);
      assert.equal(await page.getByRole('button', { name: '승인 확정' }).isDisabled(), true);
      let authRelease;
      const authHeld = new Promise((resolve) => { authRelease = resolve; });
      await page.route('**/api/v1/admin/auth/me', async (route) => { await authHeld; await route.continue(); });
      const checking = page.waitForRequest('**/api/v1/admin/auth/me');
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await checking;
      const dialog = await page.getByRole('dialog').elementHandle();
      assert.equal(await dialog.evaluate((el) => el.isConnected), true);
      const checked = page.waitForResponse('**/api/v1/admin/auth/me');
      authRelease(); await checked;
      assert.equal(await dialog.evaluate((el) => el.isConnected), true);
    } finally { release(); }
    await page.getByRole('heading', { name: '일괄 승인 결과', exact: true }).waitFor();
    assert.equal(received, 1);
    await page.unroute('**/api/v1/admin/auth/me');
    await page.route('**/api/v1/admin/auth/me', (route) => route.fulfill({ status: 503, json: {} }));
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.locator('.admin-auth-notice').waitFor();
    await showResults(page);
    assert.equal(await page.locator('.admin-batch-result-list li').count(), data.length);
    const openedResult = await page.locator('.admin-batch-result-dialog').elementHandle();
    const rechecked = page.waitForResponse('**/api/v1/admin/auth/me');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await rechecked;
    assert.equal(await openedResult.evaluate((el) => el.isConnected && el.open), true);
    assert.equal(received, 1);
  });
});

test('네 결과와 안전한 사유 및 상세 링크를 표시하고 재조회, 필터와 조회 실패 뒤에도 유지한다', async () => {
  await withPage(async (page, data) => {
    await page.route(batchPath, (route) => route.fulfill({ json: responseFor(route.request(), ['SUCCESS', 'CONFLICT', 'FAILED', 'UNKNOWN']) }));
    await open(page);
    await page.locator('input[name="confirmYouthRelevance"]').check();
    await page.getByRole('button', { name: '승인 확정' }).click();
    await showResults(page);
    const panel = page.locator('.admin-batch-result-dialog');
    assert.deepEqual(await panel.locator('.admin-batch-count').allTextContents(), ['성공 1건', '충돌 1건', '실패 1건', '확인 필요 1건']);
    assert.deepEqual(await panel.locator('li strong').allTextContents(), data.map((item) => item.title));
    assert.deepEqual(await panel.locator('li .admin-badge').allTextContents(), ['성공', '충돌', '실패', '확인 필요']);
    assert.equal((await panel.textContent()).includes('SQL 비밀 원문'), false);
    assert.deepEqual(await panel.locator('li a').evaluateAll((links) => links.map((link) => link.getAttribute('href'))), data.map((item) => `/admin/reviews/${item.id}`));
    await page.locator('.admin-review-summary').waitFor();
    assert.equal(await page.getByRole('button', { name: '닫기', exact: true }).evaluate((el) => el === document.activeElement), true);
    for (let index = 0; index < 8; index++) {
      await page.keyboard.press('Tab');
      assert.equal(await page.evaluate(() => document.querySelector('.admin-batch-result-dialog').contains(document.activeElement)), true);
    }
    await page.keyboard.press('Escape');
    await panel.waitFor({ state: 'detached' });
    assert.equal(await page.getByRole('button', { name: '결과 보기', exact: true }).evaluate((el) => el === document.activeElement), true);
    await page.screenshot({ path: '/tmp/mvp3-result-modal-summary.png' });
    await page.getByRole('button', { name: '새로고침', exact: true }).click();
    await page.locator('.admin-review-summary').waitFor();
    await page.getByLabel('유형', { exact: true }).selectOption('CHANGED');
    await page.locator('.admin-review-summary').waitFor();
    await page.route(listPath, (route) => route.fulfill({ status: 503, json: {} }));
    await page.getByRole('button', { name: '새로고침', exact: true }).click();
    await page.getByRole('heading', { name: '목록을 불러오지 못했습니다' }).waitFor();
    await showResults(page);
    assert.equal(await panel.locator('li').count(), 4);
    await page.getByRole('button', { name: '닫기', exact: true }).click();
    await showResults(page);
    assert.equal(await panel.locator('li').count(), 4);
  });
});

test('처리 뒤 갱신된 현재 목록의 후보와 최신 해시만 다시 선택해 별도 확인 후 제출한다', async () => {
  await withPage(async (page, data, posts) => {
    await open(page);
    // 첫 요청 뒤에는 수집으로 새로 생성된 후보 한 건과 새 해시만 목록에 제공
    const latest = { ...data.at(-1), id: '00000000-0000-4000-8000-000000000999',
      title: '새로 수집된 검수 후보', contentHash: 'c'.repeat(64), baseContentHash: 'd'.repeat(64) };
    await page.route(listPath, (route) => route.fulfill({ json: { items: [latest],
      pagination: { page: 1, limit: 20, total: 1, totalPages: 1 } } }));
    await page.locator('input[name="confirmYouthRelevance"]').check();
    await page.getByRole('button', { name: '승인 확정' }).click();
    await page.locator('.admin-batch-result').waitFor();
    await page.waitForFunction(() => document.querySelectorAll('.admin-review-row').length === 1);
    assert.equal(await page.locator('.admin-review-select input:checked').count(), 0);
    assert.equal(await page.getByRole('button', { name: '선택 승인', exact: true }).isDisabled(), true);
    await open(page);
    await page.getByRole('heading', { name: '선택 1건 승인 확인', exact: true }).waitFor();
    await page.locator('input[name="confirmYouthRelevance"]').check();
    await page.getByRole('button', { name: '승인 확정' }).click();
    await showResults(page);
    await page.waitForFunction(() => document.querySelectorAll('.admin-batch-result-list li').length === 1);
    assert.equal(posts.length, 2);
    assert.equal(posts[1].confirmYouthRelevance, true);
    assert.deepEqual(posts[1].items, [{ id: latest.id, contentHash: latest.contentHash, baseContentHash: latest.baseContentHash }]);
  });
});

for (const failure of ['network', '500', 'invalid', 'summary']) {
  test(`일괄 응답 ${failure}은 확인 필요로 보존하고 POST를 반복하지 않는다`, async () => {
    await withPage(async (page, data) => {
      await installClock(page);
      let calls = 0;
      const queries = [];
      await page.route(statusPath, (route) => { queries.push(route.request().postDataJSON()); return route.fulfill({ json: statusFor(route.request()) }); });
      await page.route(batchPath, (route) => {
        calls++;
        const json = responseFor(route.request());
        if (failure === 'summary') json.summary.success = 0;
        return failure === 'network' ? route.abort('failed') : route.fulfill({ status: failure === '500' ? 500 : 200,
          json: failure === 'invalid' ? {} : json });
      });
      await open(page);
      await page.locator('input[name="confirmYouthRelevance"]').check();
      await page.getByRole('button', { name: '승인 확정' }).click();
      await page.locator('.admin-batch-result').waitFor();
      await showResults(page);
      await nextStatus(page);
      assert.deepEqual(queries, [{ ids: data.map(({ id }) => id) }]);
      assert.equal(await page.getByText('현재 DB 상태: 아직 대기', { exact: true }).count(), data.length);
      assert.deepEqual(await page.locator('.admin-batch-result-list .admin-badge').allTextContents(), data.map(() => '확인 필요'));
      await page.getByRole('button', { name: '닫기', exact: true }).click();
      await page.getByRole('button', { name: '새로고침', exact: true }).click();
      await page.locator('.admin-review-summary').waitFor();
      assert.equal(calls, 1);
    });
  });
}

test('브라우저는 30초까지 기다리고 시간 초과 후 확인 필요로 보존한다', async () => {
  await withPage(async (page) => {
    await installClock(page);
    let release, calls = 0;
    const held = new Promise((resolve) => { release = resolve; });
    await page.route(batchPath, async (route) => { calls++; await held; await route.fulfill({ json: responseFor(route.request()) }).catch(() => {}); });
    await open(page);
    await page.locator('input[name="confirmYouthRelevance"]').check();
    await page.getByRole('button', { name: '승인 확정' }).click();
    try {
      await page.clock.runFor(29900);
      assert.equal(await page.getByRole('dialog').count(), 1);
      assert.equal(await page.locator('.admin-batch-result').count(), 0);
      await page.clock.runFor(200);
      await page.locator('.admin-batch-result').waitFor();
      assert.equal(calls, 1);
      await showResults(page);
      assert.equal(await page.locator('.admin-batch-result-list .is-unknown').count(), 4);
      await nextStatus(page);
      assert.equal(await page.getByText('현재 DB 상태: 아직 대기', { exact: true }).count(), 4);
    } finally { release(); }
  });
});

for (const status of [400, 403, 429]) {
  test(`전체 HTTP ${status} 거부는 결과와 구분하고 재전송 없이 확인 폼을 유지한다`, async () => {
    await withPage(async (page) => {
      let calls = 0;
      let queries = 0;
      await installClock(page);
      await page.route(statusPath, (route) => { queries++; return route.fulfill({ json: statusFor(route.request()) }); });
      await page.route(batchPath, (route) => { calls++; return route.fulfill({ status, headers: { 'Retry-After': '10' }, json: {} }); });
      await open(page);
      await page.locator('input[name="confirmYouthRelevance"]').check();
      await page.getByRole('button', { name: '승인 확정' }).click();
      await page.getByRole('dialog').getByRole('alert').waitFor();
      assert.equal(await page.getByRole('dialog').count(), 1);
      assert.equal(await page.locator('.admin-batch-result').count(), 0);
      if (status === 429) {
        assert.equal(await page.getByRole('button', { name: '승인 확정' }).isDisabled(), true);
        await page.clock.runFor(10100);
        assert.equal(await page.getByRole('button', { name: '승인 확정' }).isEnabled(), true);
      }
      assert.equal(calls, 1);
      await page.clock.runFor(5000);
      assert.equal(queries, 0);
      await page.getByRole('button', { name: '취소', exact: true }).click();
    });
  });
}

test('일괄 API의 401 응답 확인 시 처리 폼과 결과 및 탐색 조건을 제거한다', async () => {
  await withPage(async (page) => {
    await open(page);
    await page.locator('input[name="confirmYouthRelevance"]').check();
    await page.getByRole('button', { name: '승인 확정' }).click();
    await page.locator('.admin-batch-result').waitFor();
    await page.locator('.admin-review-summary').waitFor();
    await page.route(batchPath, (route) => route.fulfill({ status: 401, json: {} }));
    // 로그인으로 이동할 때 실제 쿠키를 가진 테스트가 자동 복귀하지 않도록 인증 만료도 재현
    await page.route('**/api/v1/admin/auth/me', (route) => route.fulfill({ status: 401, json: {} }));
    await open(page);
    await page.locator('input[name="confirmYouthRelevance"]').check();
    await page.getByRole('button', { name: '승인 확정' }).click();
    await page.waitForURL('**/admin/login');
    assert.equal(await page.locator('.admin-batch-result, dialog').count(), 0);
    assert.equal(await page.evaluate(() => sessionStorage.getItem('youth-kkultong:admin:review-list:v1')), null);
  });
});

test('100건 선택과 좁은 화면 모달 및 긴 제목 결과에 가로 넘침이 없다', async () => {
  await withPage(async (page, data, posts) => {
    await page.setViewportSize({ width: 390, height: 844 });
    data[0].title = '긴 정책 제목과 줄바꿈없는문자'.repeat(30);
    const response = page.waitForResponse(listPath);
    await page.getByLabel('표시 개수', { exact: true }).selectOption('100');
    await response; await page.locator('.admin-review-summary').waitFor();
    await open(page, '거절');
    await page.getByLabel('공통 거절 사유', { exact: false }).fill('공통 사유');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.equal(await page.getByRole('dialog').evaluate((el) => el.scrollWidth <= el.clientWidth), true);
    await page.screenshot({ path: '/tmp/mvp3-step14-mobile-modal.png' });
    await page.getByRole('button', { name: '거절 확정' }).click();
    await page.locator('.admin-batch-result').waitFor();
    assert.equal(Object.hasOwn(posts[0], 'confirmYouthRelevance'), false);
    assert.equal(posts[0].items.length, data.length);
    assert.equal(await page.locator('.admin-batch-result-list').count(), 0);
    await page.screenshot({ path: '/tmp/mvp3-result-modal-mobile-summary.png' });
    await showResults(page);
    assert.equal(await page.locator('.admin-batch-result-list li').count(), 100);
    assert.equal(await page.getByRole('dialog').evaluate((el) => el.scrollHeight > el.clientHeight), true);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.screenshot({ path: '/tmp/mvp3-step14-mobile-result.png' });
  }, 100);
});

for (const outcome of ['FAILED', 'UNKNOWN']) {
  test(`전체 ${outcome} 결과도 페이지 요약만 표시하고 모달에서 전체 내역을 확인한다`, async () => {
    await withPage(async (page, data) => {
      await page.route(batchPath, (route) => route.fulfill({ json: responseFor(route.request(), data.map(() => outcome)) }));
      await open(page);
      await page.locator('input[name="confirmYouthRelevance"]').check();
      await page.getByRole('button', { name: '승인 확정' }).click();
      await showResults(page);
      assert.deepEqual(await page.locator('.admin-batch-result-list .admin-badge').allTextContents(), data.map(() => outcome === 'FAILED' ? '실패' : '확인 필요'));
      const opened = page.waitForEvent('popup');
      await page.locator('.admin-batch-result-list a').first().click();
      const detail = await opened;
      await detail.waitForURL(`**/admin/reviews/${data[0].id}`);
      assert.equal(new URL(page.url()).pathname, '/admin/reviews');
      assert.equal(await page.locator('.admin-batch-result-dialog').count(), 1);
      assert.equal(await detail.evaluate(() => window.opener === null), true);
      await detail.close();
    });
  });
}

test('작업 버튼의 아이콘과 대비 색상 및 결과 상태 배지를 표시한다', async () => {
  await withPage(async (page) => {
    const approve = page.getByRole('button', { name: '선택 승인', exact: true });
    const reject = page.getByRole('button', { name: '선택 거절', exact: true });
    for (const button of [approve, reject]) assert.equal(await button.locator('svg[aria-hidden="true"]').count(), 1);
    await page.getByRole('checkbox', { name: '현재 페이지 전체 선택', exact: true }).check();
    assert.notEqual(await approve.evaluate((el) => getComputedStyle(el).backgroundColor), await reject.evaluate((el) => getComputedStyle(el).backgroundColor));
    assert.equal(await reject.evaluate((el) => getComputedStyle(el).backgroundColor), 'rgb(185, 28, 28)');
    assert.equal(await reject.evaluate((el) => getComputedStyle(el).color), 'rgb(255, 255, 255)');
    await approve.click();
    await page.locator('input[name="confirmYouthRelevance"]').check();
    await page.getByRole('button', { name: '승인 확정' }).click();
    const view = page.getByRole('button', { name: '결과 보기', exact: true });
    await view.waitFor();
    assert.equal(await view.locator('svg[aria-hidden="true"]').count(), 1);
    assert.notEqual(await view.evaluate((el) => getComputedStyle(el).backgroundColor), 'rgb(255, 255, 255)');
    const badges = page.locator('.admin-batch-result .admin-batch-count');
    assert.equal(await badges.count(), 4);
    const colors = await badges.evaluateAll((elements) => elements.map((el) => getComputedStyle(el).color));
    assert.equal(new Set(colors).size, 4);
    await page.screenshot({ path: '/tmp/mvp3-result-style-desktop.png' });
  });
});

test('UNKNOWN만 자동 조회하고 승인 관측 뒤에도 원래 성공 집계를 바꾸지 않는다 (Step 15, T3-25)', async () => {
  await withPage(async (page, data) => {
    await installClock(page);
    let writes = 0;
    const queries = [];
    await page.route(batchPath, (route) => { writes++; return route.fulfill({ json: responseFor(route.request(), ['SUCCESS', 'CONFLICT', 'FAILED', 'UNKNOWN']) }); });
    await page.route(statusPath, (route) => { queries.push(route.request().postDataJSON()); return route.fulfill({ json: statusFor(route.request(), ['APPROVED']) }); });
    await open(page);
    await page.locator('input[name="confirmYouthRelevance"]').check();
    await page.getByRole('button', { name: '승인 확정' }).click();
    await showResults(page);
    await page.clock.runFor(2900);
    assert.equal(queries.length, 0);
    await nextStatus(page, 200);
    assert.deepEqual(queries, [{ ids: [data[3].id] }]);
    await page.getByText('현재 DB 상태: 승인 상태 확인', { exact: true }).waitFor();
    assert.deepEqual(await page.locator('.admin-batch-result-list .admin-badge').allTextContents(), ['성공', '충돌', '실패', '확인 필요']);
    assert.deepEqual(await page.locator('.admin-batch-result-dialog .admin-batch-count').allTextContents(), ['성공 1건', '충돌 1건', '실패 1건', '확인 필요 1건']);
    assert.equal(await page.getByText('처리자: <script>다른 관리자</script>', { exact: true }).count(), 1);
    assert.equal(await page.locator('.admin-batch-observation script').count(), 0);
    await page.clock.runFor(65000);
    assert.equal(queries.length, 1);
    assert.equal(writes, 1);
  });
});

test('승인, 거절, 대체, 아직 대기와 없는 후보를 구분하고 미확정 후보만 다음 자동 조회에 포함한다 (Step 15)', async () => {
  await withPage(async (page, data) => {
    await installClock(page);
    const queries = [];
    await page.route(batchPath, (route) => route.fulfill({ json: responseFor(route.request(), data.map(() => 'UNKNOWN')) }));
    await page.route(statusPath, (route) => {
      queries.push(route.request().postDataJSON().ids);
      return route.fulfill({ json: statusFor(route.request(), queries.length === 1
        ? ['APPROVED', 'REJECTED', 'SUPERSEDED', 'PENDING', 'MISSING'] : ['APPROVED', 'REJECTED']) });
    });
    await open(page, '거절');
    await page.getByLabel('공통 거절 사유', { exact: false }).fill('원래 요청의 사유');
    await page.getByRole('button', { name: '거절 확정' }).click();
    await showResults(page);
    await nextStatus(page);
    assert.deepEqual(await page.locator('.admin-batch-observation b').allTextContents(),
      ['승인 상태 확인', '거절 상태 확인', '대체됨', '아직 대기', '조회 불가'].map((label) => `현재 DB 상태: ${label}`));
    await page.getByText('대체 사유: 원본 변경', { exact: true }).waitFor();
    await page.getByText('거절 사유: <script>거절 사유</script>\n다음 줄', { exact: true }).waitFor();
    assert.equal(await page.locator('.admin-batch-observation script').count(), 0);
    await nextStatus(page);
    assert.deepEqual(queries, [data.map(({ id }) => id), data.slice(3).map(({ id }) => id)]);
    await page.clock.runFor(10000);
    assert.equal(queries.length, 2);
  }, 5);
});

test('자동 조회 20회 뒤 멈추고 수동 재조회만 계속하며 확인 필요 집계를 유지한다 (Step 15)', async () => {
  await withPage(async (page, data) => {
    await installClock(page);
    let queries = 0, writes = 0;
    await page.route(batchPath, (route) => { writes++; return route.abort('failed'); });
    await page.route(statusPath, (route) => { queries++; return route.fulfill({ json: statusFor(route.request(), queries > 20 ? data.map(() => 'APPROVED') : []) }); });
    await open(page);
    await page.locator('input[name="confirmYouthRelevance"]').check();
    await page.getByRole('button', { name: '승인 확정' }).click();
    await page.locator('.admin-batch-result').waitFor();
    for (let index = 0; index < 20; index++) await nextStatus(page);
    await page.getByText('자동 조회 20회를 마쳤습니다.', { exact: false }).waitFor();
    await page.clock.runFor(120000);
    assert.equal(queries, 20);
    const checked = page.waitForResponse(statusPath);
    await page.getByRole('button', { name: '상태 다시 조회', exact: true }).click();
    await checked;
    await page.getByText('확인 필요 항목의 현재 종료 상태를 확인했습니다.', { exact: true }).waitFor();
    await showResults(page);
    assert.equal(await page.getByText('현재 DB 상태: 승인 상태 확인', { exact: true }).count(), 4);
    assert.equal(await page.locator('.admin-batch-result-list .is-unknown').count(), 4);
    assert.equal(queries, 21);
    assert.equal(writes, 1);
  });
});

for (const failure of ['network', '500', 'invalid', 'order', 'timestamp', 'field', '403']) {
  test(`상태 조회 ${failure} 실패 시 마지막 대기 관측값과 시각을 보존한다 (Step 15)`, async () => {
    await withPage(async (page, data) => {
      await installClock(page);
      let queries = 0;
      await page.route(batchPath, (route) => route.fulfill({ json: responseFor(route.request(), data.map(() => 'UNKNOWN')) }));
      await page.route(statusPath, (route) => {
        queries++;
        const json = statusFor(route.request(), queries === 1 ? [] : data.map(() => 'APPROVED'));
        if (queries === 1) return route.fulfill({ json });
        if (failure === 'order') json.items.reverse();
        if (failure === 'timestamp') json.checkedAt = 'bad';
        if (failure === 'field') delete json.items[0].reviewedBy;
        return failure === 'network' ? route.abort('failed') : route.fulfill({ status: failure === '500' ? 500 : failure === '403' ? 403 : 200, json: failure === 'invalid' ? {} : json });
      });
      await open(page);
      await page.locator('input[name="confirmYouthRelevance"]').check();
      await page.getByRole('button', { name: '승인 확정' }).click();
      await showResults(page);
      await nextStatus(page);
      const previous = await page.locator('.admin-batch-observation').allTextContents();
      const button = page.getByRole('dialog').getByRole('button', { name: '상태 다시 조회', exact: true });
      await button.click();
      await page.getByRole('dialog').getByRole('alert').waitFor();
      assert.deepEqual(await page.locator('.admin-batch-observation').allTextContents(), previous);
      assert.equal(queries, 2);
      if (!['network', '500'].includes(failure)) {
        await page.clock.runFor(65000);
        assert.equal(queries, 2);
        await page.getByRole('dialog').getByText('자동 조회를 중단했습니다.', { exact: false }).waitFor();
      }
      await page.unroute(statusPath);
      await page.route(statusPath, (route) => route.fulfill({ json: statusFor(route.request(), data.map(() => 'REJECTED')) }));
      await button.click();
      await page.getByText('현재 DB 상태: 거절 상태 확인', { exact: true }).first().waitFor();
      assert.equal(await page.getByRole('dialog').getByRole('alert').count(), 0);
    });
  });
}

for (const format of ['seconds', 'date']) {
  test(`429의 ${format} Retry-After 동안 수동과 자동 조회를 모두 대기한다 (Step 15)`, async () => {
    await withPage(async (page, data) => {
      await installClock(page);
      let queries = 0;
      await page.route(batchPath, (route) => route.abort('failed'));
      await page.route(statusPath, async (route) => {
        queries++;
        const header = format === 'seconds' ? '10' : new Date(await page.evaluate(() => Date.now()) + 10000).toUTCString();
        return queries === 1 ? route.fulfill({ status: 429, headers: { 'Retry-After': header }, json: {} })
          : route.fulfill({ json: statusFor(route.request(), data.map(() => 'APPROVED')) });
      });
      await open(page);
      await page.locator('input[name="confirmYouthRelevance"]').check();
      await page.getByRole('button', { name: '승인 확정' }).click();
      await page.locator('.admin-batch-result').waitFor();
      await page.clock.runFor(3100);
      await page.locator('.admin-batch-status-controls').getByRole('alert').waitFor();
      const button = page.getByRole('button', { name: '상태 다시 조회', exact: true });
      assert.equal(await button.isDisabled(), true);
      await page.clock.runFor(8800);
      assert.equal(queries, 1);
      assert.equal(await button.isDisabled(), true);
      await nextStatus(page, 1500);
      assert.equal(queries, 2);
    });
  });
}

test('조회 중 수동 중복과 탭 복귀는 조회 및 처리 POST를 추가하지 않고 열린 모달을 유지한다 (Step 15, T3-25)', async () => {
  await withPage(async (page, data) => {
    await installClock(page);
    let release, queries = 0, writes = 0;
    const held = new Promise((resolve) => { release = resolve; });
    await page.route(batchPath, (route) => { writes++; return route.abort('failed'); });
    await page.route(statusPath, async (route) => { queries++; await held; await route.fulfill({ json: statusFor(route.request(), data.map(() => 'APPROVED')) }).catch(() => {}); });
    await open(page);
    await page.locator('input[name="confirmYouthRelevance"]').check();
    await page.getByRole('button', { name: '승인 확정' }).click();
    await showResults(page);
    const dialog = await page.getByRole('dialog').elementHandle();
    await page.getByRole('dialog').getByRole('button', { name: '상태 다시 조회', exact: true }).evaluate((button) => { button.click(); button.click(); });
    await page.getByRole('dialog').getByText('현재 DB 상태를 조회하고 있습니다.', { exact: true }).waitFor();
    try {
      await page.route('**/api/v1/admin/auth/me', (route) => route.fulfill({ status: 503, json: {} }));
      await page.evaluate(() => { window.dispatchEvent(new Event('focus')); document.dispatchEvent(new Event('visibilitychange')); });
      await page.clock.runFor(500);
      await page.locator('.admin-auth-notice').waitFor();
      await page.clock.runFor(10000);
      assert.equal(await dialog.evaluate((el) => el.isConnected && el.open), true);
      assert.equal(queries, 1);
      assert.equal(writes, 1);
      assert.equal(await page.getByRole('dialog').getByRole('button', { name: '상태 다시 조회', exact: true }).isDisabled(), true);
    } finally { release(); }
    await page.getByText('현재 DB 상태: 승인 상태 확인', { exact: true }).first().waitFor();
    assert.equal(await dialog.evaluate((el) => el.isConnected && el.open), true);
    assert.equal(await page.getByRole('button', { name: '닫기', exact: true }).evaluate((el) => el === document.activeElement), true);
    await page.screenshot({ path: '/tmp/mvp3-step15-observation.png' });
  });
});

test('첫 조회 실패는 조회 불가로 표시하고 30초 무응답 뒤에도 자동 쓰기를 반복하지 않는다 (Step 15)', async () => {
  await withPage(async (page) => {
    await installClock(page);
    let release, queries = 0, writes = 0;
    const held = new Promise((resolve) => { release = resolve; });
    await page.route(batchPath, (route) => { writes++; return route.abort('failed'); });
    await page.route(statusPath, async (route) => { queries++; await held; await route.fulfill({ json: statusFor(route.request()) }).catch(() => {}); });
    await open(page);
    await page.locator('input[name="confirmYouthRelevance"]').check();
    await page.getByRole('button', { name: '승인 확정' }).click();
    await showResults(page);
    await page.clock.runFor(3100);
    await page.getByRole('dialog').getByText('현재 DB 상태를 조회하고 있습니다.', { exact: true }).waitFor();
    try {
      await page.clock.runFor(29800);
      assert.equal(await page.getByRole('dialog').getByRole('alert').count(), 0);
      assert.equal(queries, 1);
      await page.clock.runFor(200);
      await page.getByRole('dialog').getByRole('alert').waitFor();
      assert.equal(await page.getByText('현재 DB 상태: 조회 불가', { exact: true }).count(), 4);
      assert.equal(await page.locator('.admin-batch-observation time').count(), 0);
      assert.equal(writes, 1);
    } finally { release(); }
  });
});

test('상태 조회 401은 인증 만료로 이동하고 결과 메모리와 자동 조회를 제거한다 (Step 15)', async () => {
  await withPage(async (page) => {
    await installClock(page);
    let queries = 0;
    await page.route(batchPath, (route) => route.abort('failed'));
    await open(page);
    await page.locator('input[name="confirmYouthRelevance"]').check();
    await page.getByRole('button', { name: '승인 확정' }).click();
    await showResults(page);
    await page.route('**/api/v1/admin/auth/me', (route) => route.fulfill({ status: 401, json: {} }));
    await page.route(statusPath, (route) => { queries++; return route.fulfill({ status: 401, json: {} }); });
    await page.clock.runFor(3100);
    await page.waitForURL('**/admin/login');
    assert.equal(await page.locator('.admin-batch-result, dialog').count(), 0);
    assert.equal(await page.evaluate(() => sessionStorage.getItem('youth-kkultong:admin:review-list:v1')), null);
    await page.clock.runFor(65000);
    assert.equal(queries, 1);
  });
});

test('새 처리 결과가 생기면 이전 조회를 취소하고 늦은 관측값으로 덮어쓰지 않는다 (Step 15)', async () => {
  await withPage(async (page, data) => {
    await installClock(page);
    let release, queries = 0, writes = 0;
    const held = new Promise((resolve) => { release = resolve; });
    await page.route(batchPath, (route) => { writes++; return route.fulfill({ json: responseFor(route.request(), data.map(() => writes === 1 ? 'UNKNOWN' : 'SUCCESS')) }); });
    await page.route(statusPath, async (route) => { queries++; await held; await route.fulfill({ json: statusFor(route.request(), data.map(() => 'REJECTED')) }).catch(() => {}); });
    await open(page);
    await page.locator('input[name="confirmYouthRelevance"]').check();
    await page.getByRole('button', { name: '승인 확정' }).click();
    await page.locator('.admin-batch-result').waitFor();
    await page.clock.runFor(3100);
    await page.getByText('현재 DB 상태를 조회하고 있습니다.', { exact: true }).waitFor();
    try {
      await page.locator('.admin-review-summary').waitFor();
      await open(page);
      await page.locator('input[name="confirmYouthRelevance"]').check();
      await page.getByRole('button', { name: '승인 확정' }).click();
      await page.waitForFunction(() => document.querySelector('.admin-batch-count.is-success')?.textContent === '성공 4건');
    } finally { release(); }
    await showResults(page);
    await page.clock.runFor(65000);
    assert.equal(await page.locator('.admin-batch-observation, .admin-batch-status-controls').count(), 0);
    assert.equal(await page.locator('.admin-batch-result-list .is-success').count(), 4);
    assert.equal(writes, 2);
    assert.equal(queries, 1);
  });
});

test('100건의 긴 거절 관측값도 모바일 모달 안에서 줄바꿈하고 초점과 원래 집계를 유지한다 (Step 15)', async () => {
  await withPage(async (page, data) => {
    await installClock(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByLabel('표시 개수', { exact: true }).selectOption('100');
    await page.waitForFunction(() => document.querySelectorAll('.admin-review-row').length === 100);
    await page.route(batchPath, (route) => route.fulfill({ json: responseFor(route.request(), data.map(() => 'UNKNOWN')) }));
    await page.route(statusPath, (route) => {
      const json = statusFor(route.request(), data.map(() => 'REJECTED'));
      for (const item of json.items) item.rejectionReason = '긴사유'.repeat(333) + '\n다음 줄';
      return route.fulfill({ json });
    });
    await open(page);
    await page.locator('input[name="confirmYouthRelevance"]').check();
    await page.getByRole('button', { name: '승인 확정' }).click();
    await showResults(page);
    await nextStatus(page);
    assert.equal(await page.getByText('현재 DB 상태: 거절 상태 확인', { exact: true }).count(), 100);
    assert.equal(await page.locator('.admin-batch-result-list .is-unknown').count(), 100);
    assert.equal(await page.getByRole('button', { name: '닫기', exact: true }).evaluate((el) => el === document.activeElement), true);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.equal(await page.getByRole('dialog').evaluate((el) => el.scrollWidth <= el.clientWidth && el.scrollHeight > el.clientHeight), true);
    await page.screenshot({ path: '/tmp/mvp3-step15-mobile.png' });
  }, 100);
});
