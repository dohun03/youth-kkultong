import type { IngestionRunView } from '@youth-kkultong/shared';
import { commitLabels, failureMessage, IngestionIcon, IngestionTime, stageLabels, statusLabels, triggerLabels } from './ingestion-display';

/** 실행 종료 결과와 원자적으로 저장된 DB 반영 증거를 각각 표시 */
export function IngestionRunDetail({ run }: { run: IngestionRunView }) {
  const active = run.status === 'ACCEPTED' || run.status === 'RUNNING';
  // 네 정책 판정만 합산해 검수 생성과 공개 조회수 갱신의 중복 합산을 방지
  const total = run.result === null ? null : Object.values(run.result.counts).reduce((sum, count) => sum + count, 0);
  return <>
    <dl className="ingestion-outcomes">
      <div><dt>실행 결과</dt><dd><span className={`ingestion-status-badge ingestion-${run.status.toLowerCase()}`}><IngestionIcon name={active ? 'activity' : run.status === 'SUCCESS' ? 'success' : 'warning'} />{statusLabels[run.status]}</span></dd></div>
      <div><dt>DB 반영 여부</dt><dd><span className={`ingestion-status-badge ingestion-${run.commitOutcome.toLowerCase()}`}><IngestionIcon name={run.commitOutcome === 'COMMITTED' ? 'success' : active ? 'clock' : 'warning'} />{active && run.commitOutcome === 'UNKNOWN' ? 'DB 반영 확인 중' : active && run.commitOutcome === 'NOT_COMMITTED' ? 'DB 반영 대기' : commitLabels[run.commitOutcome]}</span></dd></div>
    </dl>
    <section className={run.failures.length ? 'ingestion-failure-panel' : 'ingestion-no-failures'} aria-label="실패 원인"><h4><IngestionIcon name={run.failures.length ? 'warning' : 'success'} />실패 원인</h4>
    {run.failures.length === 0 ? <p className="ingestion-empty">{run.status === 'ACCEPTED' || run.status === 'RUNNING' ? '현재까지 기록된 실패 없음' : '기록된 실패 없음'}</p>
      : <ul className="ingestion-failures">{run.failures.map((failure, index) => <li key={index}>
        <strong>{stageLabels[failure.stage]}</strong><p>{failureMessage(failure)}</p>
        {(failure.pageNum !== undefined || failure.attempts !== undefined || failure.httpStatus !== undefined) && <p className="admin-description">
          {failure.pageNum !== undefined && <span>페이지 {failure.pageNum} </span>}
          {failure.attempts !== undefined && <span>시도 {failure.attempts}회 </span>}
          {failure.httpStatus !== undefined && <span>HTTP 상태 {failure.httpStatus}</span>}
        </p>}
      </li>)}</ul>}
    </section>
    <dl className="ingestion-facts">
      <div className="ingestion-wide"><dt>실행 ID</dt><dd className="ingestion-id">{run.id}</dd></div>
      <div><dt>실행 방식</dt><dd>{triggerLabels[run.trigger]}</dd></div>
      <div><dt>마지막 확인 단계</dt><dd>{stageLabels[run.stage]}</dd></div>
      <div><dt>접수 시각</dt><dd><IngestionTime value={run.acceptedAt} /></dd></div>
      <div><dt>시작 시각</dt><dd><IngestionTime value={run.startedAt} empty="시작 기록 없음" /></dd></div>
      <div><dt>수집 시각</dt><dd><IngestionTime value={run.collectedAt} empty="확정된 수집 시각 없음" /></dd></div>
      <div><dt>종료 시각</dt><dd><IngestionTime value={run.finishedAt} empty={run.status === 'INTERRUPTED' ? '실제 종료 시각 확인 불가' : '종료 기록 없음'} /></dd></div>
    </dl>
    {run.status === 'INTERRUPTED' && <p className="ingestion-warning">실행 종료 결과 확인 불가. DB 반영 여부와 확정 건수는 별도로 확인해 주세요.</p>}
    {run.status === 'FAILED' && run.commitOutcome === 'COMMITTED'
      && <p className="ingestion-warning">정책은 DB에 반영되었으나 실행 마무리에 실패했습니다. 상단의 실패 단계와 원인을 확인해 주세요.</p>}
    <div className="ingestion-total-heading"><h4>확정 집계</h4><div><span title="신규, 변경, 동일, 누락의 합계">총 집계 건수</span><strong>{total === null ? (active ? '집계 대기 중' : '건수 확인 불가') : `${total.toLocaleString('ko-KR')}건`}</strong></div></div>
    {run.result === null ? <p className={active ? 'ingestion-pending' : 'ingestion-unverified'}>{active ? '수집이 끝나면 확정 집계를 표시합니다.' : '건수 확인 불가'}</p> : <dl className="ingestion-counts">
      {[
        ['신규', run.result.counts.NEW], ['변경', run.result.counts.CHANGED], ['동일', run.result.counts.UNCHANGED], ['누락', run.result.counts.MISSING],
        ['검수 생성', run.result.reviewCreatedCount], ['검수 대체', run.result.reviewSupersededCount], ['공개 조회수 갱신', run.result.publicViewUpdatedCount],
      ].map(([label, count]) => <div key={label} className={Number(count) >= 100000 ? 'ingestion-long-count' : undefined}><dt>{label}</dt><dd><strong>{Number(count).toLocaleString('ko-KR')}</strong><span>건</span></dd></div>)}
    </dl>}

  </>;
}
