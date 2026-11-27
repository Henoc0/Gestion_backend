import { afterEach, describe, it, mock } from "node:test";
import assert from "node:assert";
import type { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import { config } from "../config/env.js";
import { UserModel } from "../user/user.model.js";
import { authMiddleware } from "./auth.middleware.js";

function createMockResponse() {
    let statusCode = 200;
    let body: unknown;
    const res = {
        status(code: number) {
            statusCode = code;
            return res;
        },
        json(payload: unknown) {
            body = payload;
            return res;
        },
    } as unknown as Response;

    return {
        res,
        getStatus: () => statusCode,
        getBody: () => body,
    };
}

describe("authMiddleware", () => {
    afterEach(() => {
        mock.restoreAll();
    });

    it("rejette un token valide dépourvu d'identifiant utilisateur (401)", async () => {
        const token = jwt.sign({ foo: "bar" }, config.jwt.secret, { expiresIn: "1h" });
        const req = {
            get: () => `Bearer ${token}`,
        } as unknown as Request;
        const { res, getStatus } = createMockResponse();
        const next = mock.fn() as unknown as NextFunction;

        await authMiddleware(req, res, next);

        assert.strictEqual(getStatus(), 401);
        assert.strictEqual((next as any).mock.calls.length, 0);
    });

    it("rejette un token dont l'identifiant utilisateur n'est pas un ObjectId valide (401)", async () => {
        const token = jwt.sign({ id: "not-an-object-id" }, config.jwt.secret, { expiresIn: "1h" });
        const req = {
            get: () => `Bearer ${token}`,
        } as unknown as Request;
        const { res, getStatus } = createMockResponse();
        const next = mock.fn() as unknown as NextFunction;

        await authMiddleware(req, res, next);

        assert.strictEqual(getStatus(), 401);
        assert.strictEqual((next as any).mock.calls.length, 0);
    });

    it("rejette l'accès si le compte utilisateur n'existe plus en base (401)", async () => {
        const validId = new mongoose.Types.ObjectId().toString();
        const token = jwt.sign({ id: validId }, config.jwt.secret, { expiresIn: "1h" });

        const leanMock = mock.fn(async () => null);
        const selectMock = mock.fn(() => ({ lean: leanMock }));
        mock.method(UserModel, "findById", () => ({ select: selectMock }));

        const req = {
            get: () => `Bearer ${token}`,
        } as unknown as Request;
        const { res, getStatus } = createMockResponse();
        const next = mock.fn() as unknown as NextFunction;

        await authMiddleware(req, res, next);

        assert.strictEqual(getStatus(), 401);
        assert.strictEqual((next as any).mock.calls.length, 0);
    });

    it("rejette l'accès si le compte utilisateur est désactivé (401)", async () => {
        const validId = new mongoose.Types.ObjectId().toString();
        const token = jwt.sign({ id: validId }, config.jwt.secret, { expiresIn: "1h" });

        const leanMock = mock.fn(async () => ({ _id: validId, isActive: false }));
        const selectMock = mock.fn(() => ({ lean: leanMock }));
        mock.method(UserModel, "findById", () => ({ select: selectMock }));

        const req = {
            get: () => `Bearer ${token}`,
        } as unknown as Request;
        const { res, getStatus } = createMockResponse();
        const next = mock.fn() as unknown as NextFunction;

        await authMiddleware(req, res, next);

        assert.strictEqual(getStatus(), 401);
        assert.strictEqual((next as any).mock.calls.length, 0);
    });

    it("bloque avec 503 si la base est indisponible lors de la vérification du compte", async () => {
        const validId = new mongoose.Types.ObjectId().toString();
        const token = jwt.sign({ id: validId }, config.jwt.secret, { expiresIn: "1h" });

        const dbError = new Error("Topology was destroyed");
        dbError.name = "MongoServerSelectionError";
        const leanMock = mock.fn(async () => {
            throw dbError;
        });
        const selectMock = mock.fn(() => ({ lean: leanMock }));
        mock.method(UserModel, "findById", () => ({ select: selectMock }));
        mock.method(console, "error", () => {});

        const req = {
            get: () => `Bearer ${token}`,
        } as unknown as Request;
        const { res, getStatus } = createMockResponse();
        const next = mock.fn() as unknown as NextFunction;

        await authMiddleware(req, res, next);

        assert.strictEqual(getStatus(), 503);
        assert.strictEqual((next as any).mock.calls.length, 0);
    });

    it("bloque avec 500 si la lecture du compte échoue de façon inattendue", async () => {
        const validId = new mongoose.Types.ObjectId().toString();
        const token = jwt.sign({ id: validId }, config.jwt.secret, { expiresIn: "1h" });

        const leanMock = mock.fn(async () => {
            throw new Error("Unexpected read failure");
        });
        const selectMock = mock.fn(() => ({ lean: leanMock }));
        mock.method(UserModel, "findById", () => ({ select: selectMock }));
        mock.method(console, "error", () => {});

        const req = {
            get: () => `Bearer ${token}`,
        } as unknown as Request;
        const { res, getStatus } = createMockResponse();
        const next = mock.fn() as unknown as NextFunction;

        await authMiddleware(req, res, next);

        assert.strictEqual(getStatus(), 500);
        assert.strictEqual((next as any).mock.calls.length, 0);
    });

    it("laisse passer si le compte existe et est actif", async () => {
        const validId = new mongoose.Types.ObjectId().toString();
        const token = jwt.sign({ id: validId }, config.jwt.secret, { expiresIn: "1h" });

        const leanMock = mock.fn(async () => ({ _id: validId, isActive: true }));
        const selectMock = mock.fn(() => ({ lean: leanMock }));
        mock.method(UserModel, "findById", () => ({ select: selectMock }));

        const req = {
            get: () => `Bearer ${token}`,
        } as unknown as Request;
        const { res } = createMockResponse();
        const next = mock.fn() as unknown as NextFunction;

        await authMiddleware(req, res, next);

        assert.strictEqual((next as any).mock.calls.length, 1);
    });
});

