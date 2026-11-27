import { randomUUID } from "node:crypto";
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from "../common/errors.js";
import { config } from "../config/env.js";
import { calculateLevelProgress } from "../player/level.utils.js";
import {
    CHARACTER_CATALOG,
    COSMETIC_CATALOG,
    getCharacterById,
    isCharacterUnlockedForPlayer,
    isValidCharacterId,
} from "../player/player.catalog.js";
import type { IPlayerRepository } from "../player/player.types.js";
import type {
    CompleteRunDto,
    CompleteRunResult,
    GameMeResponse,
    IGameRepository,
    MissionRun,
    PublicMissionInfo,
    UpdateAppearanceDto,
} from "./game.types.js";
import {
    validateCompleteRunBody,
    validateSlugId,
    validateUpdateAppearanceBody,
    validateUserId,
} from "./game.validation.js";
import {
    MISSIONS_CATALOG,
    getMissionById,
    sanitizeMissionForClient,
} from "./missions.catalog.js";

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

export class GameService {
    constructor(
        private readonly gameRepository: IGameRepository,
        private readonly playerRepository: IPlayerRepository
    ) {}

    /**
     * Retourne la vue consolidée du joueur : profil, progression, apparences débloquées et résumé des missions.
     */
    async getGameMe(userId: string): Promise<GameMeResponse> {
        const validUserId = validateUserId(userId);

        const profile = await this.playerRepository.findOrCreateByUserId(validUserId);
        const progress = calculateLevelProgress(profile.totalXp);
        const activeCharacter = getCharacterById(profile.characterId);

        const availableCharacters = CHARACTER_CATALOG.filter((char) =>
            isCharacterUnlockedForPlayer(char.id, progress.currentLevel, profile.unlockedItems)
        );

        const availableCosmetics = COSMETIC_CATALOG.filter(
            (item) => progress.currentLevel >= item.requiredLevel || profile.unlockedItems.includes(item.id)
        );

        const rewardedMissionIds = await this.gameRepository.getRewardedMissionIds(validUserId);
        const totalCompletedRuns = await this.gameRepository.countCompletedRuns(validUserId);
        const activeRun = await this.gameRepository.findActiveRunByUserId(validUserId);

        return {
            profile,
            progress,
            activeCharacter,
            availableCharacters,
            availableCosmetics,
            missionsSummary: {
                totalCompletedRuns,
                rewardedMissionsCount: rewardedMissionIds.length,
                rewardedMissionIds,
                activeRun: activeRun ?? undefined,
            },
        };
    }

    /**
     * Met à jour l'apparence active du joueur en vérifiant ses droits d'accès.
     */
    async updateAppearance(userId: string, dto: UpdateAppearanceDto) {
        const validUserId = validateUserId(userId);
        const { characterId: charId } = validateUpdateAppearanceBody(dto);

        if (!isValidCharacterId(charId)) {
            throw new BadRequestError(`Personnage '${charId}' inconnu`);
        }

        const profile = await this.playerRepository.findOrCreateByUserId(validUserId);
        const progress = calculateLevelProgress(profile.totalXp);

        const isUnlocked = isCharacterUnlockedForPlayer(
            charId,
            progress.currentLevel,
            profile.unlockedItems
        );

        if (!isUnlocked) {
            const char = getCharacterById(charId);
            throw new ForbiddenError(
                `Ce personnage requiert le niveau ${char?.requiredLevel ?? 1} (niveau actuel : ${progress.currentLevel})`
            );
        }

        await this.playerRepository.updateCharacter(validUserId, charId);

        return this.getGameMe(validUserId);
    }

    /**
     * Liste toutes les missions avec l'état contextualisé pour le joueur.
     */
    async getMissions(userId: string): Promise<PublicMissionInfo[]> {
        const validUserId = validateUserId(userId);

        const profile = await this.playerRepository.findOrCreateByUserId(validUserId);
        const progress = calculateLevelProgress(profile.totalXp);
        const rewardedIds = new Set(await this.gameRepository.getRewardedMissionIds(validUserId));
        const activeRun = await this.gameRepository.findActiveRunByUserId(validUserId);

        return MISSIONS_CATALOG.map((mission) => {
            const isCurrentActiveRun =
                activeRun !== null &&
                activeRun.missionId === mission.id &&
                activeRun.version === mission.version;

            let state: PublicMissionInfo["state"];

            if (isCurrentActiveRun) {
                state = "in_progress";
            } else if (rewardedIds.has(mission.id)) {
                state = "already_rewarded";
            } else if (progress.currentLevel < mission.minLevel) {
                state = "locked";
            } else {
                state = "available";
            }

            const publicData = sanitizeMissionForClient(mission);

            return {
                ...publicData,
                state,
                activeRunId: isCurrentActiveRun ? activeRun.id : undefined,
            };
        });
    }

    /**
     * Démarre une tentative ou reprend une tentative active sur la même mission.
     * En cas de concurrence grâce à l'index partiel unique en base, gère les conflits proprement.
     */
    async startMission(
        userId: string,
        missionId: string
    ): Promise<{ run: MissionRun; mission: PublicMissionInfo; isResume: boolean }> {
        const validUserId = validateUserId(userId);
        const validMissionId = validateSlugId(missionId, "missionId");

        const mission = getMissionById(validMissionId);
        if (!mission) {
            throw new NotFoundError(`Mission '${validMissionId}' introuvable`);
        }

        const profile = await this.playerRepository.findOrCreateByUserId(validUserId);
        const progress = calculateLevelProgress(profile.totalXp);

        if (progress.currentLevel < mission.minLevel) {
            throw new ForbiddenError(
                `Niveau ${mission.minLevel} requis pour cette mission (niveau actuel : ${progress.currentLevel})`
            );
        }

        const activeRun = await this.gameRepository.findActiveRunByUserId(validUserId);
        let abandonedPreviousRun = false;

        // 1. Si le joueur a déjà une tentative commencée sur cette même mission et la même version, on la reprend.
        if (activeRun && activeRun.missionId === mission.id) {
            if (activeRun.version === mission.version) {
                const publicMission: PublicMissionInfo = {
                    ...sanitizeMissionForClient(mission),
                    state: "in_progress",
                    activeRunId: activeRun.id,
                };
                return { run: activeRun, mission: publicMission, isResume: true };
            }
            // Ancienne version du catalogue : on clôt l'ancienne tentative avant d'en créer une nouvelle
            await this.gameRepository.abandonRun(activeRun.id);
            abandonedPreviousRun = true;
        } else if (activeRun) {
            // 2. Si le joueur commence une nouvelle mission alors qu'une autre était commencée, l'ancienne est abandonnée.
            await this.gameRepository.abandonOtherActiveRuns(validUserId);
            abandonedPreviousRun = true;
        }

        let newRun: MissionRun;
        try {
            newRun = await this.gameRepository.createRun({
                userId: validUserId,
                missionId: mission.id,
                version: mission.version,
            });
        } catch (error) {
            if (error instanceof ConflictError) {
                const concurrentActive = await this.gameRepository.findActiveRunByUserId(validUserId);
                if (
                    concurrentActive &&
                    concurrentActive.missionId === mission.id &&
                    concurrentActive.version === mission.version
                ) {
                    const publicMission: PublicMissionInfo = {
                        ...sanitizeMissionForClient(mission),
                        state: "in_progress",
                        activeRunId: concurrentActive.id,
                    };
                    return { run: concurrentActive, mission: publicMission, isResume: true };
                }
                throw new ConflictError(
                    "Une tentative active existe déjà ou est en cours de démarrage pour ce joueur"
                );
            }
            throw error;
        }

        if (abandonedPreviousRun) {
            await this.gameRepository.pruneOldFinishedRuns(
                validUserId,
                config.game.maxFinishedRunsPerUser
            );
        }

        const publicMission: PublicMissionInfo = {
            ...sanitizeMissionForClient(mission),
            state: "in_progress",
            activeRunId: newRun.id,
        };

        return { run: newRun, mission: publicMission, isResume: false };
    }

    private async waitForRunSettlement(runId: string): Promise<MissionRun | null> {
        for (let attempt = 0; attempt < 10; attempt++) {
            await delay(25);
            const current = await this.gameRepository.findRunById(runId);
            if (!current || current.status !== "started") {
                return current;
            }
        }
        return this.gameRepository.findRunById(runId);
    }

    /**
     * Clôture une tentative et attribue les récompenses de façon cohérente,
     * avec verrou d'exécution sur la tentative et reprise garantie en cas d'échec partiel.
     */
    async completeRun(
        userId: string,
        runId: string,
        dto: CompleteRunDto
    ): Promise<CompleteRunResult> {
        const validUserId = validateUserId(userId);
        const validRunId = validateSlugId(runId, "runId");
        const validatedDto = validateCompleteRunBody(dto);

        const run = await this.gameRepository.findRunById(validRunId);
        if (!run) {
            throw new NotFoundError("Tentative de mission introuvable");
        }

        // 1. Vérification de propriété
        if (run.userId !== validUserId) {
            throw new ForbiddenError("Vous n'êtes pas autorisé à modifier cette tentative");
        }

        // 2. Gestion de la réentrance / idempotence séquentielle
        if (run.status === "completed") {
            const profile = await this.playerRepository.findOrCreateByUserId(validUserId);
            const progress = calculateLevelProgress(profile.totalXp);
            return {
                runId: run.id,
                missionId: run.missionId,
                status: "completed",
                rewardStatus: run.rewardStatus,
                xpGranted: 0,
                cosmeticsGranted: [],
                progress,
                message: "Cette tentative a déjà été validée précédemment",
            };
        }

        if (run.status === "abandoned") {
            throw new BadRequestError("Cette tentative a été abandonnée et ne peut plus être validée");
        }

        const mission = getMissionById(run.missionId);
        if (!mission) {
            throw new NotFoundError(`Mission '${run.missionId}' non référencée dans le catalogue`);
        }

        // 3. Vérification stricte de la version du catalogue
        if (run.version !== mission.version) {
            await this.gameRepository.abandonRun(run.id);
            await this.gameRepository.pruneOldFinishedRuns(
                validUserId,
                config.game.maxFinishedRunsPerUser
            );
            throw new ConflictError(
                `La définition de la mission '${mission.id}' a évolué (tentative v${run.version}, version actuelle v${mission.version}). Veuillez relancer la mission.`
            );
        }

        // 4. Validation adaptée au jeu solo (cohérence des durées et des objectifs)
        const startedTime = new Date(run.startedAt).getTime();
        const serverDurationSeconds = (Date.now() - startedTime) / 1000;

        if (serverDurationSeconds < mission.minDurationSeconds) {
            throw new BadRequestError(
                `Durée de tentative invraisemblable (${Math.round(serverDurationSeconds)}s sur ${mission.minDurationSeconds}s requises)`
            );
        }

        if (mission.validationSecrets?.requiredItemIds) {
            const collected = new Set(validatedDto.collectedItemIds ?? []);
            for (const requiredItem of mission.validationSecrets.requiredItemIds) {
                if (!collected.has(requiredItem)) {
                    throw new BadRequestError(`Objectif incomplet : élément requis '${requiredItem}' manquant`);
                }
            }
        }

        if (mission.validationSecrets?.expectedSequence) {
            const sequence = validatedDto.completedSequence ?? [];
            const expected = mission.validationSecrets.expectedSequence;
            if (
                sequence.length !== expected.length ||
                sequence.some((val, idx) => val !== expected[idx])
            ) {
                throw new BadRequestError("La séquence d'activation soumise est incorrecte");
            }
        }

        if (mission.validationSecrets?.requiredExtractionZone) {
            if (validatedDto.reachedExtractionZone !== mission.validationSecrets.requiredExtractionZone) {
                throw new BadRequestError("Zone d'extraction non atteinte");
            }
        }

        // 5. Verrou exclusif sur la clôture de cette tentative pour éviter toute race condition
        const lockToken = randomUUID();
        const lockAcquired = await this.gameRepository.acquireRunLock(run.id, validUserId, lockToken);

        if (!lockAcquired) {
            const settledRun = await this.waitForRunSettlement(run.id);
            if (settledRun?.status === "completed") {
                const profile = await this.playerRepository.findOrCreateByUserId(validUserId);
                const progress = calculateLevelProgress(profile.totalXp);
                return {
                    runId: settledRun.id,
                    missionId: settledRun.missionId,
                    status: "completed",
                    rewardStatus: settledRun.rewardStatus,
                    xpGranted: 0,
                    cosmeticsGranted: [],
                    progress,
                    message: "Tentative clôturée en parallèle par une autre requête",
                };
            }
            if (settledRun?.status === "abandoned") {
                throw new BadRequestError("Cette tentative a été abandonnée et ne peut plus être validée");
            }
            throw new ConflictError("Clôture déjà en cours pour cette tentative. Veuillez réessayer.");
        }

        try {
            // 6. Réservation + application atomique/reprise garantie des récompenses
            const claim = await this.gameRepository.claimOrGetReward({
                userId: validUserId,
                missionId: mission.id,
                runId: run.id,
                xpGranted: mission.rewardXp,
                cosmeticsGranted: [...mission.rewardCosmetics],
            });

            let finalRewardStatus: "granted" | "already_granted" = "already_granted";
            let xpToGrant = 0;
            let cosmeticsToGrant: string[] = [];

            if (claim.state === "claimed" || claim.state === "pending_recovery") {
                const reward = claim.reward;
                const rewardKey = `reward:${reward.id}`;

                await this.playerRepository.applyMissionReward(
                    validUserId,
                    rewardKey,
                    reward.xpGranted,
                    reward.cosmeticsGranted
                );
                await this.gameRepository.markRewardApplied(reward.id);

                if (reward.runId === run.id) {
                    finalRewardStatus = "granted";
                    xpToGrant = reward.xpGranted;
                    cosmeticsToGrant = [...reward.cosmeticsGranted];
                }
            } else if (claim.state === "already_applied" && claim.reward.runId === run.id) {
                // Cas de reprise après crash survenu juste après markRewardApplied mais avant clôture du run
                finalRewardStatus = "granted";
                xpToGrant = claim.reward.xpGranted;
                cosmeticsToGrant = [...claim.reward.cosmeticsGranted];
            }

            // 7. Clôture atomique de la tentative
            const completedRun = await this.gameRepository.completeRunAtomically(
                run.id,
                validUserId,
                {
                    resultSummary: {
                        clientDuration: validatedDto.durationSeconds,
                        serverDuration: Math.round(serverDurationSeconds),
                        collectedItemsCount: validatedDto.collectedItemIds?.length ?? 0,
                    },
                    rewardStatus: finalRewardStatus,
                    grantedXp: xpToGrant,
                    grantedCosmetics: cosmeticsToGrant,
                    completedAt: new Date(),
                },
                lockToken
            );

            if (!completedRun) {
                const latestRun = await this.gameRepository.findRunById(run.id);
                if (latestRun?.status === "completed") {
                    const profile = await this.playerRepository.findOrCreateByUserId(validUserId);
                    const progress = calculateLevelProgress(profile.totalXp);
                    return {
                        runId: latestRun.id,
                        missionId: latestRun.missionId,
                        status: "completed",
                        rewardStatus: latestRun.rewardStatus,
                        xpGranted: 0,
                        cosmeticsGranted: [],
                        progress,
                        message: "Tentative clôturée en parallèle par une autre requête",
                    };
                }
                throw new ConflictError("Impossible de clôturer cette tentative actuellement");
            }

            // 8. Politique de conservation des anciennes tentatives
            await this.gameRepository.pruneOldFinishedRuns(
                validUserId,
                config.game.maxFinishedRunsPerUser
            );

            const updatedProfile = await this.playerRepository.findOrCreateByUserId(validUserId);
            const progress = calculateLevelProgress(updatedProfile.totalXp);

            return {
                runId: completedRun.id,
                missionId: completedRun.missionId,
                status: "completed",
                rewardStatus: finalRewardStatus,
                xpGranted: xpToGrant,
                cosmeticsGranted: cosmeticsToGrant,
                progress,
                message:
                    finalRewardStatus === "granted"
                        ? `Mission réussie ! +${xpToGrant} XP attribués.`
                        : "Mission réussie ! (Récompense déjà perçue précédemment)",
            };
        } catch (error) {
            await this.gameRepository.releaseRunLock(run.id, lockToken).catch(() => {});
            throw error;
        }
    }
}

