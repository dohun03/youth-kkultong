import { Inject, Injectable } from '@nestjs/common';
import type { IngestionSource } from '@youth-kkultong/shared';
import type { EntityManager } from 'typeorm';
import { RegionRepository } from '../../meta/repositories/region.repository';
import type { PolicyCollectionInput } from '../../policies/types/policy-write.types';
import { Gov24Client } from '../sources/gov24/gov24.client';
import type { Gov24RawPolicy } from '../sources/gov24/gov24-page';
import { transformGov24CollectionPolicy } from '../sources/gov24/gov24-policy.transform';
import { YouthCenterClient } from '../sources/youth-center/youth-center.client';
import type { YouthCenterRawPolicy } from '../sources/youth-center/youth-center-response.schema';
import { transformYouthCenterCollectionPolicy } from '../sources/youth-center/youth-center-policy.transform';
import type { PageAttemptObserver } from '../sources/page-attempt';

/** 전체 페이지 검증을 마친 원본과 해당 원본을 해석할 출처 */
type CollectedPolicies =
  | { source: 'gov24'; rows: Gov24RawPolicy[] }
  | { source: 'youthcenter'; rows: YouthCenterRawPolicy[] };

/** 출처별 수집과 변환을 연결해 공통 저장에 필요한 정책을 반환 */
@Injectable()
export class PolicyCollectorService {
  constructor(
    @Inject(YouthCenterClient) private readonly youthCenter: YouthCenterClient,
    @Inject(Gov24Client) private readonly gov24: Gov24Client,
    @Inject(RegionRepository) private readonly regions: RegionRepository,
  ) {}

  /** 출처별 요청 한도와 페이지 검증을 적용해 전체 원본을 수집 */
  async fetchPolicies(source: IngestionSource, onAttempt: PageAttemptObserver): Promise<CollectedPolicies> {
    switch (source) {
      case 'gov24':
        return { source, rows: await this.gov24.collectPolicies(onAttempt) };
      case 'youthcenter':
        return { source, rows: await this.youthCenter.collectPolicies(onAttempt) };
    }
  }

  /** 각 원본에 공통 분야, 조건, 비교용 제목과 내용 해시를 추가 */
  async transformPolicies(manager: EntityManager, collected: CollectedPolicies): Promise<PolicyCollectionInput[]> {
    if (collected.source === 'gov24') {
      return collected.rows.map(transformGov24CollectionPolicy);
    }

    // 온통청년의 지역 자격을 해석할 때만 현행 지역표를 한 번 조회해 모든 원본에 공유
    const activeRegions = await this.regions.findActive(manager);
    const regions = new Map(activeRegions.map((region) => [region.code, { ...region, isActive: true }]));
    return collected.rows.map((row) => transformYouthCenterCollectionPolicy(row, regions));
  }
}
