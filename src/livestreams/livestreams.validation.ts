import { BadRequestException } from "@nestjs/common";

const MAX_ID = 18446744073709551615n;

export function parseLivestreamId(value: string): bigint {
    if (!/^[1-9]\d{0,19}$/.test(value)) throw new BadRequestException("Invalid livestream id.");
    const id = BigInt(value);
    if (id > MAX_ID) throw new BadRequestException("Invalid livestream id.");
    return id;
}

export type CreateLivestreamInput = { title: string; description: string; visibility: "public" | "friends" | "private" };

export function parseCreateLivestream(value: unknown): CreateLivestreamInput {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new BadRequestException("Invalid livestream details.");
    const body = value as Record<string, unknown>;
    const title = typeof body.title === "string" ? body.title.trim() : "";
    const description = typeof body.description === "string" ? body.description.trim() : "";
    const visibility = body.visibility;
    if (!title || title.length > 120) throw new BadRequestException("Title must be between 1 and 120 characters.");
    if (description.length > 5000) throw new BadRequestException("Description must be 5000 characters or fewer.");
    if (visibility !== "public" && visibility !== "friends" && visibility !== "private") throw new BadRequestException("Invalid livestream visibility.");
    return { title, description, visibility };
}

export function parseLivestreamChatContent(value: unknown): string {
    if (typeof value !== "string") throw new BadRequestException("Message content must be text.");
    const content = value.trim();
    if (!content || content.length > 500) throw new BadRequestException("Message must be between 1 and 500 characters.");
    return content;
}
