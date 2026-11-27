import { BadRequestError } from "../common/errors.js";
import type { CompleteRunDto } from "./game.types.js";

const SAFE_SLUG_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;
const OBJECT_ID_PATTERN = /^[0-9a-fA-F]{24}$/;

export const MAX_LIST_ITEMS = 50;
export const MAX_DURATION_SECONDS = 86_400; // 24 heures

export function isPlainObject(value: unknown): value is Record<string, unknown> {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return false;
    }
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

export function assertNoUnexpectedKeys(
    obj: Record<string, unknown>,
    allowedKeys: readonly string[],
    contextLabel: string
): void {
    const allowed = new Set(allowedKeys);
    const unknownKeys = Object.keys(obj).filter((k) => !allowed.has(k));
    if (unknownKeys.length > 0) {
        throw new BadRequestError(
            `Champ(s) non autorisé(s) pour ${contextLabel} : ${unknownKeys.join(", ")}`
        );
    }
}

export function validateUserId(userId: unknown): string {
    if (typeof userId !== "string" || userId.trim() === "" || userId.trim().length > 128) {
        throw new BadRequestError("User ID is required and must be a valid string");
    }
    return userId.trim();
}

export function validateObjectIdString(id: unknown, fieldLabel: string): string {
    if (typeof id !== "string" || !OBJECT_ID_PATTERN.test(id.trim())) {
        throw new BadRequestError(`${fieldLabel} invalide`);
    }
    return id.trim();
}

export function validateSlugId(value: unknown, fieldLabel: string): string {
    if (typeof value !== "string") {
        throw new BadRequestError(`${fieldLabel} doit être une chaîne de caractères`);
    }
    const trimmed = value.trim();
    if (!SAFE_SLUG_PATTERN.test(trimmed)) {
        throw new BadRequestError(
            `${fieldLabel} invalide (1 à 64 caractères alphanumériques, '-' ou '_')`
        );
    }
    return trimmed;
}

export function validateIdentifierList(
    value: unknown,
    fieldName: string,
    maxLength: number = MAX_LIST_ITEMS
): string[] | undefined {
    if (value === undefined) {
        return undefined;
    }
    if (!Array.isArray(value)) {
        throw new BadRequestError(`Le champ '${fieldName}' doit être un tableau`);
    }
    if (value.length > maxLength) {
        throw new BadRequestError(
            `Le champ '${fieldName}' dépasse la taille maximale autorisée (${maxLength})`
        );
    }

    const sanitized: string[] = [];
    for (let i = 0; i < value.length; i++) {
        const item = value[i];
        if (typeof item !== "string") {
            throw new BadRequestError(
                `Chaque élément de '${fieldName}' doit être une chaîne de caractères (index ${i})`
            );
        }
        const trimmed = item.trim();
        if (!SAFE_SLUG_PATTERN.test(trimmed)) {
            throw new BadRequestError(
                `Identifiant invalide dans '${fieldName}' à l'index ${i}`
            );
        }
        sanitized.push(trimmed);
    }

    return sanitized;
}

export function validateUpdateAppearanceBody(body: unknown): { characterId: string } {
    if (!isPlainObject(body)) {
        throw new BadRequestError("Le corps de la requête doit être un objet JSON valide");
    }

    assertNoUnexpectedKeys(body, ["characterId"], "la mise à jour d'apparence");

    if (body.characterId === undefined || body.characterId === null) {
        throw new BadRequestError("Le champ 'characterId' est requis");
    }

    const characterId = validateSlugId(body.characterId, "characterId");
    return { characterId };
}

export function validateCompleteRunBody(body: unknown): CompleteRunDto {
    if (!isPlainObject(body)) {
        throw new BadRequestError("Le corps de la requête doit être un objet JSON valide");
    }

    assertNoUnexpectedKeys(
        body,
        ["durationSeconds", "collectedItemIds", "completedSequence", "reachedExtractionZone"],
        "la clôture de tentative"
    );

    const { durationSeconds, collectedItemIds, completedSequence, reachedExtractionZone } = body;

    if (
        typeof durationSeconds !== "number" ||
        !Number.isFinite(durationSeconds) ||
        durationSeconds < 0 ||
        durationSeconds > MAX_DURATION_SECONDS
    ) {
        throw new BadRequestError(
            `Le champ 'durationSeconds' doit être un nombre fini compris entre 0 et ${MAX_DURATION_SECONDS}`
        );
    }

    const validatedItems = validateIdentifierList(collectedItemIds, "collectedItemIds");
    const validatedSequence = validateIdentifierList(completedSequence, "completedSequence");
    const validatedZone =
        reachedExtractionZone !== undefined
            ? validateSlugId(reachedExtractionZone, "reachedExtractionZone")
            : undefined;

    return {
        durationSeconds,
        ...(validatedItems !== undefined && { collectedItemIds: validatedItems }),
        ...(validatedSequence !== undefined && { completedSequence: validatedSequence }),
        ...(validatedZone !== undefined && { reachedExtractionZone: validatedZone }),
    };
}
