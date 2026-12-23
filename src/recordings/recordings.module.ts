import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module.js";
import { LiveKitModule } from "../livekit/livekit.module.js";
import { PrismaModule } from "../prisma/prisma.module.js";
import { RecordingsController, LiveKitWebhookController } from "./recordings.controller.js";
import { RecordingsService } from "./recordings.service.js";
import { LivestreamsModule } from "../livestreams/livestreams.module.js";
import { StorageModule } from "../storage/storage.module.js";

@Module({
  imports: [AuthModule, LiveKitModule, PrismaModule, LivestreamsModule, StorageModule],
  controllers: [RecordingsController, LiveKitWebhookController],
  providers: [RecordingsService],
  exports: [RecordingsService],
})
export class RecordingsModule {}
