import type { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import { config } from "../config/env.js";
import { verifyToken } from "../common/utils.js";
import { UserModel } from "../user/user.model.js";

const authPattern = /^bearer\s+.+/i;

const DB_UNAVAILABLE_ERRORS = new Set([
    "MongoServerSelectionError",
    "MongoNetworkError",
    "MongoNetworkTimeoutError",
]);

// Authorization: Bearer <token>
export const authMiddleware = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const authHeader = req.get("Authorization") || "";
    if (!authHeader?.match(authPattern)) {
        res.status(401).json({
            success: false,
            error: "Invalid authorization header. Expected format is: Bearer <token>",
        });
        return;
    }

    const token = authHeader.split(" ")[1]?.trim();

    if (!token) {
        res.status(401).json({ success: false, error: "Token missing" });
        return;
    }

    try {
        const decoded = await verifyToken<Record<string, unknown>>(token, config.jwt.secret);
        req.user = decoded as any;
    } catch (err) {
        if (err instanceof jwt.TokenExpiredError) {
            res.status(401).json({ success: false, error: "Token expired" });
            return;
        }
        if (err instanceof jwt.JsonWebTokenError) {
            res.status(401).json({ success: false, error: "Invalid token" });
            return;
        }
        console.error("Unexpected auth error:", err);
        res.status(500).json({ success: false, error: "Internal server error" });
        return;
    }

    // Vérification explicite de l'identifiant et de l'existence/état du compte en base
    const rawUserId = req.user?.id || req.user?.userId || req.user?._id || req.user?.sub;
    if (typeof rawUserId !== "string" || rawUserId.trim() === "") {
        res.status(401).json({ success: false, error: "Invalid token payload" });
        return;
    }

    const userId = rawUserId.trim();
    if (!mongoose.isValidObjectId(userId)) {
        res.status(401).json({ success: false, error: "Invalid user identifier in token" });
        return;
    }

    try {
        const user = await UserModel.findById(userId).select("isActive").lean();
        if (!user) {
            res.status(401).json({ success: false, error: "Compte utilisateur introuvable" });
            return;
        }
        if (!user.isActive) {
            res.status(401).json({ success: false, error: "Ce compte a été désactivé" });
            return;
        }
    } catch (dbErr: unknown) {
        const errName = dbErr instanceof Error ? dbErr.name : "";
        if (errName === "CastError") {
            res.status(401).json({ success: false, error: "Invalid user identifier in token" });
            return;
        }
        if (DB_UNAVAILABLE_ERRORS.has(errName)) {
            console.error("Auth database unavailable:", dbErr);
            res.status(503).json({ success: false, error: "Service temporarily unavailable" });
            return;
        }
        console.error("Auth account verification error:", dbErr);
        res.status(500).json({ success: false, error: "Internal server error" });
        return;
    }

    return next();
};