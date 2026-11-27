import { Router, type Request } from "express";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { config } from "../config/env.js";
import { authMiddleware } from "../middlewares/auth.middleware.js";
import { playerRepository } from "../player/player.repository.js";
import { GameController } from "./game.controller.js";
import { gameRepository } from "./game.repository.js";
import { GameService } from "./game.service.js";

export interface GameRouterRateLimitOptions {
    startWindowMs?: number;
    startMax?: number;
    completeWindowMs?: number;
    completeMax?: number;
}

function getRateLimitKey(req: Request): string {
    const user = req.user;
    const userId = user?.id || user?.userId || user?._id || user?.sub;
    if (typeof userId === "string" && userId.trim() !== "") {
        return `user:${userId.trim()}`;
    }
    return ipKeyGenerator(req.ip ?? "127.0.0.1");
}

function createActionRateLimiter(windowMs: number, limit: number, actionLabel: string) {
    return rateLimit({
        windowMs,
        limit,
        keyGenerator: getRateLimitKey,
        standardHeaders: true,
        legacyHeaders: false,
        message: {
            success: false,
            error: `Trop de tentatives de ${actionLabel}. Veuillez patienter avant de réessayer.`,
        },
    });
}

export function createGameRouter(options: GameRouterRateLimitOptions = {}): Router {
    const gameService = new GameService(gameRepository, playerRepository);
    const gameController = new GameController(gameService);

    const startMissionLimiter = createActionRateLimiter(
        options.startWindowMs ?? config.game.startRateLimitWindowMs,
        options.startMax ?? config.game.startRateLimitMax,
        "démarrage de mission"
    );

    const completeRunLimiter = createActionRateLimiter(
        options.completeWindowMs ?? config.game.completeRateLimitWindowMs,
        options.completeMax ?? config.game.completeRateLimitMax,
        "clôture de mission"
    );

    const router = Router();

    // Toutes les routes /game sont protégées par JWT
    router.use(authMiddleware);

    // Profil consolidé et gestion de l'apparence
    router.get("/me", gameController.getMe);
    router.patch("/me/appearance", gameController.updateAppearance);

    // Missions et cycle de jeu (écritures critiques protégées par rate limiting)
    router.get("/missions", gameController.getMissions);
    router.post("/missions/:id/start", startMissionLimiter, gameController.startMission);
    router.post("/runs/:id/complete", completeRunLimiter, gameController.completeRun);

    return router;
}

const gameRouter = createGameRouter();

export { gameRouter };
export default gameRouter;

