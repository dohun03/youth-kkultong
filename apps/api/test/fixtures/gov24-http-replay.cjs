// 제품의 정부24 요청만 로컬 재생 서버에 전달하고 실제 HTTP 본문·타임아웃 처리를 사용.
const origin = process.env.GOV24_REPLAY_ORIGIN;
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin ?? '')) throw new Error('격리 재생 서버가 필요합니다.');
const fetchHttp = globalThis.fetch;
globalThis.fetch = (input, options) => {
  const url = new URL(input);
  if (url.origin === 'https://api.odcloud.kr') {
    return fetchHttp(new URL(url.pathname + url.search, origin), options);
  }
  return fetchHttp(input, options);
};

// CLI의 실제 파일 기록을 테스트 실행별 임시 경로에 보관.
if (process.env.GOV24_REPLAY_LOG_DIR) {
  const { IngestionLogService } = require('../../dist/modules/ingestion/services/ingestion-log.service');
  const write = IngestionLogService.prototype.write;
  IngestionLogService.prototype.write = function (...args) {
    this.directory = process.env.GOV24_REPLAY_LOG_DIR;
    return write.apply(this, args);
  };
}
