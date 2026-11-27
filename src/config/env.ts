import dotenv from "dotenv";

dotenv.config();

/**
 * Module de configuration centralisé.
 * Valide et exporte les variables d'environnement de manière fortement typée.
 */
export const config = {
    port: Number(process.env.PORT) || 3000,
    nodeEnv: process.env.NODE_ENV || "development",
    db: {
        name: process.env.DB_NAME || "",
        username: process.env.DB_USERNAME || "",
        password: process.env.DB_PASSWORD || "",
        uri: process.env.MONGO_DB_URI || "",
    },
    jwt: {
        secret: process.env.SECRET_JWT_TOKEN || "",
        expiresIn: process.env.JWT_EXPIRES_IN || "20m",
    },
    bcrypt: {
        saltRounds: Number(process.env.BCRYPT_SALT_ROUNDS) || 10,
    },
    game: {
        runRetentionDays: Math.max(1, Number(process.env.GAME_RUN_RETENTION_DAYS) || 30),
        maxFinishedRunsPerUser: Math.max(1, Number(process.env.GAME_MAX_FINISHED_RUNS_PER_USER) || 50),
        startRateLimitWindowMs: Math.max(1000, Number(process.env.GAME_START_RATE_LIMIT_WINDOW_MS) || 60_000),
        startRateLimitMax: Math.max(1, Number(process.env.GAME_START_RATE_LIMIT_MAX) || 15),
        completeRateLimitWindowMs: Math.max(1000, Number(process.env.GAME_COMPLETE_RATE_LIMIT_WINDOW_MS) || 60_000),
        completeRateLimitMax: Math.max(1, Number(process.env.GAME_COMPLETE_RATE_LIMIT_MAX) || 15),
    },
} as const;

// Validation au démarrage pour garantir que l'application ne tourne pas avec des clés critiques manquantes
if (!config.jwt.secret) {
    throw new Error("❌ CRITICAL: SECRET_JWT_TOKEN is not defined in environment variables");
}

