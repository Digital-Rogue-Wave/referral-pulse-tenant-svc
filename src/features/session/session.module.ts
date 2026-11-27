import { Module } from '@nestjs/common';

import { SessionIndexService } from './session-index.service';
import { SessionSweeperWorker } from './session-sweeper.worker';

/** The dashboard session index (v5.2 DB Model §3 `sessions` + its Redis mirror), shared by the token exchange and the user lifecycle. */
@Module({
    providers: [SessionIndexService, SessionSweeperWorker],
    exports: [SessionIndexService]
})
export class SessionModule {}
