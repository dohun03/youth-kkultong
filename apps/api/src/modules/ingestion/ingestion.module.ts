import { IngestionRunsService } from './services/ingestion-runs.service';
import { Module } from '@nestjs/common';
import { DatabaseModule } from '../../database/database.module';
import { Gov24Client } from './sources/gov24/gov24.client';
import { YouthCenterClient } from './sources/youth-center/youth-center.client';
import { PolicyCollectorService } from './services/policy-collector.service';
import { IngestionService } from './services/ingestion.service';
import { IngestionLockService } from './connection/ingestion-lock.service';
import { IngestionLogService } from './services/ingestion-log.service';
import { MetaModule } from '../meta/meta.module';
import { PoliciesModule } from '../policies/policies.module';
import { IngestionRunRepository } from './repositories/ingestion-run.repository';

/** 외부 API 클라이언트·전체 수집·중복 실행 잠금 서비스를 제공한다. */
@Module({
  imports: [DatabaseModule, PoliciesModule, MetaModule],
  providers: [
    YouthCenterClient, Gov24Client, PolicyCollectorService, IngestionService,
    IngestionLockService, IngestionLogService, IngestionRunRepository, IngestionRunsService,
  ],
  exports: [YouthCenterClient, IngestionService, IngestionLockService, IngestionRunRepository, IngestionRunsService],
})
export class IngestionModule {}
