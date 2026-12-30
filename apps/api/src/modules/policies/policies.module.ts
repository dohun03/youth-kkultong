import { DuplicateReviewRepository } from './repositories/duplicate-review.repository';
import { DuplicateDecisionRepository } from './repositories/duplicate-decision.repository';
import { DuplicateReadService } from './services/duplicates/duplicate-read.service';
import { DuplicateDecisionService } from './services/duplicates/duplicate-decision.service';
import { forwardRef, Module } from '@nestjs/common';
import { DatabaseModule } from '../../database/database.module';
import { PolicyRepository } from './repositories/policy.repository';
import { MetaModule } from '../meta/meta.module';
import { PoliciesController } from './controllers/policies.controller';
import { PoliciesSearchService } from './services/public/policies-search.service';
import { PoliciesDetailService } from './services/public/policies-detail.service';
import { SourcePolicyRepository } from './repositories/source-policy.repository';
import { PolicyReviewRepository } from './repositories/policy-review.repository';
import { PolicyReviewsWriteService } from './services/reviews/policy-reviews-write.service';
import { PolicyCollectionWriteService } from './services/collection/policy-collection-write.service';
import { PolicyReviewsReadService } from './services/reviews/policy-reviews-read.service';
import { MissingPoliciesReadService } from './services/collection/missing-policies-read.service';
import { PolicyReviewApprovalService } from './services/reviews/policy-review-approval.service';
import { PolicyReviewsBatchService } from './services/reviews/policy-reviews-batch.service';
import { PolicyReviewRejectionService } from './services/reviews/policy-review-rejection.service';

/** 공개 정책 조회와 원본 저장에 필요한 저장소와 서비스를 등록하는 모듈 */
@Module({
  // 메타의 분야 조회와 정책 검색이 서로의 저장소를 사용할 수 있도록 모듈을 연결
  imports: [DatabaseModule, forwardRef(() => MetaModule)],
  controllers: [PoliciesController],
  providers: [
    DuplicateReviewRepository, DuplicateDecisionRepository, DuplicateReadService, DuplicateDecisionService,
    PolicyRepository, SourcePolicyRepository, PolicyReviewRepository,
    PolicyReviewsWriteService, PolicyCollectionWriteService, PoliciesSearchService, PoliciesDetailService, PolicyReviewsReadService, MissingPoliciesReadService,
    PolicyReviewApprovalService,
    PolicyReviewRejectionService,
    PolicyReviewsBatchService,
  ],
  exports: [
    DuplicateReadService, DuplicateDecisionService,
    PolicyRepository, SourcePolicyRepository, PolicyReviewRepository,
    PolicyReviewsWriteService, PolicyCollectionWriteService, PolicyReviewsReadService, MissingPoliciesReadService,
    PolicyReviewApprovalService,
    PolicyReviewRejectionService,
    PolicyReviewsBatchService,
  ],
})
export class PoliciesModule {}
