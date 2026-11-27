import { ConflictError } from "../common/errors.js";
import { config } from "../config/env.js";
import { MissionRewardModel, type RewardDeliveryStatus } from "./mission-reward.model.js";
import { MissionRunModel, type MissionRewardStatus } from "./mission-run.model.js";
import type { IGameRepository, MissionRewardRecord, MissionRun, RewardClaimResult } from "./game.types.js";

function computeRunExpiresAt(): Date {
    return new Date(Date.now() + config.game.runRetentionDays * 24 * 60 * 60 * 1000);
}

function toMissionReward(doc: {
    _id: unknown;
    userId: unknown;
    missionId: string;
    runId: unknown;
    xpGranted: number;
    cosmeticsGranted?: string[];
    deliveryStatus?: RewardDeliveryStatus;
    rewardedAt: Date;
    appliedAt?: Date;
}): MissionRewardRecord {
    const record: MissionRewardRecord = {
        id: String(doc._id),
        userId: String(doc.userId),
        missionId: doc.missionId,
        runId: String(doc.runId),
        xpGranted: doc.xpGranted ?? 0,
        cosmeticsGranted: Array.isArray(doc.cosmeticsGranted) ? [...doc.cosmeticsGranted] : [],
        deliveryStatus: doc.deliveryStatus ?? "applied",
        rewardedAt: doc.rewardedAt,
    };

    if (doc.appliedAt) {
        record.appliedAt = doc.appliedAt;
    }

    return record;
}

function toMissionRun(doc: {
    _id: unknown;
    userId: unknown;
    missionId: string;
    version: number;
    status: "started" | "completed" | "abandoned";
    startedAt: Date;
    completedAt?: Date;
    resultSummary?: Record<string, unknown>;
    rewardStatus: MissionRewardStatus;
    grantedXp?: number;
    grantedCosmetics?: string[];
    createdAt?: Date;
    updatedAt?: Date;
}): MissionRun {
    const run: MissionRun = {
        id: String(doc._id),
        userId: String(doc.userId),
        missionId: doc.missionId,
        version: doc.version,
        status: doc.status,
        startedAt: doc.startedAt,
        rewardStatus: doc.rewardStatus,
    };

    if (doc.completedAt) run.completedAt = doc.completedAt;
    if (doc.resultSummary) run.resultSummary = doc.resultSummary;
    if (doc.grantedXp !== undefined) run.grantedXp = doc.grantedXp;
    if (doc.grantedCosmetics) run.grantedCosmetics = doc.grantedCosmetics;
    if (doc.createdAt) run.createdAt = doc.createdAt;
    if (doc.updatedAt) run.updatedAt = doc.updatedAt;

    return run;
}

export const gameRepository: IGameRepository = {
    async findActiveRunByUserId(userId: string): Promise<MissionRun | null> {
        const doc = await MissionRunModel.findOne({
            userId,
            status: "started",
        })
            .sort({ startedAt: -1 })
            .lean();

        return doc ? toMissionRun(doc) : null;
    },

    async findRunById(runId: string): Promise<MissionRun | null> {
        const doc = await MissionRunModel.findById(runId).lean();
        return doc ? toMissionRun(doc) : null;
    },

    async createRun(data: { userId: string; missionId: string; version: number }): Promise<MissionRun> {
        try {
            const doc = await MissionRunModel.create({
                userId: data.userId,
                missionId: data.missionId,
                version: data.version,
                status: "started",
                startedAt: new Date(),
                rewardStatus: "pending",
            });

            return toMissionRun(doc.toObject());
        } catch (error: any) {
            if (error?.code === 11000) {
                throw new ConflictError("Une tentative active existe déjà pour ce joueur");
            }
            throw error;
        }
    },

    async abandonRun(runId: string): Promise<boolean> {
        const now = new Date();
        const res = await MissionRunModel.findByIdAndUpdate(runId, {
            $set: {
                status: "abandoned",
                completedAt: now,
                expiresAt: computeRunExpiresAt(),
            },
            $unset: {
                completingToken: "",
                completingAt: "",
            },
        });
        return res !== null;
    },

    async abandonOtherActiveRuns(userId: string, exceptRunId?: string): Promise<number> {
        const query: Record<string, unknown> = {
            userId,
            status: "started",
        };
        if (exceptRunId) {
            query._id = { $ne: exceptRunId };
        }
        const now = new Date();
        const res = await MissionRunModel.updateMany(query, {
            $set: {
                status: "abandoned",
                completedAt: now,
                expiresAt: computeRunExpiresAt(),
            },
            $unset: {
                completingToken: "",
                completingAt: "",
            },
        });
        return res.modifiedCount;
    },

    async acquireRunLock(
        runId: string,
        userId: string,
        token: string,
        leaseMs: number = 30_000
    ): Promise<boolean> {
        const now = new Date();
        const staleBefore = new Date(now.getTime() - leaseMs);
        const doc = await MissionRunModel.findOneAndUpdate(
            {
                _id: runId,
                userId,
                status: "started",
                $or: [
                    { completingAt: null },
                    { completingAt: { $exists: false } },
                    { completingAt: { $lt: staleBefore } },
                ],
            },
            {
                $set: {
                    completingToken: token,
                    completingAt: now,
                },
            },
            { new: true }
        ).lean();

        return doc !== null;
    },

    async releaseRunLock(runId: string, token: string): Promise<void> {
        await MissionRunModel.updateOne(
            {
                _id: runId,
                status: "started",
                completingToken: token,
            },
            {
                $unset: {
                    completingToken: "",
                    completingAt: "",
                },
            }
        );
    },

    /**
     * Clôture atomique de la tentative.
     * La condition { _id: runId, userId, status: "started" } garantit qu'une tentative
     * ne peut JAMAIS être clôturée deux fois en simultané ou séquentiellement.
     */
    async completeRunAtomically(
        runId: string,
        userId: string,
        data: {
            resultSummary: Record<string, unknown>;
            rewardStatus: MissionRewardStatus;
            grantedXp: number;
            grantedCosmetics: string[];
            completedAt: Date;
        },
        expectedLockToken?: string
    ): Promise<MissionRun | null> {
        const filter: Record<string, unknown> = {
            _id: runId,
            userId,
            status: "started",
        };
        if (expectedLockToken) {
            filter.completingToken = expectedLockToken;
        }

        const doc = await MissionRunModel.findOneAndUpdate(
            filter,
            {
                $set: {
                    status: "completed",
                    resultSummary: data.resultSummary,
                    rewardStatus: data.rewardStatus,
                    grantedXp: data.grantedXp,
                    grantedCosmetics: data.grantedCosmetics,
                    completedAt: data.completedAt,
                    expiresAt: computeRunExpiresAt(),
                },
                $unset: {
                    completingToken: "",
                    completingAt: "",
                },
            },
            { new: true }
        ).lean();

        return doc ? toMissionRun(doc) : null;
    },

    async hasUserReceivedReward(userId: string, missionId: string): Promise<boolean> {
        const exists = await MissionRewardModel.exists({
            userId,
            missionId,
            deliveryStatus: { $ne: "pending" },
        });
        return exists !== null;
    },

    /**
     * Réserve ou récupère le reçu de récompense de façon atomique.
     * En cas de doublon (11000) alors que l'attribution est restée "pending" (échec partiel précédent),
     * retourne `pending_recovery` pour permettre une reprise garantie des XP et cosmétiques.
     */
    async claimOrGetReward(data: {
        userId: string;
        missionId: string;
        runId: string;
        xpGranted: number;
        cosmeticsGranted: string[];
    }): Promise<RewardClaimResult> {
        try {
            const doc = await MissionRewardModel.create({
                userId: data.userId,
                missionId: data.missionId,
                runId: data.runId,
                xpGranted: data.xpGranted,
                cosmeticsGranted: data.cosmeticsGranted,
                deliveryStatus: "pending",
                rewardedAt: new Date(),
            });
            return {
                state: "claimed",
                reward: toMissionReward(doc.toObject()),
            };
        } catch (error: any) {
            if (error?.code !== 11000) {
                throw error;
            }

            const existing = await MissionRewardModel.findOne({
                userId: data.userId,
                missionId: data.missionId,
            }).lean();

            if (!existing) {
                throw error;
            }

            let reward = toMissionReward(existing);

            if (reward.deliveryStatus === "pending") {
                if (reward.runId !== data.runId) {
                    const previousRun = await MissionRunModel.findById(reward.runId)
                        .select("status")
                        .lean();
                    if (!previousRun || previousRun.status !== "started") {
                        const adopted = await MissionRewardModel.findOneAndUpdate(
                            { _id: existing._id, deliveryStatus: "pending" },
                            {
                                $set: {
                                    runId: data.runId,
                                    xpGranted: data.xpGranted,
                                    cosmeticsGranted: data.cosmeticsGranted,
                                },
                            },
                            { new: true }
                        ).lean();
                        if (adopted) {
                            reward = toMissionReward(adopted);
                        }
                    }
                }
                return { state: "pending_recovery", reward };
            }

            return { state: "already_applied", reward };
        }
    },

    async markRewardApplied(rewardId: string): Promise<void> {
        await MissionRewardModel.updateOne(
            { _id: rewardId, deliveryStatus: { $ne: "applied" } },
            {
                $set: {
                    deliveryStatus: "applied",
                    appliedAt: new Date(),
                },
            }
        );
    },

    /**
     * Enregistre la récompense de façon atomique.
     * Grâce à l'index unique composé { userId: 1, missionId: 1 }, toute tentative concurrente
     * échoue immédiatement avec une erreur code 11000 et renvoie false.
     */
    async recordRewardAtomically(data: {
        userId: string;
        missionId: string;
        runId: string;
        xpGranted: number;
        cosmeticsGranted: string[];
    }): Promise<boolean> {
        const result = await this.claimOrGetReward(data);
        return result.state === "claimed";
    },

    async getRewardedMissionIds(userId: string): Promise<string[]> {
        const rewards = await MissionRewardModel.find({
            userId,
            deliveryStatus: { $ne: "pending" },
        })
            .select("missionId")
            .lean();
        return rewards.map((r) => r.missionId);
    },

    async countCompletedRuns(userId: string): Promise<number> {
        return MissionRunModel.countDocuments({ userId, status: "completed" });
    },

    async pruneOldFinishedRuns(
        userId: string,
        maxToKeep: number = config.game.maxFinishedRunsPerUser
    ): Promise<number> {
        const safeKeep = Math.max(0, Math.floor(maxToKeep));
        const staleDocs = await MissionRunModel.find({
            userId,
            status: { $in: ["completed", "abandoned"] },
        })
            .sort({ completedAt: -1, updatedAt: -1, _id: -1 })
            .skip(safeKeep)
            .select("_id")
            .lean();

        if (staleDocs.length === 0) {
            return 0;
        }

        const res = await MissionRunModel.deleteMany({
            _id: { $in: staleDocs.map((d) => d._id) },
            status: { $in: ["completed", "abandoned"] },
        });
        return res.deletedCount ?? 0;
    },
};

export default gameRepository;

