// 빌드된 실제 HTTP/CLI의 경계에서만 대기와 외부 응답을 제어하는 통합 검증 준비.
// 업무 서비스, 잠금, DB 저장, 종료 기록은 원래 구현을 그대로 실행.
const { loadEnvironment } = require('../../dist/common/environment');
const environment = loadEnvironment();
if (!/^\/mvp3_step31_[a-f0-9]{32}$/.test(new URL(environment.DATABASE_URL).pathname)) {
  throw new Error('Step 31에서 직접 생성한 격리 DB가 필요합니다.');
}
const mode = process.env.STEP31_MODE;
const { IngestionLogService } = require('../../dist/modules/ingestion/services/ingestion-log.service');
const write = IngestionLogService.prototype.write;
let paused = false;
let resume;
const gate = new Promise((resolve) => { resume = resolve; });
process.on('message', (message) => { if (message === 'RESUME') resume(); });
process.channel?.unref();

/** 지정된 경계에 한 번만 멈추고 실제 도달 사실을 부모에 알림 */
async function pause(boundary) {
  if (mode !== boundary || paused) return;
  paused = true;
  process.send?.({ event: 'PAUSED', boundary });
  await gate;
}
IngestionLogService.prototype.write = async function (entry, ...args) {
  this.directory = process.env.STEP31_LOG_DIRECTORY;
  if (entry.event === 'RUN_FINISHED') await pause('FINISH_LOG');
  await write.call(this, entry, ...args);
  process.send?.({ event: 'LOG', entry });
};

const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(String(input));
  const replay = process.env.STEP5_REPLAY_ORIGIN;
  if (replay && ['www.youthcenter.go.kr', 'api.odcloud.kr'].includes(url.hostname)) {
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(replay) || process.env.STEP31_REAL === '1') {
      throw new Error('두 출처의 로컬 검증 서버가 필요합니다.');
    }
    return originalFetch(new URL(url.pathname + url.search, replay), init);
  }
  if (url.hostname !== 'www.youthcenter.go.kr') return originalFetch(input, init);
  process.send?.({ event: 'EXTERNAL_REQUEST' });
  await pause('API');
  if (process.env.STEP31_REAL === '1') return originalFetch(input, init);
  return Response.json({ resultCode: 200, resultMessage: '성공', result: {
    pagging: { totCount: 2, pageNum: 1, pageSize: Number(url.searchParams.get('pageSize')) },
    youthPolicyList: [
      { plcyNo: 'step31-policy-1', plcyNm: '세 경로 통합 검증 정책', inqCnt: '7' },
      { plcyNo: 'step31-policy-2', plcyNm: '재시작 통합 검증 정책', inqCnt: '3' },
    ],
  } });
};

const { IngestionRunRepository } = require('../../dist/modules/ingestion/repositories/ingestion-run.repository');
const accepted = IngestionRunRepository.prototype.createAccepted;
IngestionRunRepository.prototype.createAccepted = async function (...args) {
  const result = await accepted.apply(this, args);
  // DB 접수는 확정됐지만 HTTP 응답은 아직 반환되지 않은 시점
  await pause('ACCEPTANCE_RESPONSE');
  return result;
};
const running = IngestionRunRepository.prototype.markRunning;
IngestionRunRepository.prototype.markRunning = async function (...args) {
  await pause('ACCEPTED');
  return running.apply(this, args);
};
const committed = IngestionRunRepository.prototype.saveCommittedResult;
IngestionRunRepository.prototype.saveCommittedResult = async function (...args) {
  const result = await committed.apply(this, args);
  // 원본, 후보, 실행 증거가 모두 같은 미확정 트랜잭션 안에 있는 시점
  await pause('BEFORE_COMMIT');
  return result;
};
const success = IngestionRunRepository.prototype.markSuccess;
IngestionRunRepository.prototype.markSuccess = async function (...args) {
  // 종료용 행 잠금은 유지되고 원래 수집 세션 잠금은 해제된 시점
  await pause('FINISH_ROW');
  return success.apply(this, args);
};
const { PolicyCollectionWriteService } = require('../../dist/modules/policies/services/collection/policy-collection-write.service');
const save = PolicyCollectionWriteService.prototype.runCollectionTransaction;
PolicyCollectionWriteService.prototype.runCollectionTransaction = async function (...args) {
  const result = await save.apply(this, args);
  await pause('AFTER_COMMIT');
  return result;
};

process.once('beforeExit', () => {
  if (!Object.keys(require.cache).some((path) => path.includes('/@nestjs/schedule/'))) {
    process.send?.({ event: 'SCHEDULE_ABSENT' });
  }
});
