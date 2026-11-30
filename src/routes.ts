import { existsSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import express, { Express, NextFunction, Request, Response } from "express";
import { AgentManager } from "./agentManager.js";
import { AgentHealthService } from "./agentHealth.js";
import { sealEnvelope } from "./agentCrypto.js";
import { AdminAuth } from "./auth.js";
import { assertSafeDeletePath } from "./checkoutCleanup.js";
import { countBindMountsInsidePath, hasUnsafeRelativeBindMounts } from "./composeInspection.js";
import { writeControllerBackup } from "./configAutoBackup.js";
import { ConfigStore, maskSecretValue, maskToken } from "./configStore.js";
import { DeploymentAlreadyRunningError, DeploymentRecord, DeploymentStore } from "./deploymentStore.js";
import { DeploymentService } from "./deploymentService.js";
import { EventBus } from "./eventBus.js";
import { defaultProjectPath, GlobalSettingsStore, normalizeGlobalSettings } from "./globalSettingsStore.js";
import { ControllerKeyState } from "./keyStore.js";
import { logger } from "./logger.js";
import { AppDatabase, ControllerStateBackup } from "./database.js";
import { browseContainerPath } from "./pathBrowser.js";
import { runProjectPreflight } from "./projectPreflight.js";
import { parseProjectComposeImport, renderProjectComposeExport } from "./projectComposeTransfer.js";
import { RuntimeOperationStore } from "./runtimeOperationStore.js";
import { RuntimeStatusStreamHub } from "./runtimeStatusStreams.js";
import { NotificationService } from "./notificationService.js";
import { NotificationStore } from "./notificationStore.js";
import { fetchInfisicalSecrets, InfisicalSecretReference, listInfisicalSecretNames, normalizeInfisicalSecretPath, normalizeInfisicalSecretReference } from "./infisicalSecrets.js";
import { inspectInfisicalWebhookSignature } from "./infisicalWebhook.js";
import { ServerStore } from "./serverStore.js";
import { ReleaseStore } from "./releaseStore.js";
import { verifySignatureDetailed } from "./signature.js";
import { collectSystemMetrics } from "./systemMetrics.js";
import { ContainerAction, ContainerLogs, DeleteProjectPayload, GlobalSettings, GlobalSettingsPayload, ProjectEnvironmentSecret, ProjectInfisicalSettings, ProjectPayload, ProjectReleaseSnapshot, ProjectSettings, RuntimeServiceAction, ScaleToZeroSettings, ServerPayload, TraefikAffectedProject, TraefikDefaultsPayload, VaultSecretPayload } from "./types.js";
import { ScaleToZeroController } from "./scaleToZero.js";
import { VaultSecretStore } from "./vaultSecretStore.js";
import { normalizeProjectName, normalizeRepositoryUrl, normalizeTraefikSettings } from "./validation.js";
import { resolveWebhookProject, webhookProjectCandidates, webhookRequestsSkipDeploy } from "./webhookResolver.js";
import { WebhookStore } from "./webhookStore.js";
import { ProjectMcpTokenStore } from "./projectMcpTokenStore.js";

/**
 * Dependencies required by the HTTP route layer.
 */
export interface RouteDependencies {
    adminAuth: AdminAuth;
    database: AppDatabase;
    configStore: ConfigStore;
    deploymentService: DeploymentService;
    deploymentStore: DeploymentStore;
    projectMcpTokenStore: ProjectMcpTokenStore;
    releaseStore: ReleaseStore;
    webhookStore: WebhookStore;
    notificationStore: NotificationStore;
    runtimeOperationStore: RuntimeOperationStore;
    globalSettingsStore: GlobalSettingsStore;
    agentManager: AgentManager;
    controllerKeys: ControllerKeyState;
    serverStore: ServerStore;
    vaultSecretStore: VaultSecretStore;
    runtimeStatusStreams: RuntimeStatusStreamHub;
    agentHealth: AgentHealthService;
    eventBus: EventBus;
    notificationService: NotificationService;
    scaleToZeroController: ScaleToZeroController;
}

/**
 * Registers all HTTP routes for the controller API and Angular frontend.
 */
export function registerRoutes(app: Express, dependencies: RouteDependencies) {
    const { adminAuth, database, configStore, deploymentService, deploymentStore, projectMcpTokenStore, releaseStore, webhookStore, notificationStore, runtimeOperationStore, globalSettingsStore, agentManager, controllerKeys, serverStore, vaultSecretStore, runtimeStatusStreams, agentHealth, eventBus, notificationService } = dependencies;

    registerScaleToZeroWakeRoute(app, { configStore, globalSettingsStore, scaleToZeroController: dependencies.scaleToZeroController });

    app.get("/health", (req: Request, res: Response) => {
        res.status(200).send("I am alive");
    });

    app.get("/api/auth/status", (req: Request, res: Response) => {
        res.json(adminAuth.status());
    });

    app.post("/api/auth/login", (req: Request, res: Response) => {
        const token = typeof req.body.token === "string" ? req.body.token : "";
        if (!adminAuth.login(token)) {
            res.status(401).json({ error: "Invalid admin token." });
            return;
        }

        res.json({ authenticated: true, token: adminAuth.required ? token : "" });
    });

    app.use("/api/settings", adminAuth.requireAuth);
    app.use("/api/projects", adminAuth.requireAuth);
    app.use("/api/infisical", adminAuth.requireAuth);
    app.use("/api/servers", adminAuth.requireAuth);
    app.use("/api/containers", adminAuth.requireAuth);
    app.use("/api/secrets", adminAuth.requireAuth);

    registerSettingsRoutes(app, { database, globalSettingsStore, eventBus, notificationService, notificationStore });
    registerSecretRoutes(app, { vaultSecretStore });
    registerServerRoutes(app, { serverStore, configStore, controllerKeys, agentManager, globalSettingsStore, agentHealth, eventBus });
    registerContainerRoutes(app, { serverStore, agentManager });
    registerProjectRoutes(app, { configStore, deploymentService, deploymentStore, projectMcpTokenStore, releaseStore, webhookStore, runtimeOperationStore, globalSettingsStore, agentManager, vaultSecretStore, runtimeStatusStreams, scaleToZeroController: dependencies.scaleToZeroController, eventBus });
    registerInfisicalRoutes(app, { configStore });
    registerWebhookRoute(app, { configStore, deploymentService, webhookStore });
    registerCiDeployRoute(app, { configStore, deploymentService });
    registerFrontendRoutes(app);
}

/**
 * Registers global settings read/write endpoints.
 */
function registerSettingsRoutes(app: Express, dependencies: Pick<RouteDependencies, "database" | "globalSettingsStore" | "eventBus" | "notificationService" | "notificationStore">) {
    const { database, globalSettingsStore, eventBus, notificationService, notificationStore } = dependencies;

    app.get("/api/settings", (req: Request, res: Response) => {
        res.json(publicGlobalSettings(globalSettingsStore.readSettings()));
    });

    app.put("/api/settings", (req: Request, res: Response) => {
        try {
            const settings = globalSettingsStore.writeSettings(req.body as GlobalSettingsPayload);
            res.json(publicGlobalSettings(settings));
        } catch (error) {
            res.status(400).json({ error: error instanceof Error ? error.message : "Could not save global settings." });
        }
    });

    app.post("/api/settings/notifications/test", async (req: Request, res: Response) => {
        try {
            res.json(await notificationService.sendTest(typeof req.body.channelId === "string" ? req.body.channelId : undefined));
        } catch (error) {
            res.status(400).json({ error: error instanceof Error ? error.message : "Could not send test notification." });
        }
    });

    app.get("/api/settings/notifications/history", (req: Request, res: Response) => {
        const limit = typeof req.query.limit === "string" ? Number(req.query.limit) : 100;
        res.json(notificationStore.list(Number.isFinite(limit) ? limit : 100));
    });

    app.get("/api/settings/backup", (req: Request, res: Response) => {
        try {
            const backup = database.exportBackup();
            res.setHeader("content-disposition", `attachment; filename="deploy-backup-${backup.createdAt.slice(0, 10)}.json"`);
            res.json(backup);
        } catch (error) {
            res.status(400).json({ error: error instanceof Error ? error.message : "Could not export backup." });
        }
    });

    app.post("/api/settings/backup/test", (req: Request, res: Response) => {
        try {
            const settings = normalizeGlobalSettings({ ...globalSettingsStore.readSettings(), ...(req.body as GlobalSettingsPayload) });
            const result = writeControllerBackup(database.exportBackup(), settings.autoBackupPath);
            res.json({ ok: true, ...result });
        } catch (error) {
            res.status(400).json({ error: error instanceof Error ? error.message : "Could not write test backup." });
        }
    });

    app.get("/api/settings/paths/browse", (req: Request, res: Response) => {
        try {
            const path = typeof req.query.path === "string" ? req.query.path : "/";
            res.json(browseContainerPath(path));
        } catch (error) {
            res.status(400).json({ error: error instanceof Error ? error.message : "Could not browse path." });
        }
    });

    app.post("/api/settings/backup/restore", (req: Request, res: Response) => {
        try {
            database.restoreBackup(req.body as ControllerStateBackup);
            eventBus.publish({ type: "servers.updated", changedAt: new Date().toISOString() });
            eventBus.publish({ type: "projects.updated", changedAt: new Date().toISOString() });
            res.json({ restored: true, restartRecommended: Boolean(req.body?.keys?.controllerKeys) });
        } catch (error) {
            res.status(400).json({ error: error instanceof Error ? error.message : "Could not restore backup." });
        }
    });
}

/**
 * Registers central vault secret endpoints.
 */
function registerSecretRoutes(app: Express, dependencies: Pick<RouteDependencies, "vaultSecretStore">) {
    const { vaultSecretStore } = dependencies;

    app.get("/api/secrets", (req: Request, res: Response) => {
        try {
            const namespace = typeof req.query.namespace === "string" ? req.query.namespace : undefined;
            res.json(vaultSecretStore.list(namespace));
        } catch (error) {
            res.status(400).json({ error: error instanceof Error ? error.message : "Could not load secrets." });
        }
    });

    app.post("/api/secrets", (req: Request, res: Response) => {
        try {
            const secret = vaultSecretStore.create(req.body as VaultSecretPayload);
            res.status(201).json(secret);
        } catch (error) {
            res.status(400).json({ error: error instanceof Error ? error.message : "Could not create secret." });
        }
    });

    app.put("/api/secrets/:id", (req: Request, res: Response) => {
        try {
            const secretId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
            const payload = req.body as VaultSecretPayload;
            const { value, ...metadata } = payload;
            const secret = vaultSecretStore.update(secretId, {
                ...metadata,
                ...(value?.trim() ? { value } : {})
            });
            res.json(secret);
        } catch (error) {
            res.status(400).json({ error: error instanceof Error ? error.message : "Could not update secret." });
        }
    });

    app.delete("/api/secrets/:id", (req: Request, res: Response) => {
        try {
            const secretId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
            res.json(vaultSecretStore.delete(secretId));
        } catch (error) {
            res.status(400).json({ error: error instanceof Error ? error.message : "Could not delete secret." });
        }
    });
}

/**
 * Registers target-server read endpoints.
 */
function registerServerRoutes(app: Express, dependencies: Pick<RouteDependencies, "serverStore" | "configStore" | "controllerKeys" | "agentManager" | "globalSettingsStore" | "agentHealth" | "eventBus">) {
    const { serverStore, configStore, controllerKeys, agentManager, globalSettingsStore, agentHealth, eventBus } = dependencies;

    app.get("/api/servers", async (req: Request, res: Response) => {
        await agentHealth.refreshLocal();
        res.json(serverStore.list());
    });

    app.get("/api/servers/:id/capabilities", async (req: Request, res: Response) => {
        try {
            const serverId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
            const server = serverStore.get(serverId);
            if (!server) {
                res.status(404).json({ error: "Server does not exist." });
                return;
            }

            if (req.query.refresh !== "true" && server.capabilities) {
                res.json(server.capabilities);
                return;
            }

            const system = server.kind === "local" ? await collectSystemMetrics() : server.capabilities?.system;
            const capabilities = {
                docker: await agentManager.getClient(serverId).inspectDocker(),
                traefik: await agentManager.getClient(serverId).detectTraefik(globalSettingsStore.readSettings()),
                ...(system ? { system } : {})
            };
            serverStore.updateCapabilities(serverId, capabilities);
            res.json(capabilities);
        } catch (error) {
            res.status(400).json({ error: error instanceof Error ? error.message : "Could not inspect server capabilities." });
        }
    });

    app.get("/api/servers/:id/paths/browse", async (req: Request, res: Response) => {
        try {
            const serverId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
            const server = serverStore.get(serverId);
            if (!server) {
                res.status(404).json({ error: "Server does not exist." });
                return;
            }

            const path = typeof req.query.path === "string" ? req.query.path : "/";
            res.json(await agentManager.getClient(serverId).browsePath(path));
        } catch (error) {
            res.status(400).json({ error: error instanceof Error ? error.message : "Could not browse host path." });
        }
    });

    app.get("/api/servers/:id/traefik/backup", async (req: Request, res: Response) => {
        try {
            const serverId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
            const server = serverStore.get(serverId);
            if (!server) {
                res.status(404).json({ error: "Server does not exist." });
                return;
            }

            const backup = await agentManager.getClient(serverId).backupTraefik(serverId, globalSettingsStore.readSettings());
            res.json(backup);
        } catch (error) {
            res.status(400).json({ error: error instanceof Error ? error.message : "Could not export Traefik backup." });
        }
    });

    app.get("/api/servers/:id/traefik/validate", async (req: Request, res: Response) => {
        try {
            const serverId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
            const server = serverStore.get(serverId);
            if (!server) {
                res.status(404).json({ error: "Server does not exist." });
                return;
            }

            const validation = await agentManager.getClient(serverId).validateTraefik(serverId, globalSettingsStore.readSettings());
            res.json(validation);
        } catch (error) {
            res.status(400).json({ error: error instanceof Error ? error.message : "Could not validate Traefik config." });
        }
    });

    app.get("/api/servers/:id/traefik/impact", async (req: Request, res: Response) => {
        try {
            const serverId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
            const server = serverStore.get(serverId);
            if (!server) {
                res.status(404).json({ error: "Server does not exist." });
                return;
            }

            const settings = globalSettingsStore.readSettings();
            const projects = buildTraefikImpactProjects(configStore.readConfig(), serverId, settings);
            res.json({
                serverId,
                checkedAt: new Date().toISOString(),
                defaults: {
                    network: settings.defaultTraefikNetwork,
                    entryPoints: settings.defaultTraefikEntryPoints,
                    certResolver: settings.defaultTraefikCertResolver
                },
                projectCount: projects.length,
                projects
            });
        } catch (error) {
            res.status(400).json({ error: error instanceof Error ? error.message : "Could not preview Traefik impact." });
        }
    });

    app.post("/api/servers/:id/traefik/defaults", async (req: Request, res: Response) => {
        try {
            const serverId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
            const server = serverStore.get(serverId);
            if (!server) {
                res.status(404).json({ error: "Server does not exist." });
                return;
            }

            const payload = normalizeTraefikDefaultsPayload(req.body as TraefikDefaultsPayload);
            const currentSettings = globalSettingsStore.readSettings();
            const nextSettings = {
                ...currentSettings,
                defaultTraefikNetwork: payload.network || currentSettings.defaultTraefikNetwork,
                defaultTraefikEntryPoints: payload.entryPoints || currentSettings.defaultTraefikEntryPoints,
                defaultTraefikCertResolver: payload.certResolver || currentSettings.defaultTraefikCertResolver
            };

            let applyResult = null;
            if (payload.applyToServer) {
                applyResult = await agentManager.getClient(serverId).applyTraefikDefaults(serverId, nextSettings, payload);
            }

            globalSettingsStore.writeSettings(nextSettings);
            const capabilities = {
                docker: await agentManager.getClient(serverId).inspectDocker(),
                traefik: await agentManager.getClient(serverId).detectTraefik(nextSettings),
                ...(server.kind === "local" ? { system: await collectSystemMetrics() } : server.capabilities?.system ? { system: server.capabilities.system } : {})
            };
            const updatedServer = serverStore.updateCapabilities(serverId, capabilities);
            eventBus.publish({ type: "server.health", server: updatedServer ?? server });

            res.json({
                settings: nextSettings,
                applyResult,
                server: updatedServer
            });
        } catch (error) {
            res.status(400).json({ error: error instanceof Error ? error.message : "Could not update Traefik defaults." });
        }
    });

    app.post("/api/servers/:id/health", async (req: Request, res: Response) => {
        try {
            const serverId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
            const server = serverStore.get(serverId);
            if (!server) {
                res.status(404).json({ error: "Server does not exist." });
                return;
            }

            res.json(await agentHealth.refreshServer(server.id));
        } catch (error) {
            res.status(400).json({ error: error instanceof Error ? error.message : "Could not refresh server health." });
        }
    });

    app.post("/api/servers", (req: Request, res: Response) => {
        try {
            void createRemoteServer(req.body as ServerPayload, serverStore, agentHealth, eventBus, res);
        } catch (error) {
            res.status(400).json({ error: error instanceof Error ? error.message : "Could not create server." });
        }
    });

    app.put("/api/servers/:id", (req: Request, res: Response) => {
        try {
            const serverId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
            const server = serverStore.updateServer(serverId, req.body as ServerPayload);
            eventBus.publish({ type: "servers.updated", changedAt: new Date().toISOString() });
            res.json(server);
        } catch (error) {
            res.status(400).json({ error: error instanceof Error ? error.message : "Could not update server." });
        }
    });

    app.delete("/api/servers/:id", (req: Request, res: Response) => {
        try {
            const serverId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
            serverStore.deleteRemote(serverId);
            eventBus.publish({ type: "servers.updated", changedAt: new Date().toISOString() });
            res.json({ deleted: true });
        } catch (error) {
            res.status(400).json({ error: error instanceof Error ? error.message : "Could not remove server." });
        }
    });

    app.post("/api/servers/:id/pair", async (req: Request, res: Response) => {
        try {
            const serverId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
            const server = serverStore.requireRemote(serverId);
            const pairingToken = String((req.body as ServerPayload).pairingToken || "").trim();
            if (!pairingToken) {
                res.status(400).json({ error: "Pairing token is required." });
                return;
            }

            if (!server.baseUrl) {
                res.status(400).json({ error: "Server URL is required before pairing." });
                return;
            }

            const agentBaseUrl = server.baseUrl.replace(/\/+$/, "");
            const health = await agentHealth.fetchAgentHealth(agentBaseUrl);
            if (!health.ok || !health.body) {
                res.status(400).json({
                    error: `Agent URL is not reaching a Deploy agent. ${health.message}`
                });
                return;
            }
            const agentEncryptionPublicKey = health.body.encryptionPublicKey;
            const agentSigningPublicKey = health.body.signingPublicKey;
            if (!agentEncryptionPublicKey || !agentSigningPublicKey) {
                res.status(400).json({ error: "Agent health response is missing public keys." });
                return;
            }

            const pairResponse = await fetch(`${agentBaseUrl}/agent/pair`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    controllerId: controllerKeys.controllerId,
                    controllerPublicEncryptionKey: controllerKeys.encryptionPublicKey,
                    controllerPublicSigningKey: controllerKeys.signingPublicKey,
                    envelope: sealEnvelope({ pairingToken }, {
                        senderId: controllerKeys.controllerId,
                        recipientId: health.body?.serverId || server.agentServerId || server.id,
                        messageType: "pair.request"
                    }, {
                        senderSigningPrivateKey: controllerKeys.signingPrivateKey,
                        recipientEncryptionPublicKey: agentEncryptionPublicKey
                    })
                })
            });

            if (!pairResponse.ok) {
                res.status(400).json({ error: `Agent pairing failed: ${await readResponseError(pairResponse)}` });
                return;
            }

            const paired = serverStore.markPaired(
                server.id,
                controllerKeys.encryptionPublicKey,
                controllerKeys.signingPublicKey,
                agentEncryptionPublicKey,
                agentSigningPublicKey
            );
            const updated = serverStore.updateHealth(server.id, {
                status: "online",
                agentServerId: health.body?.serverId,
                agentVersion: health.body?.version,
                activeJobs: health.body?.activeJobs ?? [],
                capabilities: health.body?.capabilities
            }) ?? paired;
            if (!updated) {
                res.status(400).json({ error: "Could not update paired server health." });
                return;
            }
            eventBus.publish({ type: "server.health", server: updated });
            eventBus.publish({ type: "servers.updated", changedAt: new Date().toISOString() });
            res.json(updated);
        } catch (error) {
            res.status(400).json({ error: error instanceof Error ? error.message : "Could not pair server." });
        }
    });
}

function registerContainerRoutes(app: Express, dependencies: Pick<RouteDependencies, "serverStore" | "agentManager">) {
    const { serverStore, agentManager } = dependencies;

    app.get("/api/containers", async (req: Request, res: Response) => {
        const servers = await Promise.all(serverStore.list().map(async (server) => {
            try {
                const inventory = await agentManager.getClient(server.id).inspectContainers();
                return {
                    serverId: server.id,
                    serverName: server.name,
                    kind: server.kind,
                    checkedAt: inventory.checkedAt,
                    containers: inventory.containers
                };
            } catch (error) {
                return {
                    serverId: server.id,
                    serverName: server.name,
                    kind: server.kind,
                    checkedAt: new Date().toISOString(),
                    containers: [],
                    error: error instanceof Error ? error.message : "Could not inspect containers on this server."
                };
            }
        }));

        res.json({ checkedAt: new Date().toISOString(), servers });
    });

    app.get("/api/containers/:serverId/:containerId/logs", async (req: Request, res: Response) => {
        try {
            const serverId = Array.isArray(req.params.serverId) ? req.params.serverId[0] : req.params.serverId;
            const containerId = Array.isArray(req.params.containerId) ? req.params.containerId[0] : req.params.containerId;
            if (!serverStore.get(serverId)) {
                res.status(404).json({ error: "Server does not exist." });
                return;
            }

            const requestedTail = typeof req.query.tail === "string" ? Number(req.query.tail) : 200;
            const logs: ContainerLogs = await agentManager.getClient(serverId).containerLogs(containerId, requestedTail);
            res.json(logs);
        } catch (error) {
            res.status(400).json({ error: error instanceof Error ? error.message : "Could not read container logs." });
        }
    });

    app.get("/api/containers/:serverId/:containerId/environment", async (req: Request, res: Response) => {
        try {
            const serverId = Array.isArray(req.params.serverId) ? req.params.serverId[0] : req.params.serverId;
            const containerId = Array.isArray(req.params.containerId) ? req.params.containerId[0] : req.params.containerId;
            if (!serverStore.get(serverId)) {
                res.status(404).json({ error: "Server does not exist." });
                return;
            }
            res.json(await agentManager.getClient(serverId).containerEnvironment(containerId));
        } catch (error) {
            res.status(400).json({ error: error instanceof Error ? error.message : "Could not read container environment." });
        }
    });

    app.get("/api/containers/:serverId/:containerId/image", async (req: Request, res: Response) => {
        try {
            const serverId = Array.isArray(req.params.serverId) ? req.params.serverId[0] : req.params.serverId;
            const containerId = Array.isArray(req.params.containerId) ? req.params.containerId[0] : req.params.containerId;
            if (!serverStore.get(serverId)) {
                res.status(404).json({ error: "Server does not exist." });
                return;
            }
            res.json(await agentManager.getClient(serverId).containerImage(containerId));
        } catch (error) {
            res.status(400).json({ error: error instanceof Error ? error.message : "Could not inspect the container image." });
        }
    });

    app.get("/api/containers/:serverId/:containerId/files", async (req: Request, res: Response) => {
        try {
            const serverId = Array.isArray(req.params.serverId) ? req.params.serverId[0] : req.params.serverId;
            const containerId = Array.isArray(req.params.containerId) ? req.params.containerId[0] : req.params.containerId;
            if (!serverStore.get(serverId)) {
                res.status(404).json({ error: "Server does not exist." });
                return;
            }
            const path = typeof req.query.path === "string" ? req.query.path : "/";
            res.json(await agentManager.getClient(serverId).browseContainerFiles(containerId, path));
        } catch (error) {
            res.status(400).json({ error: error instanceof Error ? error.message : "Could not browse container files." });
        }
    });

    app.get("/api/containers/:serverId/:containerId/files/content", async (req: Request, res: Response) => {
        try {
            const serverId = Array.isArray(req.params.serverId) ? req.params.serverId[0] : req.params.serverId;
            const containerId = Array.isArray(req.params.containerId) ? req.params.containerId[0] : req.params.containerId;
            if (!serverStore.get(serverId)) {
                res.status(404).json({ error: "Server does not exist." });
                return;
            }
            const path = typeof req.query.path === "string" ? req.query.path : "";
            if (!path) {
                res.status(400).json({ error: "File path is required." });
                return;
            }
            res.json(await agentManager.getClient(serverId).readContainerFile(containerId, path));
        } catch (error) {
            res.status(400).json({ error: error instanceof Error ? error.message : "Could not read container file." });
        }
    });

    app.post("/api/containers/:serverId/:containerId/actions", async (req: Request, res: Response) => {
        try {
            const serverId = Array.isArray(req.params.serverId) ? req.params.serverId[0] : req.params.serverId;
            const containerId = Array.isArray(req.params.containerId) ? req.params.containerId[0] : req.params.containerId;
            if (!serverStore.get(serverId)) {
                res.status(404).json({ error: "Server does not exist." });
                return;
            }
            const action = String(req.body?.action || "") as ContainerAction;
            if (action !== "start" && action !== "restart" && action !== "remove") {
                res.status(400).json({ error: "Unsupported container action." });
                return;
            }
            res.json(await agentManager.getClient(serverId).containerAction(containerId, action));
        } catch (error) {
            res.status(400).json({ error: error instanceof Error ? error.message : "Could not run container action." });
        }
    });
}

function buildTraefikImpactProjects(config: Record<string, ProjectSettings>, serverId: string, globalSettings: GlobalSettings): TraefikAffectedProject[] {
    return Object.entries(config)
        .filter(([, settings]) => targetServerIds(settings).includes(serverId) && settings.traefik?.enabled)
        .map(([name, settings]) => {
            const traefik = settings.traefik;
            const network = traefik?.network || globalSettings.defaultTraefikNetwork;
            const entryPoints = traefik?.entryPoints || globalSettings.defaultTraefikEntryPoints;
            const certResolver = traefik?.certResolver || globalSettings.defaultTraefikCertResolver;

            return {
                ...(settings.id ? { id: settings.id } : {}),
                name,
                ...(traefik?.hostname ? { hostname: traefik.hostname } : {}),
                ...(traefik?.service ? { service: traefik.service } : {}),
                ...(traefik?.port ? { port: traefik.port } : {}),
                network,
                entryPoints,
                certResolver,
                ...(traefik?.wildcardCertificate && traefik.wildcardDomain ? { wildcardDomain: traefik.wildcardDomain } : {}),
                usesDefaultNetwork: !traefik?.network,
                usesDefaultEntryPoints: !traefik?.entryPoints,
                usesDefaultCertResolver: !traefik?.certResolver
            };
        })
        .sort((left, right) => left.name.localeCompare(right.name));
}

function normalizeTraefikDefaultsPayload(payload: TraefikDefaultsPayload): Required<Pick<TraefikDefaultsPayload, "applyToServer">> & TraefikDefaultsPayload {
    const network = payload.network?.trim();
    const entryPoints = payload.entryPoints?.trim();
    const certResolver = payload.certResolver?.trim();
    const acmeEmail = payload.acmeEmail?.trim();
    const acmeStorage = payload.acmeStorage?.trim();
    const wildcardDomain = payload.wildcardDomain?.trim();

    if (network && !/^[a-zA-Z0-9._-]+$/.test(network)) {
        throw new Error("Traefik network can only contain letters, numbers, dots, underscores, and hyphens.");
    }
    if (entryPoints && !/^[a-zA-Z0-9._,-]+$/.test(entryPoints)) {
        throw new Error("Traefik entrypoints can only contain letters, numbers, dots, underscores, hyphens, and commas.");
    }
    if (certResolver && !/^[a-zA-Z0-9._-]+$/.test(certResolver)) {
        throw new Error("Traefik cert resolver can only contain letters, numbers, dots, underscores, and hyphens.");
    }
    if (wildcardDomain && !/^[a-zA-Z0-9.-]+$/.test(wildcardDomain)) {
        throw new Error("Wildcard domain can only contain letters, numbers, dots, and hyphens.");
    }
    if (acmeEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(acmeEmail)) {
        throw new Error("ACME email must be a valid email address.");
    }
    if (acmeStorage && !/^\/?[a-zA-Z0-9._/-]+$/.test(acmeStorage)) {
        throw new Error("ACME storage path contains unsupported characters.");
    }

    return {
        ...(network ? { network } : {}),
        ...(entryPoints ? { entryPoints } : {}),
        ...(certResolver ? { certResolver } : {}),
        ...(acmeEmail ? { acmeEmail } : {}),
        ...(acmeStorage ? { acmeStorage } : {}),
        ...(wildcardDomain ? { wildcardDomain } : {}),
        applyToServer: Boolean(payload.applyToServer)
    };
}

function payloadProjectName(payload: ProjectPayload) {
    return payload.project?.name?.trim() || payload.name?.trim();
}

function resolveProjectRouteParam(req: Request, configStore: ConfigStore) {
    try {
        const rawProjectName = req.params.name;
        const projectRef = normalizeProjectName(Array.isArray(rawProjectName) ? rawProjectName[0] : rawProjectName);
        return configStore.resolveProject(projectRef);
    } catch {
        return undefined;
    }
}

function payloadServerId(payload: ProjectPayload, fallback = "local") {
    return payloadServerIds(payload, [fallback])[0] || fallback;
}

function payloadServerIds(payload: ProjectPayload, fallback = ["local"]) {
    const ids = (payload.project?.serverIds?.length ? payload.project.serverIds : payload.serverIds?.length ? payload.serverIds : payload.project?.serverId || payload.serverId ? [payload.project?.serverId ?? payload.serverId ?? "local"] : fallback)
        .map((serverId) => serverId.trim())
        .filter(Boolean);
    return [...new Set(ids.length ? ids : ["local"])];
}

function payloadProjectPath(payload: ProjectPayload) {
    return payload.project?.path?.trim() || payload.path?.trim() || "";
}

function payloadRepositoryUrl(payload: ProjectPayload) {
    return payload.git?.repositoryUrl?.trim() || payload.repositoryUrl?.trim();
}

function payloadGitToken(payload: ProjectPayload) {
    return payload.git?.token?.trim() || payload.token?.trim();
}

function payloadDeployToken(payload: ProjectPayload) {
    return payload.deployment?.deployToken?.trim() || payload.deployToken?.trim();
}

function payloadDeploymentStrategy(payload: ProjectPayload, fallback: "compose" | "swarm" = "compose") {
    const value = payload.deployment?.strategy ?? payload.deployment?.deploymentStrategy ?? payload.deploymentStrategy;
    if (value === "swarm") {
        return "swarm" as const;
    }
    if (value === "compose") {
        return "compose" as const;
    }
    return fallback;
}

function payloadDeploymentOnHold(payload: ProjectPayload, fallback = false) {
    return Boolean(payload.deployment?.onHold ?? payload.deploymentOnHold ?? fallback);
}

function payloadScaleToZero(payload: ProjectPayload, fallback?: ProjectSettings["scaleToZero"]): ProjectSettings["scaleToZero"] {
    const value = payload.scaleToZero;
    if (!value && !fallback) {
        return undefined;
    }

    const current = fallback ?? {
        enabled: false,
        services: [],
        idleTimeoutSeconds: 900,
        startupTimeoutSeconds: 120
    } satisfies ScaleToZeroSettings;
    const services = Array.isArray(value?.services) ? value.services.map(String).map((service) => service.trim()).filter(Boolean) : current.services;
    return {
        enabled: value?.enabled ?? current.enabled,
        services: [...new Set(services)],
        idleTimeoutSeconds: positiveSeconds(value?.idleTimeoutSeconds, current.idleTimeoutSeconds),
        startupTimeoutSeconds: positiveSeconds(value?.startupTimeoutSeconds, current.startupTimeoutSeconds),
        ...(value?.wakeAddress?.trim() || current.wakeAddress ? { wakeAddress: value?.wakeAddress?.trim() || current.wakeAddress } : {}),
        ...(value?.wakeToken?.trim() || current.wakeToken ? { wakeToken: value?.wakeToken?.trim() || current.wakeToken } : {})
    };
}

function positiveSeconds(value: unknown, fallback: number) {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? Math.min(Math.trunc(number), 86400) : fallback;
}

function payloadRegistrySettings(payload: ProjectPayload, fallback?: ProjectSettings["registry"]) {
    const registry = payload.registry ?? {};
    const publish = Boolean(registry.publish ?? payload.registryPublish ?? fallback?.publish);
    const deployFromRegistry = Boolean(registry.deployFromRegistry ?? payload.registryDeployFromRegistry ?? fallback?.deployFromRegistry);
    const imageNamespace = (registry.imageNamespace ?? payload.registryImageNamespace ?? fallback?.imageNamespace)?.trim() || "";
    const imageTag = (registry.imageTag ?? payload.registryImageTag ?? fallback?.imageTag)?.trim() || "";

    return {
        publish,
        deployFromRegistry,
        ...(imageNamespace ? { imageNamespace } : {}),
        ...(imageTag ? { imageTag } : {})
    };
}

function payloadNotificationSettings(payload: ProjectPayload, fallback?: ProjectSettings["notifications"]): ProjectSettings["notifications"] {
    const notifications = payload.notifications;
    if (!notifications && fallback) {
        return fallback;
    }

    const events = notifications?.events ?? fallback?.events ?? {
        deploymentStarted: true,
        deploymentSucceeded: true,
        deploymentFailed: true,
        serviceDown: true
    };

    return {
        useGlobal: notifications?.useGlobal !== false,
        enabled: notifications?.enabled !== false,
        channelIds: Array.isArray(notifications?.channelIds) ? [...new Set(notifications.channelIds.map((id) => String(id).trim()).filter(Boolean))] : fallback?.channelIds ?? [],
        events: {
            deploymentStarted: events.deploymentStarted !== false,
            deploymentSucceeded: events.deploymentSucceeded !== false,
            deploymentFailed: events.deploymentFailed !== false,
            serviceDown: events.serviceDown !== false
        }
    };
}

function publicGlobalSettings(settings: GlobalSettings): GlobalSettings {
    return {
        ...settings,
        registryPassword: settings.registryPassword ? maskSecretValue(settings.registryPassword) : "",
        notifications: {
            ...settings.notifications,
            channels: settings.notifications.channels.map((channel) => ({
                ...channel,
                slackWebhookUrl: channel.slackWebhookUrl ? maskSecretValue(channel.slackWebhookUrl) : "",
                pushoverToken: channel.pushoverToken ? maskSecretValue(channel.pushoverToken) : "",
                pushoverUser: channel.pushoverUser ? maskSecretValue(channel.pushoverUser) : "",
                smtpPassword: channel.smtpPassword ? maskSecretValue(channel.smtpPassword) : ""
            }))
        }
    };
}

function payloadComposeOverride(payload: ProjectPayload) {
    return payload.compose?.override?.trim() || payload.composeOverride?.trim();
}

function payloadEnvFilePath(payload: ProjectPayload) {
    return payload.compose?.envFilePath?.trim() || payload.envFilePath?.trim() || "";
}

function payloadEnvSecrets(payload: ProjectPayload) {
    return payload.compose?.envSecrets ?? payload.envSecrets;
}

/**
 * Creates a remote server and discovers public agent keys from `/agent/health`
 * when the UI only submits a base URL.
 */
async function createRemoteServer(payload: ServerPayload, serverStore: ServerStore, agentHealth: AgentHealthService, eventBus: EventBus, res: Response) {
    try {
        const baseUrl = String(payload.baseUrl || "").trim().replace(/\/+$/, "");
        const health = await agentHealth.fetchAgentHealth(baseUrl);
        if (!health.ok || !health.body) {
            res.status(400).json({ error: `Agent URL is not reaching a Deploy agent. ${health.message}` });
            return;
        }

        const baseServerId = payload.id || health.body.serverId || "server";
        const serverId = serverStore.nextAvailableId(baseServerId);

        const created = serverStore.createRemote({
            ...payload,
            id: serverId,
            agentServerId: health.body.serverId,
            name: payload.name || health.body.serverId,
            baseUrl,
            agentPublicEncryptionKey: health.body.encryptionPublicKey,
            agentPublicSigningKey: health.body.signingPublicKey,
            capabilities: health.body.capabilities
        });
        if (!created) {
            res.status(400).json({ error: "Could not create server." });
            return;
        }

        const updated = serverStore.updateHealth(created.id, {
            status: health.body.paired ? "online" : "unpaired",
            agentServerId: health.body.serverId,
            agentVersion: health.body.version,
            activeJobs: health.body.activeJobs ?? [],
            capabilities: health.body.capabilities
        }) ?? created;
        eventBus.publish({ type: "server.health", server: updated });
        eventBus.publish({ type: "servers.updated", changedAt: new Date().toISOString() });
        res.status(201).json(updated);
    } catch (error) {
        res.status(400).json({ error: error instanceof Error ? error.message : "Could not create server." });
    }
}

/**
 * Reads a concise error from a failed agent response.
 */
async function readResponseError(response: globalThis.Response) {
    const contentType = response.headers.get("content-type") || "";
    if (contentType.includes("application/json")) {
        const body = await response.json() as { error?: string };
        return body.error || `HTTP ${response.status}`;
    }

    const text = await response.text();
    return text.replace(/\s+/g, " ").trim().slice(0, 240) || `HTTP ${response.status}`;
}

/**
 * Registers project CRUD, manual deploy, compose import, and deployment history
 * endpoints.
 */
function registerInfisicalRoutes(app: Express, dependencies: Pick<RouteDependencies, "configStore">) {
    const { configStore } = dependencies;

    app.post("/api/infisical/list", async (req: Request, res: Response) => {
        const payload = req.body as {
            projectRef?: string;
            infisical?: Partial<ProjectInfisicalSettings>;
            paths?: unknown[];
            path?: unknown;
        };
        const projectRef = String(payload.projectRef ?? "").trim();
        const existingSettings = projectRef ? configStore.resolveProject(projectRef)?.settings.infisical : undefined;
        const settings = normalizeInfisicalSettings(payload.infisical, existingSettings);
        if (!settings?.enabled) {
            res.status(400).json({ error: "Enable and complete the credential system settings before loading variables." });
            return;
        }

        const requestedPaths = Array.isArray(payload.paths)
            ? payload.paths.filter((path): path is string => typeof path === "string")
            : typeof payload.path === "string" ? [payload.path] : [settings.secretPath];
        const paths = [...new Set(requestedPaths.map(normalizeInfisicalSecretPath))];
        if (!paths.length) paths.push(normalizeInfisicalSecretPath(settings.secretPath));
        if (paths.length > 20) {
            res.status(400).json({ error: "Load up to 20 secret paths at a time." });
            return;
        }
        try {
            const secretNames = await listInfisicalSecretNames(settings, paths);
            res.json({ paths, secretNames });
        } catch (error) {
            res.status(400).json({ error: error instanceof Error ? error.message : "Could not list credential system variables." });
        }
    });

    app.post("/api/infisical/test", async (req: Request, res: Response) => {
        const payload = req.body as {
            projectRef?: string;
            infisical?: Partial<ProjectInfisicalSettings>;
            secretBindings?: unknown[];
            secretNames?: unknown[];
        };
        const projectRef = String(payload.projectRef ?? "").trim();
        const existingSettings = projectRef ? configStore.resolveProject(projectRef)?.settings.infisical : undefined;
        const settings = normalizeInfisicalSettings(payload.infisical, existingSettings);
        if (!settings) {
            res.status(400).json({ error: "Enter credential system connection settings before testing." });
            return;
        }

        const secretBindings: Array<string | InfisicalSecretReference> = Array.isArray(payload.secretBindings)
            ? payload.secretBindings.flatMap((binding) => {
                if (!binding || typeof binding !== "object") return [];
                const record = binding as { name?: unknown; path?: unknown };
                if (typeof record.name !== "string" || !record.name.trim()) return [];
                return [{
                    name: record.name.trim(),
                    path: typeof record.path === "string" && record.path.trim() ? normalizeInfisicalSecretPath(record.path) : settings.secretPath
                }];
            })
            : Array.isArray(payload.secretNames)
                ? [...new Set(payload.secretNames.filter((name): name is string => typeof name === "string").map((name) => name.trim()).filter(Boolean))]
                : [];
        if (secretBindings.length > 100) {
            res.status(400).json({ error: "Test up to 100 mapped secrets at a time." });
            return;
        }

        try {
            const values = await fetchInfisicalSecrets(settings, secretBindings);
            res.json({
                ok: true,
                checkedSecrets: values.size,
                message: values.size
                    ? `Connected and verified access to ${values.size} mapped secret${values.size === 1 ? "" : "s"}.`
                    : "Authentication succeeded. Add a credential system binding to verify access to a secret."
            });
        } catch (error) {
            res.status(400).json({ error: error instanceof Error ? error.message : "Could not verify credential system settings." });
        }
    });
}

function registerProjectRoutes(app: Express, dependencies: Pick<RouteDependencies, "configStore" | "deploymentService" | "deploymentStore" | "projectMcpTokenStore" | "releaseStore" | "webhookStore" | "runtimeOperationStore" | "globalSettingsStore" | "agentManager" | "vaultSecretStore" | "runtimeStatusStreams" | "scaleToZeroController" | "eventBus">) {
    const { configStore, deploymentService, deploymentStore, projectMcpTokenStore, releaseStore, webhookStore, runtimeOperationStore, globalSettingsStore, agentManager, vaultSecretStore, runtimeStatusStreams, scaleToZeroController, eventBus } = dependencies;

    app.get("/api/projects", async (req: Request, res: Response, next: NextFunction) => {
        try {
            const globalSettings = globalSettingsStore.readSettings();
            const config = configStore.readConfig();
            await deploymentService.reconcileRunningDeployments(config);
            const projects = Object.entries(config)
                .sort(([left], [right]) => left.localeCompare(right))
                .map(([name, settings]) => projectSummary(name, settings, globalSettings, deploymentStore));

            res.json(projects);
        } catch (error) {
            next(error);
        }
    });

    app.get("/api/projects/:name/mcp-token", (req: Request, res: Response) => {
        const project = resolveProjectRouteParam(req, configStore);
        if (!project) {
            res.status(404).json({ error: "Project does not exist." });
            return;
        }
        res.json(projectMcpTokenStore.status(project.settings.id ?? project.name));
    });

    app.post("/api/projects/:name/mcp-token", (req: Request, res: Response) => {
        const project = resolveProjectRouteParam(req, configStore);
        if (!project) {
            res.status(404).json({ error: "Project does not exist." });
            return;
        }
        try {
            res.status(201).json(projectMcpTokenStore.create(project.settings.id ?? project.name));
        } catch (error) {
            res.status(400).json({ error: error instanceof Error ? error.message : "Could not create project MCP token." });
        }
    });

    app.delete("/api/projects/:name/mcp-token", (req: Request, res: Response) => {
        const project = resolveProjectRouteParam(req, configStore);
        if (!project) {
            res.status(404).json({ error: "Project does not exist." });
            return;
        }
        res.json({ revoked: projectMcpTokenStore.revoke(project.settings.id ?? project.name) });
    });

    app.get("/api/projects/:name", async (req: Request, res: Response) => {
        try {
            const rawProjectName = req.params.name;
            const projectRef = normalizeProjectName(Array.isArray(rawProjectName) ? rawProjectName[0] : rawProjectName);
            const project = configStore.resolveProject(projectRef);
            if (!project) {
                res.status(404).json({ error: "Project does not exist." });
                return;
            }

            await deploymentService.reconcileLatestDeployment(project.name, project.settings);
            res.json(projectSummary(project.name, project.settings, globalSettingsStore.readSettings(), deploymentStore));
        } catch (error) {
            res.status(400).json({ error: error instanceof Error ? error.message : "Could not load project." });
        }
    });

    app.post("/api/projects", (req: Request, res: Response) => {
        try {
            const payload = req.body as ProjectPayload;
            const repoName = normalizeProjectName(payloadProjectName(payload));
            const repoToken = payloadGitToken(payload);
            const repositoryUrl = normalizeRepositoryUrl(payloadRepositoryUrl(payload));
            const deployToken = payloadDeployToken(payload);
            const repoPath = payloadProjectPath(payload);
            const envFilePath = payloadEnvFilePath(payload);
            const deploymentOnHold = payloadDeploymentOnHold(payload);
            const scaleToZero = payloadScaleToZero(payload);
            const composeOverride = payloadComposeOverride(payload);
            const infisical = normalizeInfisicalSettings(payload.infisical);
            const envSecrets = normalizeEnvSecrets(payloadEnvSecrets(payload), [], infisical?.secretPath);
            if (infisical && !isValidHttpHeaderName(infisical.webhookSignatureHeader ?? "X-Infisical-Signature")) {
                res.status(400).json({ error: "Infisical signature header name must be a valid HTTP header name." });
                return;
            }
            if (infisical?.deployOnSecretChange && (!infisical.enabled || !infisical.webhookSecret)) {
                res.status(400).json({ error: "Enable Infisical and configure its webhook signing secret before enabling change deployments." });
                return;
            }
            const globalSettings = globalSettingsStore.readSettings();
            const traefik = normalizeTraefikSettings(payload, globalSettings);

            const config = configStore.readConfig();
            if (config[repoName]) {
                res.status(409).json({ error: "A project with that repository name already exists." });
                return;
            }

            config[repoName] = {
                serverId: payloadServerId(payload),
                serverIds: payloadServerIds(payload),
                ...(repoToken ? { token: repoToken } : {}),
                ...(repositoryUrl ? { repositoryUrl } : {}),
                ...(deployToken ? { deployToken } : {}),
                ...(repoPath ? { path: repoPath } : {}),
                ...(envFilePath ? { envFilePath } : {}),
                deploymentOnHold,
                ...(scaleToZero ? { scaleToZero } : {}),
                ...(composeOverride ? { composeOverride } : {}),
                ...(envSecrets.length ? { envSecrets } : {}),
                ...(infisical ? { infisical } : {}),
                deploymentStrategy: payloadDeploymentStrategy(payload),
                registry: payloadRegistrySettings(payload),
                notifications: payloadNotificationSettings(payload),
                ...(traefik ? { traefik } : {})
            };
            configStore.writeConfig(config);
            scaleToZeroController.syncProjectSettings(repoName, config[repoName], globalSettings);
            eventBus.publish({ type: "projects.updated", changedAt: new Date().toISOString() });

            const created = configStore.resolveProject(repoName);
            res.status(201).json({ id: created?.settings.id, name: repoName });
        } catch (error) {
            res.status(400).json({ error: error instanceof Error ? error.message : "Could not save project." });
        }
    });

    app.put("/api/projects/:name", (req: Request, res: Response) => {
        try {
            const rawCurrentName = req.params.name;
            const currentRef = normalizeProjectName(Array.isArray(rawCurrentName) ? rawCurrentName[0] : rawCurrentName);
            const payload = req.body as ProjectPayload;
            const nextName = normalizeProjectName(payloadProjectName(payload));
            const nextToken = payloadGitToken(payload);
            const nextRepositoryUrl = normalizeRepositoryUrl(payloadRepositoryUrl(payload));
            const nextDeployToken = payloadDeployToken(payload);
            const nextPath = payloadProjectPath(payload);
            const envFilePath = payloadEnvFilePath(payload);
            const composeOverride = payloadComposeOverride(payload);
            const globalSettings = globalSettingsStore.readSettings();
            const traefik = normalizeTraefikSettings(payload, globalSettings);
            const config = configStore.readConfig();
            const existingProject = configStore.resolveProject(currentRef);
            const existing = existingProject?.settings;
            const deploymentOnHold = payloadDeploymentOnHold(payload, existing?.deploymentOnHold ?? false);
            const scaleToZero = payloadScaleToZero(payload, existing?.scaleToZero);
            const infisical = normalizeInfisicalSettings(payload.infisical, existing?.infisical);
            const envSecrets = normalizeEnvSecrets(payloadEnvSecrets(payload), existing?.envSecrets, infisical?.secretPath);
            if (infisical && !isValidHttpHeaderName(infisical.webhookSignatureHeader ?? "X-Infisical-Signature")) {
                res.status(400).json({ error: "Infisical signature header name must be a valid HTTP header name." });
                return;
            }
            if (infisical?.deployOnSecretChange && (!infisical.enabled || !infisical.webhookSecret)) {
                res.status(400).json({ error: "Enable Infisical and configure its webhook signing secret before enabling change deployments." });
                return;
            }
            const currentName = existingProject?.name ?? currentRef;

            if (!existing) {
                res.status(404).json({ error: "Project does not exist." });
                return;
            }

            if (nextName !== currentName && config[nextName]) {
                res.status(409).json({ error: "A project with that repository name already exists." });
                return;
            }

            if (nextName !== currentName) {
                delete config[currentName];
            }

            config[nextName] = {
                id: existing.id,
                serverId: payloadServerId(payload, existing.serverId || "local"),
                serverIds: payloadServerIds(payload, existing.serverIds?.length ? existing.serverIds : [existing.serverId || "local"]),
                token: nextToken || existing.token,
                ...(nextRepositoryUrl ? { repositoryUrl: nextRepositoryUrl } : {}),
                ...(nextDeployToken || existing.deployToken ? { deployToken: nextDeployToken || existing.deployToken } : {}),
                ...(nextPath ? { path: nextPath } : {}),
                envFilePath: envFilePath || undefined,
                deploymentOnHold,
                ...(scaleToZero ? { scaleToZero } : {}),
                composeOverride: composeOverride || undefined,
                ...(envSecrets.length ? { envSecrets } : {}),
                ...(infisical ? { infisical } : {}),
                deploymentStrategy: payloadDeploymentStrategy(payload, existing.deploymentStrategy === "swarm" ? "swarm" : "compose"),
                registry: payloadRegistrySettings(payload, existing.registry),
                notifications: payloadNotificationSettings(payload, existing.notifications),
                ...(traefik ? { traefik } : {})
            };
            configStore.writeConfig(config);
            if (nextName !== currentName) {
                scaleToZeroController.removeProject(currentName);
            }
            scaleToZeroController.syncProjectSettings(nextName, config[nextName], globalSettings);
            eventBus.publish({ type: "projects.updated", changedAt: new Date().toISOString() });

            res.json({ id: existing.id, name: nextName });
        } catch (error) {
            res.status(400).json({ error: error instanceof Error ? error.message : "Could not update project." });
        }
    });

    app.delete("/api/projects/:name", async (req: Request, res: Response) => {
        try {
            const rawProjectName = req.params.name;
            const projectRef = normalizeProjectName(Array.isArray(rawProjectName) ? rawProjectName[0] : rawProjectName);
            const payload = req.body as DeleteProjectPayload;
            const project = configStore.resolveProject(projectRef);
            const projectName = project?.name ?? projectRef;
            const config = configStore.readConfig();
            const appSettings = project?.settings;

            if (!appSettings) {
                res.status(404).json({ error: "Project does not exist." });
                return;
            }

            if (payload.confirmationName !== projectName) {
                res.status(400).json({ error: "Confirmation name does not match the project name." });
                return;
            }

            if (payload.deleteVolumes && !payload.stopContainers) {
                res.status(400).json({ error: "Project volumes can only be deleted when project containers are stopped." });
                return;
            }

            const globalSettings = globalSettingsStore.readSettings();
            const actions: string[] = [];
            const agent = agentManager.getClient(appSettings.serverId ?? "local");

            if (payload.deleteCheckout) {
                const inspection = await agent.inspectCompose(projectName, appSettings, globalSettings);
                const checkoutPath = appSettings.path ?? defaultProjectPath(globalSettings, projectName);
                const unsafeProjectRootMounts = countBindMountsInsidePath(inspection, checkoutPath);
                if (hasUnsafeRelativeBindMounts(inspection) || unsafeProjectRootMounts > 0) {
                    const unsafeMounts = Math.max(inspection.unsafeRelativeBindMounts, unsafeProjectRootMounts);
                    res.status(400).json({
                        error: `${unsafeMounts} bind mounts still point into the project root or temporary checkout. Move them outside ${checkoutPath} before deleting the project folder.`
                    });
                    return;
                }
            }

            if (payload.stopContainers) {
                const targets = targetServerIds(appSettings);
                const isSwarm = appSettings.deploymentStrategy === "swarm";
                const swarmManagerId = isSwarm
                    ? agentManager.findSwarmManagerServerId(targets) ?? targets[0] ?? "local"
                    : undefined;
                const stopTargets = isSwarm && !payload.deleteVolumes
                    ? [swarmManagerId!]
                    : isSwarm
                        ? [swarmManagerId!, ...targets.filter((serverId) => serverId !== swarmManagerId)]
                        : targets;

                for (const serverId of stopTargets) {
                    await agentManager.getClient(serverId).stopProject(
                        projectName,
                        { ...appSettings, serverId },
                        globalSettings,
                        { deleteVolumes: Boolean(payload.deleteVolumes), removeStack: !isSwarm || serverId === swarmManagerId }
                    );
                    if (!isSwarm) {
                        actions.push(payload.deleteVolumes
                            ? `containers and project-created volumes removed on ${serverId}`
                            : `containers stopped on ${serverId}`);
                    } else if (serverId === swarmManagerId) {
                        actions.push(payload.deleteVolumes
                            ? `Swarm stack removed and project-created volumes cleaned on ${serverId}`
                            : `Swarm stack removed on ${serverId}`);
                    } else if (payload.deleteVolumes) {
                        actions.push(`project-created volumes cleaned on ${serverId}`);
                    }
                }
            }

            if (payload.deleteCheckout) {
                const checkoutPath = assertSafeDeletePath(appSettings.path ?? defaultProjectPath(globalSettings, projectName), globalSettings.dataRoot);
                const cleanup = await agent.deleteCheckout(checkoutPath);
                actions.push(...cleanup.steps);
                actions.push("checkout deleted");
            }

            if (payload.deleteDeploymentHistory) {
                deploymentStore.deleteProject(appSettings.id ?? projectName);
                actions.push("deployment history deleted");
            }

            delete config[projectName];
            configStore.writeConfig(config);
            scaleToZeroController.removeProject(projectName);
            actions.push("project config deleted");
            eventBus.publish({ type: "projects.updated", changedAt: new Date().toISOString() });

            res.json({ deleted: true, actions });
        } catch (error) {
            res.status(400).json({ error: error instanceof Error ? error.message : "Could not delete project." });
        }
    });

    app.post("/api/projects/:name/deploy", (req: Request, res: Response) => {
        const rawProjectName = req.params.name;
        const projectRef = normalizeProjectName(Array.isArray(rawProjectName) ? rawProjectName[0] : rawProjectName);
        const project = configStore.resolveProject(projectRef);
        const projectName = project?.name ?? projectRef;
        const appSettings = project?.settings;

        if (!appSettings) {
            res.status(404).json({ error: "Project does not exist." });
            return;
        }

        try {
            const deployment = deploymentService.startDeployment(projectName, appSettings, "manual");
            res.status(200).json({ status: "Build worker dispatched", deploymentId: deployment.id, deploymentIds: deployment.targets?.map((target) => target.id) ?? [deployment.id] });
        } catch (error) {
            if (error instanceof DeploymentAlreadyRunningError) {
                res.status(409).json({ error: error.message, deploymentId: error.deploymentId });
                return;
            }
            res.status(500).json({ error: error instanceof Error ? error.message : "Could not start deployment." });
        }
    });

    app.post("/api/projects/:name/preflight", async (req: Request, res: Response) => {
        try {
            const rawProjectName = req.params.name;
            const projectRef = normalizeProjectName(Array.isArray(rawProjectName) ? rawProjectName[0] : rawProjectName);
            const project = configStore.resolveProject(projectRef);
            const projectName = project?.name ?? projectRef;
            const appSettings = project?.settings;

            if (!appSettings) {
                res.status(404).json({ error: "Project does not exist." });
                return;
            }

            res.json(await runProjectPreflight(
                projectName,
                appSettings,
                globalSettingsStore.readSettings(),
                agentManager,
                new Set(vaultSecretStore.list().map((secret) => secret.id))
            ));
        } catch (error) {
            res.status(400).json({ error: error instanceof Error ? error.message : "Could not run deployment preflight." });
        }
    });

    app.get("/api/projects/:name/export", async (req: Request, res: Response) => {
        try {
            const rawProjectName = req.params.name;
            const projectRef = normalizeProjectName(Array.isArray(rawProjectName) ? rawProjectName[0] : rawProjectName);
            const project = configStore.resolveProject(projectRef);
            const projectName = project?.name ?? projectRef;
            const appSettings = project?.settings;

            if (!appSettings) {
                res.status(404).json({ error: "Project does not exist." });
                return;
            }

            const globalSettings = globalSettingsStore.readSettings();
            let compose = appSettings.composeOverride?.trim() ?? "";
            if (!compose) {
                const imported = await agentManager.getClient(appSettings.serverId ?? "local").importCompose(projectName, appSettings, globalSettings);
                compose = imported.compose.trim();
            }

            if (!compose) {
                res.status(400).json({ error: "Project has no Docker Compose content to export." });
                return;
            }

            const exported = renderProjectComposeExport({
                name: projectName,
                settings: appSettings,
                globalSettings,
                compose
            });

            res.setHeader("content-disposition", `attachment; filename="${projectName}.deploy.compose.yml"`);
            res.type("yaml").send(exported);
        } catch (error) {
            res.status(400).json({ error: error instanceof Error ? error.message : "Could not export project." });
        }
    });

    app.post("/api/projects/import", (req: Request, res: Response) => {
        try {
            const content = typeof req.body?.content === "string" ? req.body.content : "";
            if (!content.trim()) {
                res.status(400).json({ error: "Import file content is required." });
                return;
            }

            res.json(parseProjectComposeImport(content));
        } catch (error) {
            res.status(400).json({ error: error instanceof Error ? error.message : "Could not import project compose file." });
        }
    });

    app.post("/api/projects/:name/deployments/cancel", (req: Request, res: Response) => {
        try {
            const rawProjectName = req.params.name;
            const projectRef = normalizeProjectName(Array.isArray(rawProjectName) ? rawProjectName[0] : rawProjectName);
            const project = configStore.resolveProject(projectRef);
            const projectName = project?.name ?? projectRef;
            const appSettings = project?.settings;

            if (!appSettings) {
                res.status(404).json({ error: "Project does not exist." });
                return;
            }

            res.json(deploymentService.cancelDeployment(projectName, appSettings));
        } catch (error) {
            res.status(400).json({ error: error instanceof Error ? error.message : "Could not cancel deployment." });
        }
    });

    app.post("/api/projects/:name/deployments/mark-deployed", async (req: Request, res: Response) => {
        try {
            const rawProjectName = req.params.name;
            const projectRef = normalizeProjectName(Array.isArray(rawProjectName) ? rawProjectName[0] : rawProjectName);
            const project = configStore.resolveProject(projectRef);
            if (!project) {
                res.status(404).json({ error: "Project does not exist." });
                return;
            }

            res.json(await deploymentService.markProjectDeployed(project.name, project.settings));
        } catch (error) {
            res.status(409).json({ error: error instanceof Error ? error.message : "Could not clear pending deployments." });
        }
    });

    app.get("/api/projects/:name/releases", (req: Request, res: Response) => {
        try {
            const rawProjectName = req.params.name;
            const projectRef = normalizeProjectName(Array.isArray(rawProjectName) ? rawProjectName[0] : rawProjectName);
            const project = configStore.resolveProject(projectRef);

            if (!project) {
                res.status(404).json({ error: "Project does not exist." });
                return;
            }

            res.json(releaseStore.list(project.settings.id ?? project.name).map(stripReleaseSnapshot));
        } catch (error) {
            res.status(400).json({ error: error instanceof Error ? error.message : "Could not load release snapshots." });
        }
    });

    app.get("/api/projects/:name/releases/:releaseId", (req: Request, res: Response) => {
        try {
            const rawProjectName = req.params.name;
            const projectRef = normalizeProjectName(Array.isArray(rawProjectName) ? rawProjectName[0] : rawProjectName);
            const releaseId = String(req.params.releaseId || "");
            const project = configStore.resolveProject(projectRef);

            if (!project) {
                res.status(404).json({ error: "Project does not exist." });
                return;
            }

            const release = releaseStore.get(project.settings.id ?? project.name, releaseId);
            if (!release) {
                res.status(404).json({ error: "Release snapshot does not exist." });
                return;
            }

            res.json(stripReleaseSnapshot(release));
        } catch (error) {
            res.status(400).json({ error: error instanceof Error ? error.message : "Could not load release snapshot." });
        }
    });

    app.post("/api/projects/:name/releases/:releaseId/rollback", (req: Request, res: Response) => {
        try {
            const rawProjectName = req.params.name;
            const projectRef = normalizeProjectName(Array.isArray(rawProjectName) ? rawProjectName[0] : rawProjectName);
            const releaseId = String(req.params.releaseId || "");
            const project = configStore.resolveProject(projectRef);
            const projectName = project?.name ?? projectRef;
            const appSettings = project?.settings;

            if (!appSettings) {
                res.status(404).json({ error: "Project does not exist." });
                return;
            }

            const deployment = deploymentService.rollbackRelease(projectName, appSettings, releaseId);
            res.status(200).json({ status: "Rollback worker dispatched", deploymentId: deployment.id, deploymentIds: deployment.targets?.map((target) => target.id) ?? [deployment.id] });
        } catch (error) {
            res.status(error instanceof DeploymentAlreadyRunningError ? 409 : 400).json({
                error: error instanceof Error ? error.message : "Could not start rollback.",
                ...(error instanceof DeploymentAlreadyRunningError ? { deploymentId: error.deploymentId } : {})
            });
        }
    });

    app.post("/api/projects/:name/compose/import", async (req: Request, res: Response) => {
        try {
            const rawProjectName = req.params.name;
            const projectRef = normalizeProjectName(Array.isArray(rawProjectName) ? rawProjectName[0] : rawProjectName);
            const project = configStore.resolveProject(projectRef);
            const projectName = project?.name ?? projectRef;
            const appSettings = project?.settings;

            if (!appSettings) {
                res.status(404).json({ error: "Project does not exist." });
                return;
            }

            const importedCompose = await agentManager.getClient(appSettings.serverId ?? "local").importCompose(projectName, appSettings, globalSettingsStore.readSettings());
            res.json(importedCompose);
        } catch (error) {
            res.status(400).json({ error: error instanceof Error ? error.message : "Could not import Docker Compose file." });
        }
    });

    app.get("/api/projects/:name/compose/inspect", async (req: Request, res: Response) => {
        try {
            const rawProjectName = req.params.name;
            const projectRef = normalizeProjectName(Array.isArray(rawProjectName) ? rawProjectName[0] : rawProjectName);
            const project = configStore.resolveProject(projectRef);
            const projectName = project?.name ?? projectRef;
            const appSettings = project?.settings;

            if (!appSettings) {
                res.status(404).json({ error: "Project does not exist." });
                return;
            }

            const inspection = await agentManager.getClient(appSettings.serverId ?? "local").inspectCompose(projectName, appSettings, globalSettingsStore.readSettings());
            res.json(inspection);
        } catch (error) {
            res.status(400).json({ error: error instanceof Error ? error.message : "Could not inspect Docker Compose file." });
        }
    });

    app.get("/api/projects/:name/compose/validate", async (req: Request, res: Response) => {
        try {
            const rawProjectName = req.params.name;
            const projectRef = normalizeProjectName(Array.isArray(rawProjectName) ? rawProjectName[0] : rawProjectName);
            const project = configStore.resolveProject(projectRef);
            const projectName = project?.name ?? projectRef;
            const appSettings = project?.settings;

            if (!appSettings) {
                res.status(404).json({ error: "Project does not exist." });
                return;
            }

            const validation = await agentManager.getClient(appSettings.serverId ?? "local").validateCompose(projectName, appSettings, globalSettingsStore.readSettings());
            res.json(validation);
        } catch (error) {
            res.status(400).json({ error: error instanceof Error ? error.message : "Could not validate Docker Compose file." });
        }
    });

    app.post("/api/projects/:name/compose/validate", async (req: Request, res: Response) => {
        try {
            const rawProjectName = req.params.name;
            const currentRef = normalizeProjectName(Array.isArray(rawProjectName) ? rawProjectName[0] : rawProjectName);
            const project = configStore.resolveProject(currentRef);
            const existing = project?.settings;

            if (!existing) {
                res.status(404).json({ error: "Project does not exist." });
                return;
            }

            const payload = req.body as ProjectPayload;
            const globalSettings = globalSettingsStore.readSettings();
            const projectName = normalizeProjectName(payloadProjectName(payload) || project?.name || currentRef);
            const repositoryUrl = normalizeRepositoryUrl(payloadRepositoryUrl(payload));
            const composeOverride = payloadComposeOverride(payload);
            const traefik = normalizeTraefikSettings(payload, globalSettings);
            const appSettings: ProjectSettings = {
                id: existing.id,
                serverId: payloadServerId(payload, existing.serverId || "local"),
                serverIds: payloadServerIds(payload, existing.serverIds?.length ? existing.serverIds : [existing.serverId || "local"]),
                token: existing.token,
                deployToken: existing.deployToken,
                ...(repositoryUrl ? { repositoryUrl } : existing.repositoryUrl ? { repositoryUrl: existing.repositoryUrl } : {}),
                ...(payloadProjectPath(payload) ? { path: payloadProjectPath(payload) } : existing.path ? { path: existing.path } : {}),
                ...(composeOverride ? { composeOverride } : {}),
                deploymentStrategy: payloadDeploymentStrategy(payload, existing.deploymentStrategy === "swarm" ? "swarm" : "compose"),
                registry: payloadRegistrySettings(payload, existing.registry),
                notifications: payloadNotificationSettings(payload, existing.notifications),
                ...(traefik ? { traefik } : {})
            };

            const validation = await agentManager.getClient(appSettings.serverId ?? "local").validateCompose(projectName, appSettings, globalSettings);
            res.json(validation);
        } catch (error) {
            res.status(400).json({ error: error instanceof Error ? error.message : "Could not validate Docker Compose file." });
        }
    });

    app.get("/api/projects/:name/status", async (req: Request, res: Response) => {
        try {
            const rawProjectName = req.params.name;
            const projectRef = normalizeProjectName(Array.isArray(rawProjectName) ? rawProjectName[0] : rawProjectName);
            const project = configStore.resolveProject(projectRef);
            const projectName = project?.name ?? projectRef;
            const appSettings = project?.settings;

            if (!appSettings) {
                res.status(404).json({ error: "Project does not exist." });
                return;
            }

            const globalSettings = globalSettingsStore.readSettings();
            const status = scaleToZeroController.decorateStatus(projectName, appSettings, await agentManager.getClient(appSettings.serverId ?? "local").inspectStatus(projectName, appSettings, globalSettings), globalSettings);
            eventBus.publish({ type: "runtime.status", projectId: appSettings.id, projectName, status });
            res.json(status);
        } catch (error) {
            res.status(400).json({ error: error instanceof Error ? error.message : "Could not inspect project status." });
        }
    });

    app.get("/api/projects/:name/traefik/diagnostics", async (req: Request, res: Response) => {
        try {
            const rawProjectName = req.params.name;
            const projectRef = normalizeProjectName(Array.isArray(rawProjectName) ? rawProjectName[0] : rawProjectName);
            const project = configStore.resolveProject(projectRef);
            const projectName = project?.name ?? projectRef;
            const appSettings = project?.settings;

            if (!appSettings) {
                res.status(404).json({ error: "Project does not exist." });
                return;
            }

            const diagnostics = await agentManager.getClient(appSettings.serverId ?? "local").diagnoseTraefik(projectName, appSettings, globalSettingsStore.readSettings());
            res.json(diagnostics);
        } catch (error) {
            res.status(400).json({ error: error instanceof Error ? error.message : "Could not diagnose Traefik." });
        }
    });

    app.get("/api/projects/:name/runtime-logs", async (req: Request, res: Response) => {
        try {
            const rawProjectName = req.params.name;
            const projectRef = normalizeProjectName(Array.isArray(rawProjectName) ? rawProjectName[0] : rawProjectName);
            const project = configStore.resolveProject(projectRef);
            const projectName = project?.name ?? projectRef;
            const appSettings = project?.settings;
            const service = String(req.query.service || "").trim();
            const tail = Number(req.query.tail || 200);

            if (!appSettings) {
                res.status(404).json({ error: "Project does not exist." });
                return;
            }

            if (!service) {
                res.status(400).json({ error: "Service is required." });
                return;
            }

            const logs = await agentManager.getClient(appSettings.serverId ?? "local").runtimeLogs(projectName, appSettings, globalSettingsStore.readSettings(), service, tail);
            res.json(logs);
        } catch (error) {
            res.status(400).json({ error: error instanceof Error ? error.message : "Could not read runtime logs." });
        }
    });

    app.post("/api/projects/:name/runtime-actions", async (req: Request, res: Response) => {
        try {
            const rawProjectName = req.params.name;
            const projectRef = normalizeProjectName(Array.isArray(rawProjectName) ? rawProjectName[0] : rawProjectName);
            const project = configStore.resolveProject(projectRef);
            const projectName = project?.name ?? projectRef;
            const appSettings = project?.settings;
            const service = String(req.body.service || "").trim();
            const action = String(req.body.action || "").trim() as RuntimeServiceAction;

            if (!appSettings) {
                res.status(404).json({ error: "Project does not exist." });
                return;
            }

            if (!service) {
                res.status(400).json({ error: "Service is required." });
                return;
            }

            if (!isRuntimeServiceAction(action)) {
                res.status(400).json({ error: "Unsupported runtime action." });
                return;
            }

            const startedAt = new Date().toISOString();
            try {
                const result = await agentManager.getClient(appSettings.serverId ?? "local").runtimeAction(projectName, appSettings, globalSettingsStore.readSettings(), service, action);
                const record = runtimeOperationStore.record(projectName, {
                    serverId: appSettings.serverId ?? "local",
                    service: result.service,
                    action: result.action,
                    status: "succeeded",
                    startedAt,
                    finishedAt: result.checkedAt,
                    output: result.output
                });
                void runtimeStatusStreams.refreshProject(projectName);
                eventBus.publish({
                    type: "runtime.operation.updated",
                    projectId: record.projectId,
                    projectName,
                    operation: record
                });
                res.json({ ...result, operation: record });
            } catch (error) {
                const message = error instanceof Error ? error.message : "Could not run runtime action.";
                const record = runtimeOperationStore.record(projectName, {
                    serverId: appSettings.serverId ?? "local",
                    service,
                    action,
                    status: "failed",
                    startedAt,
                    finishedAt: new Date().toISOString(),
                    error: message,
                    output: message
                });
                void runtimeStatusStreams.refreshProject(projectName);
                eventBus.publish({
                    type: "runtime.operation.updated",
                    projectId: record.projectId,
                    projectName,
                    operation: record
                });
                res.status(400).json({ error: message, operation: record });
            }
        } catch (error) {
            res.status(400).json({ error: error instanceof Error ? error.message : "Could not run runtime action." });
        }
    });

    app.get("/api/projects/:name/runtime-operations", (req: Request, res: Response) => {
        try {
            const rawProjectName = req.params.name;
            const projectRef = normalizeProjectName(Array.isArray(rawProjectName) ? rawProjectName[0] : rawProjectName);
            const project = configStore.resolveProject(projectRef);

            if (!project) {
                res.status(404).json({ error: "Project does not exist." });
                return;
            }

            res.json(runtimeOperationStore.list(project.settings.id ?? project.name));
        } catch (error) {
            res.status(400).json({ error: error instanceof Error ? error.message : "Could not load runtime operations." });
        }
    });

    app.get("/api/projects/:name/deployments", (req: Request, res: Response) => {
        const rawProjectName = req.params.name;
        const projectRef = normalizeProjectName(Array.isArray(rawProjectName) ? rawProjectName[0] : rawProjectName);
        const project = configStore.resolveProject(projectRef);

        if (!project) {
            res.status(404).json({ error: "Project does not exist." });
            return;
        }

        res.json(deploymentStore.list(project.settings.id ?? project.name).map(stripInternalDeploymentFields));
    });

    app.get("/api/projects/:name/deployments/latest", async (req: Request, res: Response) => {
        try {
            const rawProjectName = req.params.name;
            const projectRef = normalizeProjectName(Array.isArray(rawProjectName) ? rawProjectName[0] : rawProjectName);
            const project = configStore.resolveProject(projectRef);

            if (!project) {
                res.status(404).json({ error: "Project does not exist." });
                return;
            }

            res.json(stripInternalDeploymentFields(await deploymentService.reconcileLatestDeployment(project.name, project.settings)));
        } catch (error) {
            res.status(400).json({ error: error instanceof Error ? error.message : "Could not load latest deployment." });
        }
    });

    app.get("/api/projects/:name/webhooks/latest", (req: Request, res: Response) => {
        try {
            const rawProjectName = req.params.name;
            const projectRef = normalizeProjectName(Array.isArray(rawProjectName) ? rawProjectName[0] : rawProjectName);
            const project = configStore.resolveProject(projectRef);

            if (!project) {
                res.status(404).json({ error: "Project does not exist." });
                return;
            }

            res.json(webhookStore.latestForProject(project.settings.id ?? project.name));
        } catch (error) {
            res.status(400).json({ error: error instanceof Error ? error.message : "Could not load latest webhook event." });
        }
    });
}

/**
 * Registers the GitLab webhook endpoint.
 */
function registerScaleToZeroWakeRoute(app: Express, dependencies: Pick<RouteDependencies, "configStore" | "globalSettingsStore" | "scaleToZeroController">) {
    const { configStore, globalSettingsStore, scaleToZeroController } = dependencies;

    app.all("/internal/scale-to-zero/wake", async (req: Request, res: Response) => {
        try {
            const forwardedHost = readHeader(req.headers["x-forwarded-host"]).split(",")[0].trim().split(":")[0].toLowerCase();
            const host = forwardedHost || req.hostname.toLowerCase();
            const projectRef = typeof req.query.project === "string" ? req.query.project.trim() : "";
            logger.info("[scale-to-zero] Wake request received.", {
                method: req.method,
                host: forwardedHost || "(not forwarded)",
                project: projectRef || "(not provided)"
            });
            const project = projectRef
                ? (() => {
                    const resolved = configStore.resolveProject(projectRef);
                    if (!resolved?.settings.scaleToZero?.enabled) {
                        return undefined;
                    }
                    const configuredHost = resolved.settings.traefik?.hostname?.toLowerCase();
                    return configuredHost && forwardedHost && configuredHost !== forwardedHost
                        ? undefined
                        : [resolved.name, resolved.settings] as const;
                })()
                : Object.entries(configStore.readConfig()).find(([, settings]) => settings.scaleToZero?.enabled && settings.traefik?.hostname?.toLowerCase() === host);
            if (!project) {
                logger.warn("[scale-to-zero] Wake request could not resolve a project.", { host, project: projectRef || "(not provided)" });
                res.status(404).send("No scale-to-zero project matches this host.");
                return;
            }

            const [projectName, settings] = project;
            const expectedToken = settings.scaleToZero?.wakeToken ?? "";
            const suppliedToken = typeof req.query.token === "string" ? req.query.token : readHeader(req.headers["x-updater-wake-token"]);
            if (!expectedToken || suppliedToken !== expectedToken) {
                logger.warn("[scale-to-zero] Wake request rejected.", { project: projectName, reason: "invalid-token" });
                res.status(401).send("Invalid wake token.");
                return;
            }

            await scaleToZeroController.wake(projectName, settings, globalSettingsStore.readSettings());
            logger.info("[scale-to-zero] Wake request accepted.", { project: projectName });
            res.status(204).end();
        } catch (error) {
            logger.error("[scale-to-zero] Wake request failed.", {
                error: error instanceof Error ? error.message : String(error),
                ...(error instanceof Error && error.stack ? { stack: error.stack } : {})
            });
            res.status(504).send(error instanceof Error ? error.message : "Application did not become ready.");
        }
    });
}

function registerWebhookRoute(app: Express, dependencies: Pick<RouteDependencies, "configStore" | "deploymentService" | "webhookStore">) {
    const { configStore, deploymentService, webhookStore } = dependencies;
    const recentInfisicalEvents = new Map<string, number>();

    app.post("/webhook/infisical/:projectRef", (req: Request, res: Response) => {
        const projectRef = String(req.params.projectRef ?? "").trim();
        const resolvedProject = configStore.resolveProject(projectRef);
        if (!resolvedProject) {
            res.status(404).send("No project found for this Infisical webhook.");
            return;
        }

        const { name: projectName, settings } = resolvedProject;
        const infisical = settings.infisical;
        if (!infisical?.enabled || !infisical.deployOnSecretChange || !infisical.webhookSecret) {
            res.status(404).send("Infisical change deployments are not enabled for this project.");
            return;
        }

        const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
        const signatureHeaderName = infisical.webhookSignatureHeader?.trim().toLowerCase() || "x-infisical-signature";
        const signature = readHeader(req.headers[signatureHeaderName]);
        const signatureCheck = inspectInfisicalWebhookSignature(infisical.webhookSecret, signature, rawBody);
        if (!signatureCheck.valid) {
            const receivedSignatureHeaderNames = Object.keys(req.headers).filter((name) => /signature/i.test(name));
            const diagnostics = signatureCheck.diagnostics;
            const diagnosticSummary = [
                `reason=${diagnostics.reason}`,
                `configuredHeader=${signatureHeaderName}`,
                `receivedHeaders=${receivedSignatureHeaderNames.join(",") || "none"}`,
                `timestamp=${diagnostics.timestamp ?? "missing"} (${diagnostics.timestampUnit ?? "unknown"}, age=${diagnostics.timestampAgeSeconds ?? "unknown"}s)`,
                `body=${diagnostics.rawBodyBytes} bytes, sha256=${diagnostics.rawBodySha256 ?? "missing"}`,
                `signature=${diagnostics.signaturePrefix ?? "unlabeled"}/${diagnostics.signatureEncoding ?? "unknown"}/${diagnostics.signatureLength} chars`,
                `checkedFormats=${diagnostics.checkedFormats.join(",") || "none"}`
            ].join("; ");
            logger.warn("[infisical-webhook] Signature verification failed.", {
                projectRef,
                configuredHeaderName: signatureHeaderName,
                receivedSignatureHeaderNames,
                ...diagnostics
            });
            webhookStore.record({
                projectId: settings.id,
                projectName,
                source: `infisical:${projectRef}`,
                eventType: "secrets.modified",
                status: "error",
                reason: `Infisical webhook signature failed: ${diagnosticSummary}`
            });
            res.status(401).send("Invalid Infisical webhook signature.");
            return;
        }
        logger.info("[infisical-webhook] Signature verified.", {
            projectRef,
            configuredHeaderName: signatureHeaderName,
            timestampUnit: signatureCheck.diagnostics.timestampUnit,
            timestampAgeSeconds: signatureCheck.diagnostics.timestampAgeSeconds,
            rawBodyBytes: signatureCheck.diagnostics.rawBodyBytes,
            rawBodySha256: signatureCheck.diagnostics.rawBodySha256,
            matchedFormat: signatureCheck.diagnostics.matchedFormat
        });

        const payload = req.body && typeof req.body === "object" ? req.body as {
            event?: unknown;
            project?: { environment?: unknown; secretPath?: unknown };
        } : {};
        const eventType = typeof payload.event === "string" ? payload.event : "";
        if (eventType !== "secrets.modified") {
            webhookStore.record({
                projectId: settings.id,
                projectName,
                source: `infisical:${projectRef}`,
                eventType: eventType || undefined,
                status: "ignored",
                reason: "Only secrets.modified events trigger a deployment."
            });
            res.status(202).send("Ignored Infisical event.");
            return;
        }

        const eventEnvironment = String(payload.project?.environment ?? "").trim().toLowerCase();
        const eventSecretPath = normalizeInfisicalWebhookPath(String(payload.project?.secretPath ?? ""));
        const configuredEnvironment = infisical.environment.trim().toLowerCase();
        const infisicalBindings = (settings.envSecrets ?? []).filter((secret) => secret.source === "infisical");
        const configuredSecretPaths = new Set(infisicalBindings.map((secret) => normalizeInfisicalSecretReference({
            name: secret.infisicalSecretName ?? "",
            path: secret.infisicalSecretPath ?? infisical.secretPath
        }, infisical.secretPath).path));
        if (!configuredSecretPaths.size) configuredSecretPaths.add(normalizeInfisicalSecretPath(infisical.secretPath));
        if (!eventEnvironment || eventEnvironment !== configuredEnvironment || !configuredSecretPaths.has(eventSecretPath)) {
            webhookStore.record({
                projectId: settings.id,
                projectName,
                source: `infisical:${projectRef}`,
                eventType,
                status: "ignored",
                reason: "Infisical event environment or secret path does not match this project's mapped secrets."
            });
            res.status(202).send("Ignored out-of-scope Infisical event.");
            return;
        }

        if (settings.deploymentOnHold) {
            webhookStore.record({
                projectId: settings.id,
                projectName,
                source: `infisical:${projectRef}`,
                eventType,
                status: "ignored",
                reason: "Deployment skipped because this project is on hold."
            });
            res.status(202).send("Deployment on hold.");
            return;
        }

        const now = Date.now();
        for (const [key, receivedAt] of recentInfisicalEvents) {
            if (now - receivedAt > 10 * 60 * 1000) recentInfisicalEvents.delete(key);
        }
        const eventKey = createHash("sha256").update(projectRef).update(rawBody ?? "").digest("hex");
        if (recentInfisicalEvents.has(eventKey)) {
            res.status(200).send("Infisical event already handled.");
            return;
        }

        try {
            const forceRecreateSecretServices = [...new Set(infisicalBindings.map((secret) => secret.service.trim()).filter(Boolean))];
            const deployment = deploymentService.startDeployment(projectName, {
                ...settings,
                forceRecreateSecretServices,
                secretRefreshOnly: forceRecreateSecretServices.length > 0
            }, "webhook");
            recentInfisicalEvents.set(eventKey, now);
            webhookStore.record({
                projectId: settings.id,
                projectName,
                source: `infisical:${projectRef}`,
                eventType,
                status: "dispatched",
                reason: "Infisical secret change dispatched a deployment.",
                deploymentId: deployment.targets?.[0]?.id ?? deployment.id
            });
            res.status(200).send("Deployment dispatched.");
        } catch (error) {
            webhookStore.record({
                projectId: settings.id,
                projectName,
                source: `infisical:${projectRef}`,
                eventType,
                status: "error",
                reason: error instanceof Error ? error.message : "Could not dispatch deployment."
            });
            res.status(error instanceof DeploymentAlreadyRunningError ? 409 : 500).send(
                error instanceof Error ? error.message : "Could not dispatch deployment."
            );
        }
    });

    app.post("/webhook/:name", (req: Request, res: Response) => {
        const rawProjectName = req.params.name;
        const projectRef = normalizeProjectName(Array.isArray(rawProjectName) ? rawProjectName[0] : rawProjectName);
        handleWebhook(req, res, configStore.resolveProject(projectRef), `path:${projectRef}`, [projectRef, ...webhookProjectCandidates(req.body)]);
    });

    app.post("/webhook", (req: Request, res: Response) => {
        handleWebhook(req, res, resolveWebhookProject(req.body, configStore.readConfig()), "auto", webhookProjectCandidates(req.body));
    });

    function handleWebhook(req: Request, res: Response, webhookProject: { name?: string; projectName?: string; settings?: ProjectSettings; appSettings?: ProjectSettings } | null | undefined, source: string, candidates: string[]) {
        const event = readHeader(req.headers["x-gitlab-event"]);
        const projectName = webhookProject?.projectName ?? webhookProject?.name;
        const appSettings = webhookProject?.appSettings ?? webhookProject?.settings;

        if (event !== "Push Hook") {
            webhookStore.record({
                projectId: appSettings?.id,
                projectName,
                source,
                eventType: event,
                status: "ignored",
                reason: event ? `Ignored ${event}. Only Push Hook triggers deployments.` : "Ignored webhook without X-Gitlab-Event header.",
                candidates
            });
            res.status(202).send("Ignored event");
            return;
        }

        if (!projectName || !appSettings) {
            webhookStore.record({
                source,
                eventType: event,
                status: "error",
                reason: candidates.length ? `No configured project matched: ${candidates.join(", ")}` : "No configured project matched this webhook payload.",
                candidates
            });
            res.status(404).send("No config for this repository");
            return;
        }

        if (!appSettings.token) {
            webhookStore.record({
                projectId: appSettings.id,
                projectName,
                source,
                eventType: event,
                status: "error",
                reason: "Webhook secret token is not configured for this project.",
                candidates
            });
            res.status(403).send("Webhook secret token is not configured for this project.");
            return;
        }

        const signature = verifySignatureDetailed(appSettings.token, req);
        if (!signature.valid) {
            if (signature.logMessage) {
                logger.warn(signature.logMessage);
            }

            webhookStore.record({
                projectId: appSettings.id,
                projectName,
                source,
                eventType: event,
                status: "error",
                reason: signature.reason,
                candidates
            });
            res.status(signature.statusCode).send(signature.response);
            return;
        }

        if (appSettings.deploymentOnHold) {
            webhookStore.record({
                projectId: appSettings.id,
                projectName,
                source,
                eventType: event,
                status: "ignored",
                reason: "Deployment skipped because this project is on hold.",
                candidates
            });
            res.status(202).send("Deployment on hold");
            return;
        }

        if (webhookRequestsSkipDeploy(req.body)) {
            webhookStore.record({
                projectId: appSettings.id,
                projectName,
                source,
                eventType: event,
                status: "ignored",
                reason: "Deployment skipped because a commit message contains [skip-deploy].",
                candidates
            });
            res.status(202).send("Deployment skipped");
            return;
        }

        let deployment: DeploymentRecord;
        try {
            deployment = deploymentService.startDeployment(projectName, appSettings, "webhook");
        } catch (error) {
            webhookStore.record({
                projectId: appSettings.id,
                projectName,
                source,
                eventType: event,
                status: "error",
                reason: error instanceof Error ? error.message : "Could not dispatch deployment.",
                candidates,
                ...(error instanceof DeploymentAlreadyRunningError ? { deploymentId: error.deploymentId } : {})
            });
            res.status(error instanceof DeploymentAlreadyRunningError ? 409 : 500).send(
                error instanceof Error ? error.message : "Could not dispatch deployment."
            );
            return;
        }
        webhookStore.record({
            projectId: appSettings.id,
            projectName,
            source,
            eventType: event,
            status: "dispatched",
            reason: "Webhook matched project and dispatched deployment.",
            candidates,
            deploymentId: deployment.targets?.[0]?.id ?? deployment.id
        });
        logger.info("Webhook deployment dispatched.", {
            projectName,
            deploymentId: deployment.id,
            targets: (deployment.targets ?? []).map((target) => target.id)
        });
        res.status(200).send("Build worker dispatched");
    }
}

/**
 * Registers the token-protected CI deploy trigger endpoint.
 */
function registerCiDeployRoute(app: Express, dependencies: Pick<RouteDependencies, "configStore" | "deploymentService">) {
    const { configStore, deploymentService } = dependencies;

    app.post("/api/deploy/:name", (req: Request, res: Response) => {
        const rawProjectName = req.params.name;
        const projectRef = normalizeProjectName(Array.isArray(rawProjectName) ? rawProjectName[0] : rawProjectName);
        const project = configStore.resolveProject(projectRef);
        const projectName = project?.name ?? projectRef;
        const appSettings = project?.settings;

        if (!appSettings) {
            res.status(404).json({ error: "Project does not exist." });
            return;
        }

        if (!appSettings.deployToken) {
            res.status(403).json({ error: "CI deploy token is not configured for this project." });
            return;
        }

        const authHeader = req.headers.authorization || "";
        const expectedHeader = `Bearer ${appSettings.deployToken}`;
        if (authHeader !== expectedHeader) {
            res.status(401).json({ error: "Invalid CI deploy token." });
            return;
        }

        try {
            const deployment = deploymentService.startDeployment(projectName, appSettings, "ci");
            res.status(200).json({ status: "Build worker dispatched", deploymentId: deployment.id, deploymentIds: deployment.targets?.map((target) => target.id) ?? [deployment.id] });
        } catch (error) {
            if (error instanceof DeploymentAlreadyRunningError) {
                res.status(409).json({ error: error.message, deploymentId: error.deploymentId });
                return;
            }
            res.status(500).json({ error: error instanceof Error ? error.message : "Could not start deployment." });
        }
    });
}

function isRuntimeServiceAction(value: string): value is RuntimeServiceAction {
    return ["restart", "start", "stop", "pause", "unpause", "recreate", "pull"].includes(value);
}

function readHeader(value: string | string[] | undefined) {
    return Array.isArray(value) ? value[0] : value ?? "";
}

function projectSummary(name: string, settings: ProjectSettings, globalSettings: ReturnType<GlobalSettingsStore["readSettings"]>, deploymentStore: DeploymentStore) {
    const serverIds = targetServerIds(settings);
    const serverId = serverIds[0] ?? "local";
    const repositoryUrl = settings.repositoryUrl ?? "";
    const path = settings.path ?? defaultProjectPath(globalSettings, name);
    const envFilePath = settings.envFilePath ?? "";
    const deploymentOnHold = Boolean(settings.deploymentOnHold);
    const scaleToZero = settings.scaleToZero
        ? {
              ...settings.scaleToZero,
              wakeToken: settings.scaleToZero.wakeToken ? maskToken(settings.scaleToZero.wakeToken) : ""
          }
        : undefined;
    const token = settings.token ? maskToken(settings.token) : "";
    const deployToken = settings.deployToken ? maskToken(settings.deployToken) : "";
    const composeOverride = settings.composeOverride ?? "";
    const envSecrets = maskEnvSecrets(settings.envSecrets);
    const infisical = settings.infisical
        ? {
            ...settings.infisical,
            clientSecret: "",
            hasClientSecret: Boolean(settings.infisical.clientSecret),
            webhookSecret: "",
            hasWebhookSecret: Boolean(settings.infisical.webhookSecret)
        }
        : undefined;
    const deploymentStrategy = settings.deploymentStrategy === "swarm" ? "swarm" : "compose";
    const registry = settings.registry ?? { publish: false, deployFromRegistry: false };
    const traefik = settings.traefik ?? { enabled: false };
    const lastDeployment = stripInternalDeploymentFields(deploymentStore.latest(settings.id ?? name));

    return {
        id: settings.id,
        name,
        serverId,
        serverIds,
        repositoryUrl,
        path,
        envFilePath,
        deploymentOnHold,
        ...(scaleToZero ? { scaleToZero } : {}),
        token,
        deployToken,
        composeOverride,
        envSecrets,
        ...(infisical ? { infisical } : {}),
        deploymentStrategy,
        registry,
        notifications: settings.notifications ?? payloadNotificationSettings({} as ProjectPayload),
        hasComposeOverride: Boolean(composeOverride),
        traefik,
        lastDeployment,
        project: {
            id: settings.id,
            name,
            serverId,
            serverIds,
            path
        },
        git: {
            repositoryUrl,
            token
        },
        deployment: {
            deployToken,
            strategy: deploymentStrategy,
            onHold: deploymentOnHold,
            ...(scaleToZero ? { scaleToZero } : {}),
            lastDeployment
        },
        compose: {
            override: composeOverride,
            envFilePath,
            envSecrets,
            hasOverride: Boolean(composeOverride)
        }
    };
}

function stripInternalDeploymentFields<T extends { agentJobId?: string; agentStreamToken?: string; targets?: T[] } | null>(deployment: T): T {
    if (!deployment) {
        return deployment;
    }

    return {
        ...deployment,
        agentJobId: undefined,
        agentStreamToken: undefined,
        ...(deployment.targets ? { targets: deployment.targets.map((target) => stripInternalDeploymentFields(target)) } : {})
    };
}

function stripReleaseSnapshot(snapshot: ProjectReleaseSnapshot) {
    const { composeYaml, ...publicSnapshot } = snapshot;
    void composeYaml;
    return publicSnapshot;
}

function targetServerIds(settings: ProjectSettings) {
    const ids = (settings.serverIds?.length ? settings.serverIds : [settings.serverId ?? "local"])
        .map((serverId) => serverId.trim())
        .filter(Boolean);
    return [...new Set(ids.length ? ids : ["local"])];
}

function maskEnvSecrets(secrets: ProjectEnvironmentSecret[] | undefined) {
    return (secrets ?? []).map((secret) => ({
        service: secret.service,
        key: secret.key,
        value: secret.source === "inline" || !secret.source ? maskSecretValue(secret.value ?? "") : "",
        mode: secret.mode,
        source: secret.source === "vault" ? "vault" as const : secret.source === "infisical" ? "infisical" as const : "inline" as const,
        exposure: secret.mode === "docker_secret" && secret.exposure === "env" ? "env" as const : "file" as const,
        helperCommand: secret.mode === "docker_secret" && secret.exposure === "env" ? secret.helperCommand ?? "" : "",
        ...(secret.vaultSecretId ? { vaultSecretId: secret.vaultSecretId } : {}),
        ...(secret.infisicalSecretName ? { infisicalSecretName: secret.infisicalSecretName } : {}),
        ...(secret.infisicalSecretPath ? { infisicalSecretPath: secret.infisicalSecretPath } : {}),
        ...(secret.uid !== undefined ? { uid: secret.uid } : {}),
        ...(secret.gid !== undefined ? { gid: secret.gid } : {})
    }));
}

function normalizeEnvSecrets(payload: ProjectEnvironmentSecret[] | undefined, existing: ProjectEnvironmentSecret[] = [], defaultInfisicalPath = "/") {
    if (!Array.isArray(payload)) {
        return [];
    }

    return payload
        .map((secret) => {
            const service = String(secret.service ?? "").trim();
            const key = String(secret.key ?? "").trim();
            const source = secret.source === "vault" ? "vault" as const : secret.source === "infisical" ? "infisical" as const : "inline" as const;
            const vaultSecretId = String(secret.vaultSecretId ?? "").trim();
            const rawInfisicalSecretName = String(secret.infisicalSecretName ?? "").trim();
            const infisicalReference = source === "infisical"
                ? normalizeInfisicalSecretReference({
                    name: rawInfisicalSecretName,
                    path: String(secret.infisicalSecretPath ?? "").trim() || defaultInfisicalPath
                }, defaultInfisicalPath)
                : undefined;
            const infisicalSecretName = infisicalReference?.name ?? rawInfisicalSecretName;
            const infisicalSecretPath = infisicalReference?.path;
            const value = source === "inline" ? String(secret.value ?? "").trim() : "";
            const mode = source === "vault" ? "docker_secret" as const : secret.mode === "env" ? "env" as const : "docker_secret" as const;
            const exposure = mode === "docker_secret" && secret.exposure === "env" ? "env" as const : "file" as const;
            const helperCommand = exposure === "env" ? String(secret.helperCommand ?? "").trim() : "";
            const existingSecret = existing.find((candidate) =>
                candidate.service === service &&
                candidate.key === key &&
                (source === "vault" ? candidate.vaultSecretId === vaultSecretId : source === "infisical"
                    ? candidate.infisicalSecretName === infisicalSecretName && normalizeInfisicalSecretPath(candidate.infisicalSecretPath?.trim() || defaultInfisicalPath) === infisicalSecretPath
                    : candidate.source !== "vault" && candidate.source !== "infisical")
            );
            const uid = secret.uid === undefined
                ? existingSecret?.uid
                : normalizeSecretOwnerId(secret.uid, "UID", service, key);
            const gid = secret.gid === undefined
                ? existingSecret?.gid
                : normalizeSecretOwnerId(secret.gid, "GID", service, key);
            return {
                service,
                key,
                value: source === "inline" ? isMaskedSecretValue(value) ? existingSecret?.value ?? "" : value : "",
                mode,
                source,
                exposure,
                helperCommand,
                ...(mode === "docker_secret" && uid ? { uid } : {}),
                ...(mode === "docker_secret" && gid ? { gid } : {}),
                ...(source === "vault" ? { vaultSecretId } : {}),
                ...(source === "infisical" ? { infisicalSecretName, infisicalSecretPath } : {})
            };
        })
        .filter((secret) => secret.service && secret.key && (secret.source === "vault" ? secret.vaultSecretId : secret.source === "infisical" ? secret.infisicalSecretName : secret.value));
}

function normalizeSecretOwnerId(value: unknown, label: "UID" | "GID", service: string, key: string) {
    const raw = String(value ?? "").trim();
    if (!raw) return undefined;
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) > 4294967294) {
        throw new Error(`Secret owner ${label} for ${service}.${key} must be a whole number between 0 and 4294967294.`);
    }
    return String(Number(raw));
}

function normalizeInfisicalSettings(input: Partial<ProjectInfisicalSettings> | undefined, existing?: ProjectInfisicalSettings): ProjectInfisicalSettings | undefined {
    if (!input) return existing;
    const authMethod = input.authMethod === "spiffe-x509"
        ? "spiffe-x509" as const
        : input.authMethod === "universal-auth"
            ? "universal-auth" as const
            : existing?.authMethod ?? "universal-auth" as const;
    const clientSecretInput = String(input.clientSecret ?? "").trim();
    const clientSecret = authMethod === "spiffe-x509"
        ? ""
        : (!clientSecretInput || isMaskedSecretValue(clientSecretInput)
            ? existing?.clientSecret ?? ""
            : clientSecretInput);
    const webhookSecretInput = String(input.webhookSecret ?? "").trim();
    const webhookSecret = !webhookSecretInput || isMaskedSecretValue(webhookSecretInput)
        ? existing?.webhookSecret ?? ""
        : webhookSecretInput;
    const settings = {
        enabled: Boolean(input.enabled),
        siteUrl: String(input.siteUrl ?? "").trim().replace(/\/+$/, ""),
        authMethod,
        clientId: authMethod === "spiffe-x509" ? "" : String(input.clientId ?? "").trim(),
        clientSecret,
        spiffeId: String(input.spiffeId ?? existing?.spiffeId ?? "").trim(),
        projectId: String(input.projectId ?? "").trim(),
        environment: String(input.environment ?? "prod").trim() || "prod",
        secretPath: (String(input.secretPath ?? "/").trim() || "/").startsWith("/")
            ? String(input.secretPath ?? "/").trim() || "/"
            : `/${String(input.secretPath).trim()}`,
        deployOnSecretChange: Boolean(input.deployOnSecretChange ?? existing?.deployOnSecretChange),
        webhookSecret,
        webhookSignatureHeader: String(input.webhookSignatureHeader ?? existing?.webhookSignatureHeader ?? "X-Infisical-Signature").trim() || "X-Infisical-Signature"
    };
    if (!settings.enabled && !settings.clientId && !settings.clientSecret && !settings.spiffeId && !settings.projectId && !settings.deployOnSecretChange && !settings.webhookSecret) return undefined;
    return settings;
}

function normalizeInfisicalWebhookPath(value: string) {
    const segments = value.trim().split("/").map((segment) => segment.trim()).filter(Boolean);
    return `/${segments.join("/")}`;
}

function isValidHttpHeaderName(value: string) {
    return /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(value);
}

function isMaskedSecretValue(value: string) {
    return /^\*+$/.test(value) || /^[^*]+?\.\.\.[^*]+$/.test(value);
}

/**
 * Serves the built Angular app when it is available.
 */
function registerFrontendRoutes(app: Express) {
    const frontendPath = join(process.cwd(), "frontend", "dist", "frontend", "browser");
    const indexPath = join(frontendPath, "index.html");

    if (!existsSync(indexPath)) {
        app.get("/", (req: Request, res: Response) => {
            res.status(503).type("text").send("Angular frontend build missing. Run `pnpm run build:frontend`.");
        });
        return;
    }

    app.use(express.static(frontendPath));
    app.get(/.*/, (req: Request, res: Response) => {
        res.sendFile(indexPath);
    });
}
