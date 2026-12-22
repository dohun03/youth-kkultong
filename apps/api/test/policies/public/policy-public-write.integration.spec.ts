import { randomUUID } from 'node:crypto';
import type { DataSource, QueryRunner } from 'typeorm';
import { loadEnvironment } from '../../../src/common/environment';
import { createDataSource } from '../../../src/database/data-source';
import { createYouthCenterPolicyContentHash } from '../../../src/modules/ingestion/sources/youth-center/youth-center-policy.hash';
import { transformYouthCenterPolicy } from '../../../src/modules/ingestion/sources/youth-center/youth-center-policy.transform';
import { Policy } from '../../../src/modules/policies/entities/policy.entity';
import { PolicyRepository } from '../../../src/modules/policies/repositories/policy.repository';
import type { PolicyWriteInput } from '../../../src/modules/policies/types/policy-write.types';

/** 원본 변환과 내용 해시 계산을 마친 공개 저장 입력 생성 */
function policy(externalId: string, title = '승인된 제목', views = '10', fields: Record<string, unknown> = {}): PolicyWriteInput {
  const rawJson = { plcyNo: externalId, plcyNm: title, inqCnt: views, ...fields };
  return { ...transformYouthCenterPolicy(rawJson), contentHash: createYouthCenterPolicyContentHash(rawJson) };
}

describe('승인 본문 저장의 PostgreSQL 검증', () => {
  const schema = `mvp2_step7_${randomUUID().replaceAll('-', '')}`;
  let admin: DataSource;
  let connection: DataSource;
  let runner: QueryRunner;
  let repository: PolicyRepository;
  let schemaCreated = false;

  beforeAll(async () => {
    const environment = loadEnvironment();
    admin = createDataSource(environment).setOptions({ entities: [], migrations: [] });
    await admin.initialize();
    await admin.query(`CREATE SCHEMA "${schema}"`);
    schemaCreated = true;
    // 테스트 전용 스키마에 기존 공개 정책 테이블을 준비
    connection = createDataSource(environment).setOptions({
      schema, entities: [Policy],
      extra: { options: `-c timezone=Asia/Seoul -c search_path=${schema}` },
    });
    await connection.initialize();
    await connection.runMigrations();
    repository = new PolicyRepository();
  });

  beforeEach(async () => {
    await connection.query(`DELETE FROM "${schema}".policies`);
    runner = connection.createQueryRunner();
    await runner.connect();
    await runner.startTransaction('READ COMMITTED');
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    try { if (runner?.isTransactionActive) await runner.rollbackTransaction(); }
    finally { if (runner && !runner.isReleased) await runner.release(); }
  });

  afterAll(async () => {
    try { if (connection?.isInitialized) await connection.destroy(); }
    finally {
      try { if (schemaCreated && admin?.isInitialized) await admin.query(`DROP SCHEMA "${schema}" CASCADE`); }
      finally { if (admin?.isInitialized) await admin.destroy(); }
    }
  });

  /** 현재 트랜잭션의 공개 정책 전체를 고정된 순서로 조회 */
  async function published(): Promise<Policy[]> {
    return runner.manager.getRepository(Policy).find({ order: { source: 'ASC', externalId: 'ASC' } });
  }

  /** 공개 UUID와 생성 시각, 갱신 시각의 보존 여부를 구분할 테스트 상태 준비 */
  async function setOldTimes(): Promise<void> {
    await runner.query(`UPDATE "${schema}".policies
      SET created_at = '2000-01-01T00:00:00Z', updated_at = '2000-01-01T00:00:00Z'`);
  }

  it('최초 승인 저장은 새 UUID를 생성하고 호출자가 확정하기 전까지 다른 연결에 노출하지 않는다', async () => {
    const input = policy('new');
    const before = structuredClone(input);
    const query = jest.spyOn(runner, 'query');
    await repository.saveApprovedPolicy(runner.manager, input, null);
    const [saved] = await published();
    expect(saved.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(saved).toMatchObject(input);
    expect(await connection.getRepository(Policy).count()).toBe(0);
    expect(input).toEqual(before);
    expect(query.mock.calls.some(([sql]) => /^(START TRANSACTION|COMMIT|ROLLBACK|SAVEPOINT)/.test(sql))).toBe(false);
    await runner.commitTransaction();
    expect((await connection.getRepository(Policy).find())[0]).toEqual(saved);
  });

  it('기존 승인 저장은 모든 본문을 갱신하고 공개 UUID와 식별자, 생성 시각을 보존한다', async () => {
    await repository.saveApprovedPolicy(runner.manager, policy('changed'), null);
    await setOldTimes();
    const [before] = await published();
    const input = policy('changed', '새 승인 제목', '22', {
      lclsfNm: '일자리', mclsfNm: '취업', plcyExplnCn: '새 설명', plcySprtCn: '새 지원 내용',
      aplyUrlAddr: 'https://example.com/apply', refUrlAddr1: 'https://example.com/1', refUrlAddr2: 'https://example.com/2',
      frstRegDt: '2026-03-08 02:30:00', lastMdfcnDt: '2026-10-30 00:30:00',
      aplyPrdSeCd: '0057001', aplyYmd: '20261001 ~ 20261031',
      sprtTrgtMinAge: '19', sprtTrgtMaxAge: '34', jobCd: '0013001,0013010', schoolCd: '0049010',
      zipCd: '11000,11110', addAplyQlfcCndCn: '추가 자격', ptcpPrpTrgtCn: '참여 제한',
      unknown: { values: ['', null, false, { inqCnt: '중첩 값' }] },
    });
    const inputBefore = structuredClone(input);
    await repository.saveApprovedPolicy(runner.manager, input, before.id);
    const [saved] = await published();
    const { sourceRegisteredAt, sourceModifiedAt, ...fields } = input;
    expect(saved).toMatchObject({ ...fields, id: before.id, createdAt: before.createdAt });
    expect(saved.updatedAt.getTime()).toBeGreaterThan(before.updatedAt.getTime());
    expect(input).toEqual(inputBefore);
    expect(await runner.query(`SELECT to_char(source_registered_at, 'YYYY-MM-DD HH24:MI:SS') AS registered,
      to_char(source_modified_at, 'YYYY-MM-DD HH24:MI:SS') AS modified FROM "${schema}".policies`))
      .toEqual([{ registered: sourceRegisteredAt, modified: sourceModifiedAt }]);
  });

  it('입력에 추가된 UUID와 생성 시각은 기존 공개 식별자를 덮어쓰지 않는다', async () => {
    await repository.saveApprovedPolicy(runner.manager, policy('protected'), null);
    await setOldTimes();
    const [before] = await published();
    const input = { ...policy('protected', '승인 변경'), id: randomUUID(), createdAt: new Date('2026-01-01T00:00:00Z') };
    await repository.saveApprovedPolicy(runner.manager, input, before.id);
    expect((await published())[0]).toMatchObject({ id: before.id, createdAt: before.createdAt, title: '승인 변경' });
  });

  it('신규 승인 입력의 추가 UUID와 생성 시각도 DB 기본값을 사용한다', async () => {
    const input = { ...policy('new-protected'), id: randomUUID(), createdAt: new Date('2000-01-01T00:00:00Z') };
    await repository.saveApprovedPolicy(runner.manager, input, null);
    const [saved] = await published();
    expect(saved.id).not.toBe(input.id);
    expect(saved.createdAt.getTime()).toBeGreaterThan(input.createdAt.getTime());
  });

  it.each(['없는 UUID', '다른 출처', '다른 외부 ID'])('%s에 대한 기존 승인 저장은 새 행을 만들지 않고 거부한다', async (condition) => {
    await repository.saveApprovedPolicy(runner.manager, policy('target'), null);
    const [before] = await published();
    const input = policy('target', '잘못된 승인');
    if (condition === '다른 출처') input.source = 'other';
    if (condition === '다른 외부 ID') input.externalId = 'other';
    await expect(repository.saveApprovedPolicy(runner.manager, input, condition === '없는 UUID' ? randomUUID() : before.id))
      .rejects.toThrow('공개 기준 정책');
    expect(await published()).toEqual([before]);
  });

  it('신규 승인과 기존 공개 정책의 식별자가 충돌하면 기존 본문을 덮어쓰지 않는다', async () => {
    await repository.saveApprovedPolicy(runner.manager, policy('duplicate'), null);
    await runner.commitTransaction();
    const before = await connection.getRepository(Policy).find();
    await runner.startTransaction('READ COMMITTED');
    await expect(repository.saveApprovedPolicy(runner.manager, policy('duplicate', '덮어쓰면 안 되는 내용'), null))
      .rejects.toMatchObject({ driverError: { code: '23505' } });
    await runner.rollbackTransaction();
    expect(await connection.getRepository(Policy).find()).toEqual(before);
  });

  it('승인 입력의 최신 조회수는 검수 원문에 담긴 과거 조회수와 별도로 저장한다', async () => {
    const input = { ...policy('latest', '검수한 제목', '10'), viewCount: 99 };
    await repository.saveApprovedPolicy(runner.manager, input, null);
    expect((await published())[0]).toMatchObject({ viewCount: 99, rawJson: { inqCnt: '10' }, contentHash: input.contentHash });
  });

  it('승인 본문 저장이 실패하면 전체 트랜잭션 취소로 공개 상태를 복원한다', async () => {
    await repository.saveApprovedPolicy(runner.manager, policy('existing'), null);
    await runner.commitTransaction();
    const before = await connection.getRepository(Policy).find();
    await runner.startTransaction('READ COMMITTED');
    await repository.saveApprovedPolicy(runner.manager, policy('existing', '취소될 승인 본문'), before[0].id);
    await repository.saveApprovedPolicy(runner.manager, policy('new'), null);
    expect(await published()).toHaveLength(2);
    await expect(repository.saveApprovedPolicy(runner.manager, { ...policy('invalid'), category: 'x'.repeat(101) }, null))
      .rejects.toMatchObject({ driverError: { code: '22001' } });
    await runner.rollbackTransaction();
    expect(await connection.getRepository(Policy).find()).toEqual(before);
  });

  it.each([-1, 2147483648, 1.5, NaN, Infinity])('조회수 %s는 새 저장 경로에서 SQL 실행 전에 거부한다', async (viewCount) => {
    await repository.saveApprovedPolicy(runner.manager, policy('invalid-views'), null);
    await runner.commitTransaction();
    const before = await connection.getRepository(Policy).find();
    await runner.startTransaction('READ COMMITTED');
    const query = jest.spyOn(runner, 'query');
    await expect(repository.saveApprovedPolicy(runner.manager, { ...policy('invalid-views'), viewCount }, before[0].id))
      .rejects.toThrow('공개 조회수');
    expect(query).not.toHaveBeenCalled();
    await runner.rollbackTransaction();
    expect(await connection.getRepository(Policy).find()).toEqual(before);
  });

  it('자동 확정 연결의 승인 저장은 거부한다', async () => {
    await expect(repository.saveApprovedPolicy(connection.manager, policy('invalid'), null)).rejects.toThrow('트랜잭션 관리자');
    expect(await connection.getRepository(Policy).count()).toBe(0);
  });
});
