import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module.js";
import { PrismaModule } from "../prisma/prisma.module.js";
import { NotificationsController } from "./notifications.controller.js";
import { NotificationsService } from "./notifications.service.js";
import { NotificationsGateway } from "./notifications.gateway.js";
import { LiveKitModule } from "../livekit/livekit.module.js";
import { StorageModule } from "../storage/storage.module.js";

@Module({
    imports: [AuthModule, PrismaModule, LiveKitModule, StorageModule],
    controllers: [NotificationsController],
    providers: [NotificationsService, NotificationsGateway],
    exports: [NotificationsService, NotificationsGateway],
})
export class NotificationsModule {}
