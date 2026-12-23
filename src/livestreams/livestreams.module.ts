import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module.js";
import { LiveKitModule } from "../livekit/livekit.module.js";
import { NotificationsModule } from "../notifications/notifications.module.js";
import { PrismaModule } from "../prisma/prisma.module.js";
import { StorageModule } from "../storage/storage.module.js";
import { LivestreamsController } from "./livestreams.controller.js";
import { LivestreamsService } from "./livestreams.service.js";

@Module({
    imports: [AuthModule, PrismaModule, LiveKitModule, NotificationsModule, StorageModule],
    controllers: [LivestreamsController],
    providers: [LivestreamsService],
    exports: [LivestreamsService],
})
export class LivestreamsModule {}
