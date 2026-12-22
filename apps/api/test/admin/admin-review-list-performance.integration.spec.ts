import { normalizePolicyTitleV1 } from '../../src/modules/ingestion/normalization/policy-common-v1';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { arch, cpus, platform } from 'node:os';
import type { INestApplication } from '@nestjs/common';
import type { ReviewListResponse, ReviewSort } from '@youth-kkultong/shared';
import type { DataSource } from 'typeorm';
import request from 'supertest';
import { loadEnvironment } from '../../src/common/environment';
import * as database from '../../src/database/data-source';
import { createApplication } from '../../src/main';
import { AdminCookieService } from '../../src/modules/admin/services/admin-cookie.service';
import { Policy } from '../../src/modules/policies/entities/policy.entity';
import { PolicyReview } from '../../src/modules/policies/entities/policy-review.entity';
import { SourcePolicy } from '../../src/modules/policies/entities/source-policy.entity';
import { POLICY_REVIEW_FIELD_IMPORTANCE } from '../../src/modules/policies/rules/reviews/policy-review-importance';
import { createYouthCenterPolicyContentHash as hash } from '../../src/modules/ingestion/sources/youth-center/youth-center-policy.hash';
import { transformYouthCenterPolicy as transform } from '../../src/modules/ingestion/sources/youth-center/youth-center-policy.transform';
import { testAdminValues } from '../helpers/admin';

/** 실제 HTTP와 PostgreSQL에서 5,000건 대기 목록의 지연, 조회 수와 프로세스 메모리 측정 */
describe('검수 목록 5,000건 성능 인수 (T3-13)', () => {
  const schema = `mvp3_step7_${randomUUID().replaceAll('-', '')}`;
  let admin: DataSource;
  let connection: DataSource;
  let app: INestApplication;
  let cookie: string;
  let created = false;

  beforeAll(async () => {
    const environment = loadEnvironment();
    admin = database.createDataSource(environment).setOptions({ entities: [], migrations: [] });
    await admin.initialize();
    await admin.query(`CREATE SCHEMA "${schema}"`);
    created = true;
    connection = database.createDataSource(environment).setOptions({ schema,
      extra: { options: `-c timezone=Asia/Seoul -c search_path=${schema}` } });
    const factory = jest.spyOn(database, 'createDataSource').mockReturnValue(connection);
    try { app = await createApplication({ ...testAdminValues, POLICY_SCHEDULE_ENABLED: 'false' }); }
    finally { factory.mockRestore(); }
    await connection.runMigrations();
    await seedCandidates();
    // 실제 필터와 JOIN의 통계가 준비된 상태에서 동일 장비의 반복 지연을 측정
    for (const table of ['policies', 'source_policies', 'policy_reviews']) await connection.query(`ANALYZE "${schema}".${table}`);
    await app.listen(0, '127.0.0.1');
    cookie = app.get(AdminCookieService).issue().cookie.split(';')[0];
  }, 120000);

  afterAll(async () => {
    try { await app?.close(); } finally {
      try { if (connection?.isInitialized) await connection.destroy(); } finally {
        try { if (created && admin?.isInitialized) await admin.query(`DROP SCHEMA "${schema}" CASCADE`); }
        finally { if (admin?.isInitialized) await admin.destroy(); }
      }
    }
  });

  /** 60개 필드와 긴 본문을 갖춘 네 등급을 1,250건씩 준비하고 FK 및 실제 해시를 유지 */
  async function seedCandidates(): Promise<void> {
    for (let offset = 0; offset < 5000; offset += 100) {
      // 한 묶음만 메모리에 유지해 준비 자료가 측정 중인 메모리를 과도하게 차지하지 않도록 제한
      const rows = Array.from({ length: 100 }, (_, index) => {
        const number = offset + index;
        const group = number % 4;
        const base = { ...Object.fromEntries(Object.keys(POLICY_REVIEW_FIELD_IMPORTANCE).map((key) => [key, ''])),
          plcyNo: `acceptance-${number}`, plcyNm: `청년 인수 정책 ${number}`,
          plcyExplnCn: '정책의 대상과 지원 내용을 설명하는 본문입니다. '.repeat(40),
          plcySprtCn: '청년의 생활과 취업을 지원하는 구체적인 혜택입니다. '.repeat(40),
          plcyAplyMthdCn: '지원 조건을 확인하고 신청 서류를 제출해 주세요. '.repeat(40),
          sbmsnDcmntCn: '신청에 필요한 서류와 증빙 자료를 확인해 주세요. '.repeat(40), inqCnt: '10' };
        const field = ['plcySprtCn', 'plcyExplnCn', 'plcyKywdNm', 'plcySprtCn'][group];
        const target = { ...base, [field]: `${base[field as keyof typeof base] ?? ''} 변경된 내용` };
        return { sourceId: randomUUID(), policyId: randomUUID(), reviewId: randomUUID(), base, target, group };
      });
      await connection.transaction(async (manager) => {
        await manager.getRepository(Policy).save(rows.filter((row) => row.group !== 3).map((row) => ({
          ...transform(row.base), id: row.policyId, rawJson: row.base, contentHash: hash(row.base),
        })), { reload: false });
        await manager.getRepository(SourcePolicy).save(rows.map((row) => ({
          id: row.sourceId, source: 'youthcenter', externalId: row.target.plcyNo, title: row.target.plcyNm, normalizedTitle: normalizePolicyTitleV1(row.target.plcyNm),
          rawJson: row.target, contentHash: hash(row.target), viewCount: 10, missingCount: 0,
        })), { reload: false });
        await manager.getRepository(PolicyReview).save(rows.map((row, index) => ({
          id: row.reviewId, sourcePolicyId: row.sourceId, kind: row.group === 3 ? 'NEW' : 'CHANGED', status: 'PENDING',
          contentHash: hash(row.target), rawSnapshot: row.target,
          basePolicyId: row.group === 3 ? null : row.policyId, baseContentHash: row.group === 3 ? null : hash(row.base),
          baseRawSnapshot: row.group === 3 ? null : row.base,
          createdAt: new Date(Date.UTC(2026, 10, 1) + (offset + index) * 1000),
        })), { reload: false });
      });
    }
  }

  it('세 정렬은 준비 1회 후 순차 20회에서 p95 2초, SELECT 1회와 경량 응답을 만족한다', async () => {
    expect(await connection.getRepository(SourcePolicy).count()).toBe(5000);
    expect(await connection.getRepository(PolicyReview).countBy({ status: 'PENDING' })).toBe(5000);
    const rawSizes = await connection.query(`SELECT min(octet_length(raw_snapshot::text)) AS min,
      max(octet_length(raw_snapshot::text)) AS max, avg(octet_length(raw_snapshot::text))::int AS average
      FROM "${schema}".policy_reviews`);
    const memoryBefore = process.memoryUsage();
    const reports = [];
    const queries = jest.spyOn(connection.logger, 'logQuery');
    try {
      for (const sort of ['IMPORTANCE', 'OLDEST', 'NEWEST'] as ReviewSort[]) {
        const samples = [];
        const memory = [];
        let expectedIds: string[] | undefined;
        for (let index = 0; index <= 20; index++) {
          queries.mockClear();
          // HTTP 인증, 실제 SELECT, 분류, 정렬과 JSON 수신까지의 전체 시간을 측정
          const start = performance.now();
          const response = await request(app.getHttpServer()).get('/api/v1/admin/reviews')
            .query({ sort, limit: 100 }).set('Cookie', cookie).expect(200);
          const elapsedMs = performance.now() - start;
          const body = response.body as ReviewListResponse;
          expect(body.pagination).toEqual({ page: 1, limit: 100, total: 5000, totalPages: 50 });
          expect(body.items).toHaveLength(100);
          expect(queries.mock.calls).toHaveLength(1);
          expect(queries.mock.calls[0][0]).toMatch(/^SELECT/);
          expect(queries.mock.calls[0][0]).not.toMatch(/\bLIMIT\b|\bOFFSET\b|FOR UPDATE/);
          expect(body.items.every((row) => !Object.hasOwn(row, 'rawSnapshot') && !Object.hasOwn(row, 'baseRawSnapshot')
            && !Object.hasOwn(row, 'raw'))).toBe(true);
          const ids = body.items.map((row) => row.id);
          if (expectedIds) expect(ids).toEqual(expectedIds);
          else expectedIds = ids;
          if (sort === 'IMPORTANCE') expect(body.items.every((row) => row.importance === 'HIGH')).toBe(true);
          if (index > 0) { samples.push(elapsedMs); memory.push(process.memoryUsage()); }
        }
        const ordered = [...samples].sort((left, right) => left - right);
        const p95Ms = ordered[Math.ceil(ordered.length * 0.95) - 1];
        reports.push({ sort, warmups: 1, samplesMs: samples, p95Ms, selectsPerRequest: 1,
          memoryAfterEachRequest: memory });
      }
    } finally { queries.mockRestore(); }
    const report = { node: process.version, platform: platform(), arch: arch(), cpu: cpus()[0]?.model,
      cpuCount: cpus().length, sourceCount: 5000, pendingCount: 5000, rawSnapshotBytes: rawSizes[0],
      memoryScope: 'NestJS와 Jest가 공유하는 Node 프로세스. DB와 브라우저 메모리는 제외',
      memoryBefore, memoryAfter: process.memoryUsage(), maxRssKiB: process.resourceUsage().maxRSS, reports };
    // 실패 시에도 측정 결과를 남겨 실제 병목을 조사할 수 있도록 판정 전에 기록
    await writeFile('/tmp/mvp3-step7-performance.json', JSON.stringify(report, null, 2));
    for (const result of reports) expect(result.p95Ms).toBeLessThanOrEqual(2000);
  }, 180000);
});
