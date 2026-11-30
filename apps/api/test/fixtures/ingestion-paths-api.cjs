const { createApplication } = require('../../dist/main');
const { SchedulerRegistry } = require('@nestjs/schedule');
const { CronTime } = require('cron');

/** 실제 HTTP 부팅과 예약 등록을 실행하고 검증 중인 예약 시각만 한 번 앞당김 */
async function main() {
  const app = await createApplication();
  await app.listen(Number(process.env.STEP31_API_PORT), '127.0.0.1');
  const job = app.get(SchedulerRegistry).getCronJob('policy-daily-import');
  process.on('message', (message) => {
    if (message === 'CRON') {
      // 콜백 직접 호출 없이 등록된 타이머가 한 번 실행되도록 예약
      job.setTime(new CronTime(new Date(Date.now() + 150), 'Asia/Seoul'));
      job.start();
    }
  });
  process.send?.({ event: 'READY', cron: job.cronTime.source, timeZone: job.cronTime.timeZone });
}
void main().catch(() => { process.stderr.write('Step 31 HTTP 시작 실패\n'); process.exit(1); });
