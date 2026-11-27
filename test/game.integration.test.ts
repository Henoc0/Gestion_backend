import { after, afterEach, before, beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert";
import express, { type Express } from "express";
import request from "supertest";
import { createApp } from "../src/app.js";
import { createGameRouter } from "../src/game/game.routes.js";
import { gameRepository } from "../src/game/game.repository.js";
import { MissionRewardModel } from "../src/game/mission-reward.model.js";
import { MissionRunModel } from "../src/game/mission-run.model.js";
import { errorHandler } from "../src/middlewares/error.middleware.js";
import { PlayerProfileModel } from "../src/player/player-profile.model.js";
import { UserModel } from "../src/user/user.model.js";
import { setupTestDB, teardownTestDB } from "./helpers/db.helper.js";

describe("SkillQuest /game & sécurité (intégration MongoDB)", () => {
    let app: Express;

    before(async () => {
        await setupTestDB();
        await Promise.all([
            UserModel.init(),
            PlayerProfileModel.init(),
            MissionRunModel.init(),
            MissionRewardModel.init(),
        ]);
        app = createApp();
    });

    after(async () => {
        await teardownTestDB();
    });

    beforeEach(async () => {
        await Promise.all([
            UserModel.deleteMany({}),
            PlayerProfileModel.deleteMany({}),
            MissionRunModel.deleteMany({}),
            MissionRewardModel.deleteMany({}),
        ]);
        mock.method(console, "error", () => {});
    });

    afterEach(() => {
        mock.restoreAll();
    });

    async function registerAndLogin(email = "player@test.com"): Promise<{ token: string; userId: string }> {
        const reg = await request(app).post("/auth/register").send({
            name: "Player One",
            email,
            password: "Password1!",
        });
        assert.strictEqual(reg.status, 201);

        const login = await request(app).post("/auth/login").send({
            email,
            password: "Password1!",
        });
        assert.strictEqual(login.status, 200);
        return {
            token: login.body.token as string,
            userId: String(reg.body.data.id),
        };
    }

    async function backdateRun(runId: string, secondsAgo = 15): Promise<void> {
        await MissionRunModel.updateOne(
            { _id: runId },
            { $set: { startedAt: new Date(Date.now() - secondsAgo * 1000) } }
        );
    }

    it("fiabilise l'attribution des récompenses : reprise garantie après échec pendant le crédit XP", async () => {
        const { token, userId } = await registerAndLogin("recovery@test.com");

        const startRes = await request(app)
            .post("/game/missions/mission-1-beacons/start")
            .set("Authorization", `Bearer ${token}`);
        assert.strictEqual(startRes.status, 201);
        const runId = startRes.body.data.run.id as string;
        await backdateRun(runId, 15);

        // Simule une erreur MongoDB au moment d'ajouter les XP sur PlayerProfile
        let failFirstAttempt = true;
        const originalFindOneAndUpdate = PlayerProfileModel.findOneAndUpdate.bind(PlayerProfileModel);
        mock.method(PlayerProfileModel, "findOneAndUpdate", function (filter: any, update: any, options: any) {
            if (failFirstAttempt && update?.$inc?.totalXp) {
                failFirstAttempt = false;
                throw new Error("Simulated XP credit failure");
            }
            return originalFindOneAndUpdate(filter, update, options);
        });

        const firstTry = await request(app)
            .post(`/game/runs/${runId}/complete`)
            .set("Authorization", `Bearer ${token}`)
            .send({
                durationSeconds: 15,
                collectedItemIds: ["beacon-alpha", "beacon-beta", "beacon-gamma"],
            });
        assert.strictEqual(firstTry.status, 500);

        // Vérifie que le reçu est bien resté en "pending" et la tentative toujours "started"
        const pendingReward = await MissionRewardModel.findOne({ userId, missionId: "mission-1-beacons" }).lean();
        assert.strictEqual(pendingReward?.deliveryStatus, "pending");
        const runAfterFail = await MissionRunModel.findById(runId).lean();
        assert.strictEqual(runAfterFail?.status, "started");

        // Nouvel essai : la récompense DOIT être reprise et créditée (100 XP)
        const retryTry = await request(app)
            .post(`/game/runs/${runId}/complete`)
            .set("Authorization", `Bearer ${token}`)
            .send({
                durationSeconds: 15,
                collectedItemIds: ["beacon-alpha", "beacon-beta", "beacon-gamma"],
            });
        assert.strictEqual(retryTry.status, 200);
        assert.strictEqual(retryTry.body.data.rewardStatus, "granted");
        assert.strictEqual(retryTry.body.data.xpGranted, 100);
        assert.strictEqual(retryTry.body.data.progress.totalXp, 100);

        const appliedReward = await MissionRewardModel.findOne({ userId, missionId: "mission-1-beacons" }).lean();
        assert.strictEqual(appliedReward?.deliveryStatus, "applied");
    });

    it("progression complète : Mission 1 (100 XP) + Mission 2 (300 XP) = 400 XP (Niveau 3) -> débloque Mission 3", async () => {
        const { token } = await registerAndLogin("progression@test.com");

        // Mission 1 -> +100 XP (Niveau 2)
        const start1 = await request(app)
            .post("/game/missions/mission-1-beacons/start")
            .set("Authorization", `Bearer ${token}`);
        assert.strictEqual(start1.status, 201);
        await backdateRun(start1.body.data.run.id, 10);

        const complete1 = await request(app)
            .post(`/game/runs/${start1.body.data.run.id}/complete`)
            .set("Authorization", `Bearer ${token}`)
            .send({
                durationSeconds: 10,
                collectedItemIds: ["beacon-alpha", "beacon-beta", "beacon-gamma"],
            });
        assert.strictEqual(complete1.status, 200);
        assert.strictEqual(complete1.body.data.progress.currentLevel, 2);

        // Mission 2 -> +300 XP => 400 XP (Niveau 3)
        const start2 = await request(app)
            .post("/game/missions/mission-2-sequence/start")
            .set("Authorization", `Bearer ${token}`);
        assert.strictEqual(start2.status, 201);
        await backdateRun(start2.body.data.run.id, 10);

        const complete2 = await request(app)
            .post(`/game/runs/${start2.body.data.run.id}/complete`)
            .set("Authorization", `Bearer ${token}`)
            .send({
                durationSeconds: 10,
                completedSequence: ["node-A", "node-C", "node-B"],
            });
        assert.strictEqual(complete2.status, 200);
        assert.strictEqual(complete2.body.data.xpGranted, 300);
        assert.strictEqual(complete2.body.data.progress.totalXp, 400);
        assert.strictEqual(complete2.body.data.progress.currentLevel, 3);

        // Mission 3 doit maintenant être accessible et jouable
        const start3 = await request(app)
            .post("/game/missions/mission-3-extraction/start")
            .set("Authorization", `Bearer ${token}`);
        assert.strictEqual(start3.status, 201);
        await backdateRun(start3.body.data.run.id, 12);

        const complete3 = await request(app)
            .post(`/game/runs/${start3.body.data.run.id}/complete`)
            .set("Authorization", `Bearer ${token}`)
            .send({
                durationSeconds: 12,
                collectedItemIds: ["data-core-omega"],
                reachedExtractionZone: "extraction-zone-omega",
            });
        assert.strictEqual(complete3.status, 200);
        assert.strictEqual(complete3.body.data.xpGranted, 300);
        assert.strictEqual(complete3.body.data.progress.totalXp, 700);
    });

    it("garantit une seule tentative active par joueur en base et garde l'historique cohérent lors d'une clôture concurrente", async () => {
        const { token, userId } = await registerAndLogin("concurrency@test.com");

        // Deux démarrages simultanés -> une seule tentative active créée en base
        const [startA, startB] = await Promise.all([
            request(app).post("/game/missions/mission-1-beacons/start").set("Authorization", `Bearer ${token}`),
            request(app).post("/game/missions/mission-1-beacons/start").set("Authorization", `Bearer ${token}`),
        ]);

        assert.ok(startA.status === 200 || startA.status === 201);
        assert.ok(startB.status === 200 || startB.status === 201);

        const activeRuns = await MissionRunModel.find({ userId, status: "started" }).lean();
        assert.strictEqual(activeRuns.length, 1);
        const runId = String(activeRuns[0]!._id);

        await backdateRun(runId, 15);

        // Deux clôtures simultanées sur la même tentative
        const payload = {
            durationSeconds: 15,
            collectedItemIds: ["beacon-alpha", "beacon-beta", "beacon-gamma"],
        };
        const [compA, compB] = await Promise.all([
            request(app).post(`/game/runs/${runId}/complete`).set("Authorization", `Bearer ${token}`).send(payload),
            request(app).post(`/game/runs/${runId}/complete`).set("Authorization", `Bearer ${token}`).send(payload),
        ]);

        assert.strictEqual(compA.status, 200);
        assert.strictEqual(compB.status, 200);

        const grantedCounts = [compA.body.data.xpGranted, compB.body.data.xpGranted].sort((a, b) => a - b);
        assert.deepStrictEqual(grantedCounts, [0, 100]);

        // L'historique en base et le profil joueur doivent tous deux indiquer 100 XP
        const completedRun = await MissionRunModel.findById(runId).lean();
        assert.strictEqual(completedRun?.status, "completed");
        assert.strictEqual(completedRun?.rewardStatus, "granted");
        assert.strictEqual(completedRun?.grantedXp, 100);
        assert.ok(completedRun?.expiresAt instanceof Date);

        const profile = await PlayerProfileModel.findOne({ userId }).lean();
        assert.strictEqual(profile?.totalXp, 100);
    });

    it("applique strictement la validation des types, identifiants, tailles de listes et apparence", async () => {
        const { token } = await registerAndLogin("validation@test.com");

        const badAppearances = [
            {},
            { characterId: 123 },
            { characterId: "" },
            { characterId: "cadet-scout", totalXp: 9999 },
        ];
        for (const body of badAppearances) {
            const res = await request(app)
                .patch("/game/me/appearance")
                .set("Authorization", `Bearer ${token}`)
                .send(body);
            assert.strictEqual(res.status, 400);
        }

        const startRes = await request(app)
            .post("/game/missions/mission-1-beacons/start")
            .set("Authorization", `Bearer ${token}`);
        const runId = startRes.body.data.run.id as string;

        const invalidRunIdRes = await request(app)
            .post("/game/runs/not-an-objectid/complete")
            .set("Authorization", `Bearer ${token}`)
            .send({ durationSeconds: 15 });
        assert.strictEqual(invalidRunIdRes.status, 400);

        const badCompletions = [
            { durationSeconds: "15" },
            { durationSeconds: -1 },
            { durationSeconds: 15, collectedItemIds: "beacon-alpha" },
            { durationSeconds: 15, collectedItemIds: [123] },
            { durationSeconds: 15, collectedItemIds: Array.from({ length: 51 }, (_, i) => `item-${i}`) },
            { durationSeconds: 15, reachedExtractionZone: 42 },
            { durationSeconds: 15, extraHack: true },
        ];
        for (const body of badCompletions) {
            const res = await request(app)
                .post(`/game/runs/${runId}/complete`)
                .set("Authorization", `Bearer ${token}`)
                .send(body);
            assert.strictEqual(res.status, 400);
        }
    });

    it("rejette les requêtes d'un compte supprimé ou désactivé dans authMiddleware", async () => {
        const { token: deletedToken, userId: deletedUserId } = await registerAndLogin("deleted@test.com");
        await UserModel.deleteOne({ _id: deletedUserId });

        const deletedRes = await request(app)
            .get("/game/me")
            .set("Authorization", `Bearer ${deletedToken}`);
        assert.strictEqual(deletedRes.status, 401);

        const { token: disabledToken, userId: disabledUserId } = await registerAndLogin("disabled@test.com");
        await UserModel.updateOne({ _id: disabledUserId }, { $set: { isActive: false } });

        const disabledRes = await request(app)
            .get("/game/me")
            .set("Authorization", `Bearer ${disabledToken}`);
        assert.strictEqual(disabledRes.status, 401);
    });

    it("limite les démarrages/clôtures via rate limiting (429) et purge les anciennes tentatives terminées", async () => {
        const { token, userId } = await registerAndLogin("ratelimit@test.com");

        const limitedApp = express();
        limitedApp.use(express.json());
        limitedApp.use("/game", createGameRouter({ startMax: 2, completeMax: 2 }));
        limitedApp.use(errorHandler);

        const r1 = await request(limitedApp)
            .post("/game/missions/mission-1-beacons/start")
            .set("Authorization", `Bearer ${token}`);
        const r2 = await request(limitedApp)
            .post("/game/missions/mission-1-beacons/start")
            .set("Authorization", `Bearer ${token}`);
        const r3 = await request(limitedApp)
            .post("/game/missions/mission-1-beacons/start")
            .set("Authorization", `Bearer ${token}`);

        assert.ok(r1.status < 400);
        assert.ok(r2.status < 400);
        assert.strictEqual(r3.status, 429);

        // Test de la politique de conservation : création de plusieurs tentatives terminées puis purge
        const activeRunId = r1.body.data.run.id as string;
        await MissionRunModel.insertMany([
            {
                userId,
                missionId: "mission-1-beacons",
                version: 1,
                status: "abandoned",
                startedAt: new Date(Date.now() - 100_000),
                completedAt: new Date(Date.now() - 90_000),
                expiresAt: new Date(Date.now() + 86_400_000),
                rewardStatus: "pending",
            },
            {
                userId,
                missionId: "mission-1-beacons",
                version: 1,
                status: "abandoned",
                startedAt: new Date(Date.now() - 80_000),
                completedAt: new Date(Date.now() - 70_000),
                expiresAt: new Date(Date.now() + 86_400_000),
                rewardStatus: "pending",
            },
            {
                userId,
                missionId: "mission-1-beacons",
                version: 1,
                status: "completed",
                startedAt: new Date(Date.now() - 60_000),
                completedAt: new Date(Date.now() - 50_000),
                expiresAt: new Date(Date.now() + 86_400_000),
                rewardStatus: "granted",
                grantedXp: 100,
            },
        ]);

        const deleted = await gameRepository.pruneOldFinishedRuns(userId, 1);
        assert.strictEqual(deleted, 2);

        const remainingFinished = await MissionRunModel.countDocuments({
            userId,
            status: { $in: ["completed", "abandoned"] },
        });
        assert.strictEqual(remainingFinished, 1);

        // La tentative active ne doit jamais être supprimée par la purge
        const activeStillThere = await MissionRunModel.findById(activeRunId).lean();
        assert.strictEqual(activeStillThere?.status, "started");
    });
});

