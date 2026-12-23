import { Body, Controller, Get, Param, Post, Query, Req, UseGuards } from "@nestjs/common";
import { AuthGuard } from "../auth/auth.guard.js";
import type { AuthenticatedRequest } from "../auth/auth.types.js";
import { LivestreamsService } from "./livestreams.service.js";
import { parseCreateLivestream, parseLivestreamChatContent, parseLivestreamId } from "./livestreams.validation.js";

@Controller("api/livestreams")
@UseGuards(AuthGuard)
export class LivestreamsController {
    constructor(private readonly livestreams: LivestreamsService) {}

    @Post()
    create(@Req() request: AuthenticatedRequest, @Body() body: unknown) {
        return this.livestreams.create(request.userId!, parseCreateLivestream(body));
    }

    @Get()
    listActive(@Req() request: AuthenticatedRequest) {
        return this.livestreams.listActive(request.userId!);
    }

    @Get(":id")
    details(@Req() request: AuthenticatedRequest, @Param("id") id: string) {
        return this.livestreams.details(request.userId!, parseLivestreamId(id));
    }

    @Post(":id/join")
    join(@Req() request: AuthenticatedRequest, @Param("id") id: string) {
        return this.livestreams.join(request.userId!, parseLivestreamId(id));
    }

    @Post(":id/start")
    start(@Req() request: AuthenticatedRequest, @Param("id") id: string) {
        return this.livestreams.start(request.userId!, parseLivestreamId(id));
    }

    @Post(":id/end")
    end(@Req() request: AuthenticatedRequest, @Param("id") id: string) {
        return this.livestreams.end(request.userId!, parseLivestreamId(id));
    }

    @Get(":id/chat")
    chatHistory(@Req() request: AuthenticatedRequest, @Param("id") id: string) {
        return this.livestreams.chatHistory(request.userId!, parseLivestreamId(id));
    }

    @Post(":id/chat")
    sendChat(@Req() request: AuthenticatedRequest, @Param("id") id: string, @Body() body: unknown) {
        const content = body && typeof body === "object" ? (body as Record<string, unknown>).content : undefined;
        return this.livestreams.sendChat(request.userId!, parseLivestreamId(id), parseLivestreamChatContent(content));
    }
}
