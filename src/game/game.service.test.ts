import { beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert";
import { GameService } from "./game.service.js";
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from "../common/errors.js";
import type { IGameRepository, MissionRewardRecord, MissionRun } from "./game.types.js";
import type { IPlayerRepository, PlayerProfile } from "../player/player.types.js";

describe("SkillQuest - GameService", () => {
    let gameRepository: IGameRepository;
    let playerRepository: IPlayerRepository;
    let service: GameService;

    const mockProfileLevel1: PlayerProfile = {
        id: "profile-1",
        userId: "player-alpha",
        characterId: "cadet-scout",
        totalXp: 0, // Niveau 1
        unlockedItems: ["badge-pioneer"],
    };

    const mockProfileLevel2: PlayerProfile = {
        id: "profile-1",
        userId: "player-alpha",
        characterId: "cadet-scout",
        totalXp: 150, // Niveau 2 (seuil 100)
        unlockedItems: ["badge-pioneer"],
    };

    const createMockRun = (overrides?: Partial<MissionRun>): MissionRun => ({
        id: "run-101",
        userId: "player-alpha",
        missionId: "mission-1-beacons",
        version: 1,
        status: "started",
        startedAt: new Date(Date.now() - 10000), // démarré il y a 10s
        rewardStatus: "pending",
        ...overrides,
    });

    const createMockReward = (overrides?: Partial<MissionRewardRecord>): MissionRewardRecord => ({
        id: "reward-101",
        userId: "player-alpha",
        missionId: "mission-1-beacons",
        runId: "run-101",
        xpGranted: 100,
        cosmeticsGranted: ["visor-neon-blue"],
        deliveryStatus: "pending",
        rewardedAt: new Date(),
        ...overrides,
    });

    beforeEach(() => {
        gameRepository = {
            findActiveRunByUserId: mock.fn(async () => null),
            findRunById: mock.fn(),
            createRun: mock.fn(async (data: { userId: string; missionId: string; version: number }) =>
                createMockRun({ userId: data.userId, missionId: data.missionId, version: data.version })
            ),
            abandonRun: mock.fn(async () => true),
            abandonOtherActiveRuns: mock.fn(async () => 1),
            acquireRunLock: mock.fn(async () => true),
            releaseRunLock: mock.fn(async () => undefined),
            completeRunAtomically: mock.fn(async (_id, _u, data) =>
                createMockRun({
                    status: "completed",
                    completedAt: data.completedAt,
                    rewardStatus: data.rewardStatus,
                    grantedXp: data.grantedXp,
                    grantedCosmetics: data.grantedCosmetics,
                })
            ),
            hasUserReceivedReward: mock.fn(async () => false),
            claimOrGetReward: mock.fn(async (data) => ({
                state: "claimed" as const,
                reward: createMockReward({
                    userId: data.userId,
                    missionId: data.missionId,
                    runId: data.runId,
                    xpGranted: data.xpGranted,
                    cosmeticsGranted: data.cosmeticsGranted,
                }),
            })),
            markRewardApplied: mock.fn(async () => undefined),
            recordRewardAtomically: mock.fn(async () => true),
            getRewardedMissionIds: mock.fn(async () => []),
            countCompletedRuns: mock.fn(async () => 0),
            pruneOldFinishedRuns: mock.fn(async () => 0),
        } as unknown as IGameRepository;

        playerRepository = {
            findByUserId: mock.fn(),
            findOrCreateByUserId: mock.fn(async () => ({ ...mockProfileLevel1 })),
            updateCharacter: mock.fn(async (_u, charId) => ({
                ...mockProfileLevel1,
                characterId: charId,
            })),
            addXp: mock.fn(async (_u, delta) => ({
                ...mockProfileLevel1,
                totalXp: mockProfileLevel1.totalXp + delta,
            })),
            unlockItem: mock.fn(async (_u, item) => ({
                ...mockProfileLevel1,
                unlockedItems: [...mockProfileLevel1.unlockedItems, item],
            })),
            applyMissionReward: mock.fn(async (_u, _key, delta, items) => ({
                ...mockProfileLevel1,
                totalXp: mockProfileLevel1.totalXp + delta,
                unlockedItems: [...new Set([...mockProfileLevel1.unlockedItems, ...items])],
            })),
        } as unknown as IPlayerRepository;

        service = new GameService(gameRepository, playerRepository);
    });

    describe("getGameMe & Isolation des joueurs", () => {
        it("renvoie la vue consolidée avec progression et apparences débloquées", async () => {
            const data = await service.getGameMe("player-alpha");

            assert.strictEqual(data.profile.userId, "player-alpha");
            assert.strictEqual(data.progress.currentLevel, 1);
            assert.strictEqual(data.activeCharacter?.id, "cadet-scout");
            assert.ok(data.availableCharacters.some((c) => c.id === "cadet-scout"));
            // cyber-runner est niveau 2, donc indisponible pour un joueur niveau 1
            assert.ok(!data.availableCharacters.some((c) => c.id === "cyber-runner"));
        });

        it("isole strictement les données entre deux joueurs différents", async () => {
            (playerRepository.findOrCreateByUserId as unknown as ReturnType<typeof mock.fn>).mock.mockImplementation(
                async (uid: string) => ({
                    ...mockProfileLevel1,
                    userId: uid,
                    totalXp: uid === "player-beta" ? 500 : 0,
                })
            );

            const resAlpha = await service.getGameMe("player-alpha");
            const resBeta = await service.getGameMe("player-beta");

            assert.strictEqual(resAlpha.profile.userId, "player-alpha");
            assert.strictEqual(resAlpha.progress.currentLevel, 1);

            assert.strictEqual(resBeta.profile.userId, "player-beta");
            assert.strictEqual(resBeta.progress.currentLevel, 3); // 500 XP = Niveau 3
        });
    });

    describe("updateAppearance", () => {
        it("rejette la sélection d'un personnage verrouillé pour le niveau du joueur", async () => {
            await assert.rejects(
                async () => service.updateAppearance("player-alpha", { characterId: "cyber-runner" }),
                (err: unknown) => err instanceof ForbiddenError
            );
        });

        it("accepte la modification d'apparence lorsque le niveau requis est atteint", async () => {
            (playerRepository.findOrCreateByUserId as unknown as ReturnType<typeof mock.fn>).mock.mockImplementation(
                async () => ({ ...mockProfileLevel2 })
            );

            const result = await service.updateAppearance("player-alpha", { characterId: "cyber-runner" });
            assert.strictEqual(result.profile.userId, "player-alpha");
            assert.strictEqual((playerRepository.updateCharacter as any).mock.calls.length, 1);
        });
    });

    describe("getMissions & Sécurité du catalogue", () => {
        it("ne divulgue JAMAIS les secrets de validation aux clients", async () => {
            const missions = await service.getMissions("player-alpha");

            for (const m of missions) {
                assert.strictEqual((m as any).validationSecrets, undefined);
                assert.ok(m.title);
                assert.ok(m.state);
            }
        });

        it("catégorise correctement l'état des missions (available vs locked)", async () => {
            const missions = await service.getMissions("player-alpha");

            const mission1 = missions.find((m) => m.id === "mission-1-beacons");
            const mission2 = missions.find((m) => m.id === "mission-2-sequence");

            assert.strictEqual(mission1?.state, "available"); // minLevel 1
            assert.strictEqual(mission2?.state, "locked"); // minLevel 2
        });

        it("marque la mission en 'already_rewarded' si le joueur a déjà touché la récompense", async () => {
            (gameRepository.getRewardedMissionIds as unknown as ReturnType<typeof mock.fn>).mock.mockImplementation(
                async () => ["mission-1-beacons"]
            );

            const missions = await service.getMissions("player-alpha");
            const m1 = missions.find((m) => m.id === "mission-1-beacons");

            assert.strictEqual(m1?.state, "already_rewarded");
        });
    });

    describe("startMission & Règle des tentatives actives", () => {
        it("refuse le démarrage d'une mission inconnue", async () => {
            await assert.rejects(
                async () => service.startMission("player-alpha", "unknown-mission"),
                (err: unknown) => err instanceof NotFoundError
            );
        });

        it("refuse le démarrage d'une mission verrouillée", async () => {
            await assert.rejects(
                async () => service.startMission("player-alpha", "mission-2-sequence"),
                (err: unknown) => err instanceof ForbiddenError
            );
        });

        it("démarre une nouvelle tentative lorsqu'aucune tentative n'est active", async () => {
            const result = await service.startMission("player-alpha", "mission-1-beacons");

            assert.strictEqual(result.isResume, false);
            assert.strictEqual(result.run.missionId, "mission-1-beacons");
            assert.strictEqual(result.mission.state, "in_progress");
        });

        it("reprend la tentative active existante si le joueur relance la même mission (idempotence)", async () => {
            const existingRun = createMockRun({ id: "run-existing", missionId: "mission-1-beacons" });
            (gameRepository.findActiveRunByUserId as unknown as ReturnType<typeof mock.fn>).mock.mockImplementation(
                async () => existingRun
            );

            const result = await service.startMission("player-alpha", "mission-1-beacons");

            assert.strictEqual(result.isResume, true);
            assert.strictEqual(result.run.id, "run-existing");
            assert.strictEqual((gameRepository.createRun as any).mock.calls.length, 0);
        });

        it("abandonne l'ancienne tentative active si le joueur commence une autre mission", async () => {
            (playerRepository.findOrCreateByUserId as unknown as ReturnType<typeof mock.fn>).mock.mockImplementation(
                async () => ({ ...mockProfileLevel2 })
            );

            const activeRunM1 = createMockRun({ id: "run-m1", missionId: "mission-1-beacons" });
            (gameRepository.findActiveRunByUserId as unknown as ReturnType<typeof mock.fn>).mock.mockImplementation(
                async () => activeRunM1
            );

            const result = await service.startMission("player-alpha", "mission-2-sequence");

            assert.strictEqual(result.isResume, false);
            assert.strictEqual((gameRepository.abandonOtherActiveRuns as any).mock.calls.length, 1);
            assert.strictEqual(result.run.missionId, "mission-2-sequence");
        });
    });

    describe("completeRun & Prévention stricte des doubles récompenses", () => {
        it("refuse la clôture si la tentative n'existe pas", async () => {
            (gameRepository.findRunById as unknown as ReturnType<typeof mock.fn>).mock.mockImplementation(
                async () => null
            );

            await assert.rejects(
                async () => service.completeRun("player-alpha", "invalid-id", { durationSeconds: 15 }),
                (err: unknown) => err instanceof NotFoundError
            );
        });

        it("refuse la clôture d'une tentative appartenant à un autre joueur", async () => {
            const foreignRun = createMockRun({ userId: "pirate-user" });
            (gameRepository.findRunById as unknown as ReturnType<typeof mock.fn>).mock.mockImplementation(
                async () => foreignRun
            );

            await assert.rejects(
                async () => service.completeRun("player-alpha", foreignRun.id, { durationSeconds: 15 }),
                (err: unknown) => err instanceof ForbiddenError
            );
        });

        it("rejette les résultats trop rapides (anti-triche / cohérence durée serveur)", async () => {
            const freshRun = createMockRun({
                startedAt: new Date(), // commencé il y a 0 seconde
            });
            (gameRepository.findRunById as unknown as ReturnType<typeof mock.fn>).mock.mockImplementation(
                async () => freshRun
            );

            await assert.rejects(
                async () => service.completeRun("player-alpha", freshRun.id, { durationSeconds: 1 }),
                (err: unknown) => err instanceof BadRequestError
            );
        });

        it("rejette les objectifs incomplets (balises manquantes)", async () => {
            const run = createMockRun();
            (gameRepository.findRunById as unknown as ReturnType<typeof mock.fn>).mock.mockImplementation(
                async () => run
            );

            await assert.rejects(
                async () =>
                    service.completeRun("player-alpha", run.id, {
                        durationSeconds: 15,
                        collectedItemIds: ["beacon-alpha"], // il manque beta et gamma
                    }),
                (err: unknown) => err instanceof BadRequestError
            );
        });

        it("valide la mission et attribue les récompenses lors d'une première complétion légitime", async () => {
            const run = createMockRun();
            (gameRepository.findRunById as unknown as ReturnType<typeof mock.fn>).mock.mockImplementation(
                async () => run
            );

            const result = await service.completeRun("player-alpha", run.id, {
                durationSeconds: 15,
                collectedItemIds: ["beacon-alpha", "beacon-beta", "beacon-gamma"],
            });

            assert.strictEqual(result.status, "completed");
            assert.strictEqual(result.rewardStatus, "granted");
            assert.strictEqual(result.xpGranted, 100);
            assert.ok(result.cosmeticsGranted.includes("visor-neon-blue"));

            // Vérifie l'application atomique et la confirmation du reçu
            assert.strictEqual((playerRepository.applyMissionReward as any).mock.calls.length, 1);
            assert.strictEqual((gameRepository.markRewardApplied as any).mock.calls.length, 1);
        });

        it("double clôture séquentielle : renvoie un statut stable sans recréditer d'XP", async () => {
            const alreadyCompletedRun = createMockRun({
                status: "completed",
                rewardStatus: "granted",
                grantedXp: 100,
            });
            (gameRepository.findRunById as unknown as ReturnType<typeof mock.fn>).mock.mockImplementation(
                async () => alreadyCompletedRun
            );

            const result = await service.completeRun("player-alpha", alreadyCompletedRun.id, {
                durationSeconds: 15,
            });

            assert.strictEqual(result.status, "completed");
            assert.strictEqual(result.rewardStatus, "granted");
            assert.strictEqual(result.xpGranted, 0); // 0 XP additionnel
            assert.strictEqual((playerRepository.applyMissionReward as any).mock.calls.length, 0);
        });

        it("clôtures concurrentes sur la même tentative : la requête concurrente attend le verrou et ne casse pas l'historique", async () => {
            const startedRun = createMockRun();
            const settledRun = createMockRun({
                status: "completed",
                rewardStatus: "granted",
                grantedXp: 100,
                grantedCosmetics: ["visor-neon-blue"],
            });

            let calls = 0;
            (gameRepository.findRunById as unknown as ReturnType<typeof mock.fn>).mock.mockImplementation(
                async () => {
                    calls += 1;
                    return calls === 1 ? startedRun : settledRun;
                }
            );
            (gameRepository.acquireRunLock as unknown as ReturnType<typeof mock.fn>).mock.mockImplementation(
                async () => false
            );

            const result = await service.completeRun("player-alpha", startedRun.id, {
                durationSeconds: 15,
                collectedItemIds: ["beacon-alpha", "beacon-beta", "beacon-gamma"],
            });

            assert.strictEqual(result.status, "completed");
            assert.strictEqual(result.rewardStatus, "granted");
            assert.strictEqual(result.xpGranted, 0);
            assert.strictEqual((playerRepository.applyMissionReward as any).mock.calls.length, 0);
            assert.strictEqual((gameRepository.completeRunAtomically as any).mock.calls.length, 0);
        });

        it("tentative distincte sur une mission déjà récompensée : 0 XP et statut already_granted", async () => {
            const secondRun = createMockRun({ id: "run-second" });
            (gameRepository.findRunById as unknown as ReturnType<typeof mock.fn>).mock.mockImplementation(
                async () => secondRun
            );
            (gameRepository.claimOrGetReward as unknown as ReturnType<typeof mock.fn>).mock.mockImplementation(
                async () => ({
                    state: "already_applied",
                    reward: createMockReward({
                        runId: "run-first",
                        deliveryStatus: "applied",
                    }),
                })
            );

            const result = await service.completeRun("player-alpha", secondRun.id, {
                durationSeconds: 15,
                collectedItemIds: ["beacon-alpha", "beacon-beta", "beacon-gamma"],
            });

            assert.strictEqual(result.status, "completed");
            assert.strictEqual(result.rewardStatus, "already_granted");
            assert.strictEqual(result.xpGranted, 0);
            assert.strictEqual((playerRepository.applyMissionReward as any).mock.calls.length, 0);
        });

        it("fiabilisation : reprend l'attribution des XP et cosmétiques si un essai précédent a échoué après création du reçu pending", async () => {
            const run = createMockRun();
            (gameRepository.findRunById as unknown as ReturnType<typeof mock.fn>).mock.mockImplementation(
                async () => run
            );

            let shouldFailXp = true;
            (playerRepository.applyMissionReward as unknown as ReturnType<typeof mock.fn>).mock.mockImplementation(
                async (_u: string, _k: string, delta: number, items: string[]) => {
                    if (shouldFailXp) {
                        throw new Error("Transient DB error during XP credit");
                    }
                    return {
                        ...mockProfileLevel1,
                        totalXp: delta,
                        unlockedItems: [...mockProfileLevel1.unlockedItems, ...items],
                    };
                }
            );

            // 1er essai : erreur pendant applyMissionReward -> le verrou est relâché et le run n'est PAS terminé
            await assert.rejects(
                async () =>
                    service.completeRun("player-alpha", run.id, {
                        durationSeconds: 15,
                        collectedItemIds: ["beacon-alpha", "beacon-beta", "beacon-gamma"],
                    }),
                /Transient DB error/
            );
            assert.strictEqual((gameRepository.releaseRunLock as any).mock.calls.length, 1);
            assert.strictEqual((gameRepository.completeRunAtomically as any).mock.calls.length, 0);

            // 2e essai : claimOrGetReward retourne pending_recovery
            shouldFailXp = false;
            (gameRepository.claimOrGetReward as unknown as ReturnType<typeof mock.fn>).mock.mockImplementation(
                async () => ({
                    state: "pending_recovery",
                    reward: createMockReward({ runId: run.id, deliveryStatus: "pending" }),
                })
            );

            const retryResult = await service.completeRun("player-alpha", run.id, {
                durationSeconds: 15,
                collectedItemIds: ["beacon-alpha", "beacon-beta", "beacon-gamma"],
            });

            assert.strictEqual(retryResult.status, "completed");
            assert.strictEqual(retryResult.rewardStatus, "granted");
            assert.strictEqual(retryResult.xpGranted, 100);
            assert.ok(retryResult.cosmeticsGranted.includes("visor-neon-blue"));
            assert.strictEqual((gameRepository.markRewardApplied as any).mock.calls.length, 1);
        });
    });

    describe("Progression vers la mission 3, versionning, conflits et validation stricte", () => {
        it("mission 2 accorde 300 XP (100 + 300 = 400 XP -> niveau 3) pour débloquer la mission 3", async () => {
            const profileAfterM1: PlayerProfile = { ...mockProfileLevel1, totalXp: 100 };
            const profileAfterM2: PlayerProfile = { ...mockProfileLevel1, totalXp: 400 };
            let currentXp = 100;

            (playerRepository.findOrCreateByUserId as unknown as ReturnType<typeof mock.fn>).mock.mockImplementation(
                async () => (currentXp >= 400 ? profileAfterM2 : profileAfterM1)
            );
            (playerRepository.applyMissionReward as unknown as ReturnType<typeof mock.fn>).mock.mockImplementation(
                async (_u: string, _k: string, delta: number) => {
                    currentXp += delta;
                    return { ...mockProfileLevel1, totalXp: currentXp };
                }
            );

            const m2Run = createMockRun({
                id: "run-m2",
                missionId: "mission-2-sequence",
                version: 1,
            });
            (gameRepository.findRunById as unknown as ReturnType<typeof mock.fn>).mock.mockImplementation(
                async () => m2Run
            );

            const resM2 = await service.completeRun("player-alpha", m2Run.id, {
                durationSeconds: 10,
                completedSequence: ["node-A", "node-C", "node-B"],
            });

            assert.strictEqual(resM2.xpGranted, 300);
            assert.strictEqual(resM2.progress.totalXp, 400);
            assert.strictEqual(resM2.progress.currentLevel, 3);

            const missions = await service.getMissions("player-alpha");
            const mission3 = missions.find((m) => m.id === "mission-3-extraction");
            assert.strictEqual(mission3?.state, "available");
        });

        it("rejette la clôture d'une tentative dont la version diffère du catalogue et l'abandonne", async () => {
            const outdatedRun = createMockRun({ version: 99 });
            (gameRepository.findRunById as unknown as ReturnType<typeof mock.fn>).mock.mockImplementation(
                async () => outdatedRun
            );

            await assert.rejects(
                async () =>
                    service.completeRun("player-alpha", outdatedRun.id, {
                        durationSeconds: 15,
                        collectedItemIds: ["beacon-alpha", "beacon-beta", "beacon-gamma"],
                    }),
                (err: unknown) => err instanceof ConflictError
            );
            assert.strictEqual((gameRepository.abandonRun as any).mock.calls.length, 1);
        });

        it("startMission : abandonne une tentative active d'une ancienne version au lieu de la reprendre", async () => {
            const outdatedActiveRun = createMockRun({ id: "run-old-ver", version: 0 });
            (gameRepository.findActiveRunByUserId as unknown as ReturnType<typeof mock.fn>).mock.mockImplementation(
                async () => outdatedActiveRun
            );

            const res = await service.startMission("player-alpha", "mission-1-beacons");
            assert.strictEqual(res.isResume, false);
            assert.strictEqual((gameRepository.abandonRun as any).mock.calls.length, 1);
            assert.strictEqual((gameRepository.createRun as any).mock.calls.length, 1);
        });

        it("startMission : gère un conflit 11000 lors de deux démarrages simultanés sur la même mission", async () => {
            const concurrentRun = createMockRun({ id: "run-concurrent" });
            let activeCalls = 0;
            (gameRepository.findActiveRunByUserId as unknown as ReturnType<typeof mock.fn>).mock.mockImplementation(
                async () => {
                    activeCalls += 1;
                    return activeCalls === 1 ? null : concurrentRun;
                }
            );
            (gameRepository.createRun as unknown as ReturnType<typeof mock.fn>).mock.mockImplementation(
                async () => {
                    throw new ConflictError("Duplicate active run");
                }
            );

            const res = await service.startMission("player-alpha", "mission-1-beacons");
            assert.strictEqual(res.isResume, true);
            assert.strictEqual(res.run.id, "run-concurrent");
        });

        it("valide strictement les champs d'apparence et les entrées de clôture", async () => {
            await assert.rejects(
                async () => service.updateAppearance("player-alpha", {} as any),
                (err: unknown) => err instanceof BadRequestError
            );
            await assert.rejects(
                async () => service.updateAppearance("player-alpha", { characterId: 123 as any }),
                (err: unknown) => err instanceof BadRequestError
            );
            await assert.rejects(
                async () =>
                    service.updateAppearance("player-alpha", {
                        characterId: "cadet-scout",
                        totalXp: 9999,
                    } as any),
                (err: unknown) => err instanceof BadRequestError
            );

            await assert.rejects(
                async () =>
                    service.completeRun("player-alpha", "run-101", {
                        durationSeconds: "15" as any,
                    }),
                (err: unknown) => err instanceof BadRequestError
            );
            await assert.rejects(
                async () =>
                    service.completeRun("player-alpha", "run-101", {
                        durationSeconds: 15,
                        collectedItemIds: Array.from({ length: 51 }, (_, i) => `item-${i}`),
                    }),
                (err: unknown) => err instanceof BadRequestError
            );
            await assert.rejects(
                async () =>
                    service.completeRun("player-alpha", "run-101", {
                        durationSeconds: 15,
                        collectedItemIds: [123 as any],
                    }),
                (err: unknown) => err instanceof BadRequestError
            );
            await assert.rejects(
                async () =>
                    service.completeRun("player-alpha", "run-101", {
                        durationSeconds: 15,
                        extraField: "hack",
                    } as any),
                (err: unknown) => err instanceof BadRequestError
            );
        });
    });
});

