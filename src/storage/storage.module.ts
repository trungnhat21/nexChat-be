import { Module } from "@nestjs/common";
import { PostStorageService } from "../posts/post-storage.service.js";
import { RecordingStorageService } from "../recordings/recording-storage.service.js";

@Module({ providers: [PostStorageService, RecordingStorageService], exports: [PostStorageService, RecordingStorageService] })
export class StorageModule {}
