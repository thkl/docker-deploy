import { DeploymentAlreadyRunningError, DeploymentRecord, DeploymentStore, DeploymentTrigger } from "./deploymentStore.js";
import { composeProjectNameFromPath } from "./composeProjectName.js";
import { defaultProjectPath, GlobalSettingsStore } from "./globalSettingsStore.js";
import { AgentManager } from "./agentManager.js";
import { assertSafeDeletePath } from "./checkoutCleanup.js";
import { GlobalSettings, ProjectSettings } from "./types.js";
import { RuntimeLogStream } from "./deploy.js";
import { ReleaseStore } from "./releaseStore.js";
import { VaultSecretStore } from "./vaultSecretStore.js";
import { fetchInfisicalSecrets, infisicalSecretReferenceKey } from "./infisicalSecrets.js";
import { logger } from "./logger.js";
import { isStoppedSwarmTask, isSwarmTask, sameSwarmTaskService } from "./swarmTaskCleanup.js";

/**
 * Coordinates deployment lifecycle state with the worker execution layer.
 *
 * This service is the future controller-to-agent boundary: today it starts the
 * local Docker worker directly, but later it can dispatch the same deployment
 * job to a local or remote agent.
 */
export class DeploymentService {
    private readonly activeDeployments = new Map<string, RuntimeLogStream>();
    private readonly serverQueues = new Map<string, Promise<void>>();
    private readonly scheduledDeploymentTargets = new Set<string>();
    private readonly deploymentReconciliations = new Map<string, Promise<void>>();
    private readonly remoteDeploymentRecoveries = new Map<string, Promise<void>>();
    private readonly startupConcurrentRuns = new Map<string, { projectName: string; runIds: string[]; targets: DeploymentRecord[] }>();
    private readonly resolvingConcurrentProjects = new Set<string>();
    private readonly startupConcurrentFailureLogged = new Set<string>();

    constructor(
        private readonly deploymentStore: DeploymentStore,
        private readonly releaseStore: ReleaseStore,
        private readonly globalSettingsStore: GlobalSettingsStore,
        private readonly vaultSecretStore: VaultSecretStore,
        private readonly agentManager: AgentManager,
        private readonly broadcastDeployment: (projectName: string) => void,
        private readonly refreshRuntimeStatus: (projectName: string) => void | Promise<void> = () => {},
        private readonly publishDeployment: (projectName: string, deployment: DeploymentRecord | null) => void = () => {},
        private readonly refreshServerHealth: (serverId: string) => void | Promise<void> = () => {}
    ) {}

    /**
     * Creates a deployment record, starts the worker, and wires worker callbacks
     * into persisted deployment history plus WebSocket broadcasts.
     */
    startDeployment(projectName: string, appSettings: ProjectSettings, trigger: DeploymentTrigger) {
        this.throwIfStartupCancellationPending(projectName, appSettings);
        const configuredServerIds = this.targetDeploymentServerIds(appSettings);
        const masterServerId = this.registryFanoutMasterServerId(appSettings, configuredServerIds);
        const serverIds = masterServerId
            ? [masterServerId, ...configuredServerIds.filter((serverId) => serverId !== masterServerId)]
            : configuredServerIds;
        const run = this.deploymentStore.startRun(projectName, trigger, serverIds, masterServerId ?? undefined);
        this.broadcastDeploymentUpdate(projectName, run);
        const targets = run.targets ?? [];
        const masterTarget = masterServerId ? targets.find((target) => target.serverId === masterServerId) : undefined;
        if (masterTarget) {
            this.startDeploymentTarget(projectName, appSettings, masterTarget, masterTarget.serverId);
        } else {
            for (const target of targets) {
                this.startDeploymentTarget(projectName, appSettings, target, target.serverId);
            }
        }
        return run;
    }

    /**
     * Starts a rollback deployment from a captured release snapshot.
     */
    rollbackRelease(projectName: string, appSettings: ProjectSettings, releaseId: string) {
        this.throwIfStartupCancellationPending(projectName, appSettings);
        const release = this.releaseStore.get(appSettings.id ?? projectName, releaseId);
        if (!release) {
            throw new Error("Release snapshot does not exist.");
        }
        if (!release.rollbackAvailable) {
            throw new Error(release.rollbackUnavailableReason || "This release snapshot cannot be rolled back safely.");
        }

        const run = this.deploymentStore.startRun(projectName, "rollback", [release.serverId]);
        this.broadcastDeploymentUpdate(projectName, run);
        const target = run.targets?.[0];
        if (target) {
            this.startRollbackTarget(projectName, appSettings, release, target, release.serverId);
        }
        return run;
    }

    private startDeploymentTarget(
        projectName: string,
        appSettings: ProjectSettings,
        deployment: DeploymentRecord,
        serverId: string,
        releaseSnapshot?: NonNullable<ReturnType<ReleaseStore["get"]>>
    ) {
        if (this.scheduledDeploymentTargets.has(deployment.id) || this.activeDeployments.has(deployment.id)) {
            return;
        }
        this.scheduledDeploymentTargets.add(deployment.id);
        const previous = this.serverQueues.get(serverId) ?? Promise.resolve();
        const queued = previous
            .catch(() => undefined)
            .then(() => releaseSnapshot
                ? this.dispatchRegistrySnapshotReplica(projectName, appSettings, deployment, serverId, releaseSnapshot)
                : this.dispatchDeploymentTarget(projectName, appSettings, deployment, serverId))
            .catch((error) => {
                const current = this.deploymentStore.get(deployment.id);
                if (current?.status !== "running") return;
                this.deploymentStore.finish(projectName, deployment.id, "failed", {
                    error: readErrorMessage(error),
                    exitCode: "dispatch",
                    phase: "failed"
                });
                this.scheduledDeploymentTargets.delete(deployment.id);
                this.broadcastDeploymentUpdate(projectName);
                this.failQueuedRegistryReplicas(projectName, deployment, appSettings, "The primary target could not start deployment.");
            });
        const settled = queued.finally(() => {
            if (this.serverQueues.get(serverId) === settled) {
                this.serverQueues.delete(serverId);
            }
        });
        this.serverQueues.set(serverId, settled);
    }

    private async dispatchDeploymentTarget(projectName: string, appSettings: ProjectSettings, deployment: DeploymentRecord, serverId: string) {
        const current = this.deploymentStore.get(deployment.id);
        if (current?.status !== "running") {
            this.scheduledDeploymentTargets.delete(deployment.id);
            return;
        }

        let targetSettings: ProjectSettings;
        try {
            targetSettings = await this.resolveDeploymentSecrets(this.registryTargetSettings(appSettings, deployment, serverId));
        } catch (error) {
            this.deploymentStore.finish(projectName, deployment.id, "failed", {
                error: error instanceof Error ? error.message : "Could not resolve deployment secrets.",
                exitCode: "secret-resolution",
                phase: "failed"
            });
            this.broadcastDeploymentUpdate(projectName);
            this.scheduledDeploymentTargets.delete(deployment.id);
            this.failQueuedRegistryReplicas(projectName, deployment, appSettings, "The primary target could not prepare deployment secrets.");
            return;
        }
        const globalSettings = this.globalSettingsStore.readSettings();
        this.deploymentStore.setPhase(projectName, deployment.id, "dispatching");
        this.broadcastDeploymentUpdate(projectName);
        await this.refreshServerHealth(serverId);

        const agent = this.agentManager.getClient(serverId);
        const deploymentRun = agent.deployProject(projectName, targetSettings, globalSettings, {
            onAccepted: (job) => {
                this.deploymentStore.setAgentJob(projectName, deployment.id, job);
                this.deploymentStore.setPhase(projectName, deployment.id, "running");
                this.broadcastDeploymentUpdate(projectName);
            },
            onOutput: (stream, chunk) => {
                if (this.deploymentStore.get(deployment.id)?.status === "running") {
                    this.deploymentStore.setPhase(projectName, deployment.id, "running");
                }
                this.deploymentStore.append(projectName, deployment.id, stream, chunk);
                this.broadcastDeployment(projectName);
                this.publishDeployment(projectName, this.deploymentStore.latest(projectName));
            },
            onSuccess: () => {
                this.handleSuccessfulDeployment(projectName, deployment, targetSettings, globalSettings);
            },
            onFailure: (error) => {
                const current = this.deploymentStore.get(deployment.id);
                if (current?.status !== "running") {
                    return;
                }
                this.activeDeployments.delete(deployment.id);
                if (error.code === "remote-agent-job-lost") {
                    this.deploymentStore.setPhase(projectName, deployment.id, "reconnecting");
                    this.deploymentStore.append(
                        projectName,
                        deployment.id,
                        "stdout",
                        "--> Remote agent restarted before deployment completion was recorded. Waiting for runtime reconciliation.\n"
                    );
                    this.broadcastDeployment(projectName);
                    void this.reconcileDeployment(
                        projectName,
                        deployment.id,
                        targetSettings,
                        globalSettings,
                        "Remote agent restarted before deployment completion was recorded",
                        "remote-agent-restart"
                    );
                    return;
                }
                this.deploymentStore.finish(projectName, deployment.id, "failed", {
                    error: error.message,
                    exitCode: error.code,
                    phase: "failed"
                });
                this.scheduledDeploymentTargets.delete(deployment.id);
                this.broadcastDeploymentUpdate(projectName);
                void this.refreshServerHealth(serverId);
                this.failQueuedRegistryReplicas(projectName, deployment, appSettings, "The primary target failed before publishing the registry image.");
            }
        });

        if (isRuntimeLogStream(deploymentRun)) {
            this.activeDeployments.set(deployment.id, deploymentRun);
        }

        Promise.resolve(deploymentRun).then((stream) => {
            const current = this.deploymentStore.get(deployment.id);
            if (stream && current?.status === "running") {
                this.activeDeployments.set(deployment.id, stream);
            }
        }).catch((error) => {
            this.activeDeployments.delete(deployment.id);
            this.deploymentStore.finish(projectName, deployment.id, "failed", {
                error: error instanceof Error ? error.message : "Could not dispatch deployment.",
                exitCode: "dispatch",
                phase: "failed"
            });
            this.scheduledDeploymentTargets.delete(deployment.id);
            this.broadcastDeploymentUpdate(projectName);
            void this.refreshServerHealth(serverId);
            this.failQueuedRegistryReplicas(projectName, deployment, appSettings, "The primary target could not start the registry image deployment.");
        });

        return;
    }

    private async dispatchRegistrySnapshotReplica(
        projectName: string,
        appSettings: ProjectSettings,
        deployment: DeploymentRecord,
        serverId: string,
        release: NonNullable<ReturnType<ReleaseStore["get"]>>
    ) {
        const current = this.deploymentStore.get(deployment.id);
        if (current?.status !== "running") {
            this.scheduledDeploymentTargets.delete(deployment.id);
            return;
        }

        let targetSettings: ProjectSettings;
        try {
            targetSettings = await this.resolveDeploymentSecrets(this.registryTargetSettings(appSettings, deployment, serverId));
        } catch (error) {
            this.deploymentStore.finish(projectName, deployment.id, "failed", {
                error: error instanceof Error ? error.message : "Could not resolve deployment secrets.",
                exitCode: "secret-resolution",
                phase: "failed"
            });
            this.scheduledDeploymentTargets.delete(deployment.id);
            this.broadcastDeploymentUpdate(projectName);
            return;
        }

        const globalSettings = this.globalSettingsStore.readSettings();
        const targetRelease = {
            ...release,
            serverId,
            projectPath: targetSettings.path ?? defaultProjectPath(globalSettings, projectName)
        };
        this.deploymentStore.setPhase(projectName, deployment.id, "dispatching");
        this.broadcastDeploymentUpdate(projectName);
        await this.refreshServerHealth(serverId);

        const agent = this.agentManager.getClient(serverId);
        const deploymentRun = agent.deployReleaseSnapshot(targetRelease, globalSettings, {
            onAccepted: (job) => {
                this.deploymentStore.setAgentJob(projectName, deployment.id, job);
                this.deploymentStore.setPhase(projectName, deployment.id, "running");
                this.broadcastDeploymentUpdate(projectName);
            },
            onOutput: (stream, chunk) => {
                if (this.deploymentStore.get(deployment.id)?.status === "running") {
                    this.deploymentStore.setPhase(projectName, deployment.id, "running");
                }
                this.deploymentStore.append(projectName, deployment.id, stream, chunk);
                this.broadcastDeployment(projectName);
                this.publishDeployment(projectName, this.deploymentStore.latest(projectName));
            },
            onSuccess: () => this.handleSuccessfulDeployment(projectName, deployment, targetSettings, globalSettings),
            onFailure: (error) => {
                const latest = this.deploymentStore.get(deployment.id);
                if (latest?.status !== "running") return;
                this.activeDeployments.delete(deployment.id);
                if (error.code === "remote-agent-job-lost") {
                    this.deploymentStore.setPhase(projectName, deployment.id, "reconnecting");
                    this.deploymentStore.append(projectName, deployment.id, "stdout", "--> Remote agent restarted before registry image deployment was recorded. Waiting for runtime reconciliation.\n");
                    this.broadcastDeploymentUpdate(projectName);
                    void this.reconcileDeployment(projectName, deployment.id, targetSettings, globalSettings, "Remote agent restarted before registry image deployment was recorded", "remote-agent-restart");
                    return;
                }
                this.deploymentStore.finish(projectName, deployment.id, "failed", {
                    error: error.message,
                    exitCode: error.code,
                    phase: "failed"
                });
                this.scheduledDeploymentTargets.delete(deployment.id);
                this.broadcastDeploymentUpdate(projectName);
                void this.refreshServerHealth(serverId);
            }
        }, { appSettings: targetSettings, requireRegistryPull: true });

        if (isRuntimeLogStream(deploymentRun)) {
            this.activeDeployments.set(deployment.id, deploymentRun);
        }
        Promise.resolve(deploymentRun).then((stream) => {
            const latest = this.deploymentStore.get(deployment.id);
            if (stream && latest?.status === "running") this.activeDeployments.set(deployment.id, stream);
        }).catch((error) => {
            this.activeDeployments.delete(deployment.id);
            this.deploymentStore.finish(projectName, deployment.id, "failed", {
                error: readErrorMessage(error),
                exitCode: "dispatch",
                phase: "failed"
            });
            this.scheduledDeploymentTargets.delete(deployment.id);
            this.broadcastDeploymentUpdate(projectName);
            void this.refreshServerHealth(serverId);
        });
    }

    private startRollbackTarget(projectName: string, appSettings: ProjectSettings, release: NonNullable<ReturnType<ReleaseStore["get"]>>, deployment: DeploymentRecord, serverId: string) {
        const previous = this.serverQueues.get(serverId) ?? Promise.resolve();
        const queued = previous
            .catch(() => undefined)
            .then(() => this.dispatchRollbackTarget(projectName, appSettings, release, deployment, serverId));
        this.serverQueues.set(serverId, queued.finally(() => {
            if (this.serverQueues.get(serverId) === queued) {
                this.serverQueues.delete(serverId);
            }
        }));
    }

    private async dispatchRollbackTarget(projectName: string, appSettings: ProjectSettings, release: NonNullable<ReturnType<ReleaseStore["get"]>>, deployment: DeploymentRecord, serverId: string) {
        const current = this.deploymentStore.get(deployment.id);
        if (current?.status !== "running") {
            return;
        }

        let targetSettings: ProjectSettings;
        try {
            targetSettings = await this.resolveDeploymentSecrets({ ...appSettings, serverId });
        } catch (error) {
            this.deploymentStore.finish(projectName, deployment.id, "failed", {
                error: error instanceof Error ? error.message : "Could not resolve rollback secrets.",
                exitCode: "secret-resolution",
                phase: "failed"
            });
            this.broadcastDeploymentUpdate(projectName);
            return;
        }
        const globalSettings = this.globalSettingsStore.readSettings();
        this.deploymentStore.setPhase(projectName, deployment.id, "dispatching");
        this.deploymentStore.append(projectName, deployment.id, "stdout", `--> Rolling back to release ${release.id} from ${release.createdAt}.\n`);
        this.broadcastDeploymentUpdate(projectName);
        await this.refreshServerHealth(serverId);

        const agent = this.agentManager.getClient(serverId);
        const deploymentRun = agent.deployReleaseSnapshot(release, globalSettings, {
            onAccepted: (job) => {
                this.deploymentStore.setAgentJob(projectName, deployment.id, job);
                this.deploymentStore.setPhase(projectName, deployment.id, "running");
                this.broadcastDeploymentUpdate(projectName);
            },
            onOutput: (stream, chunk) => {
                if (this.deploymentStore.get(deployment.id)?.status === "running") {
                    this.deploymentStore.setPhase(projectName, deployment.id, "running");
                }
                this.deploymentStore.append(projectName, deployment.id, stream, chunk);
                this.broadcastDeployment(projectName);
                this.publishDeployment(projectName, this.deploymentStore.latest(projectName));
            },
            onSuccess: () => {
                void this.finishSuccessfulDeployment(projectName, deployment.id, targetSettings, globalSettings);
            },
            onFailure: (error) => {
                const current = this.deploymentStore.get(deployment.id);
                if (current?.status !== "running") {
                    return;
                }
                this.activeDeployments.delete(deployment.id);
                this.deploymentStore.finish(projectName, deployment.id, "failed", {
                    error: error.message,
                    exitCode: error.code,
                    phase: "failed"
                });
                this.broadcastDeploymentUpdate(projectName);
                void this.refreshServerHealth(serverId);
            }
        }, { appSettings: targetSettings });

        if (isRuntimeLogStream(deploymentRun)) {
            this.activeDeployments.set(deployment.id, deploymentRun);
        }

        Promise.resolve(deploymentRun).then((stream) => {
            const current = this.deploymentStore.get(deployment.id);
            if (stream && current?.status === "running") {
                this.activeDeployments.set(deployment.id, stream);
            }
        }).catch((error) => {
            this.activeDeployments.delete(deployment.id);
            this.deploymentStore.finish(projectName, deployment.id, "failed", {
                error: error instanceof Error ? error.message : "Could not dispatch rollback.",
                exitCode: "dispatch",
                phase: "failed"
            });
            this.broadcastDeploymentUpdate(projectName);
            void this.refreshServerHealth(serverId);
        });
    }

    private async finishSuccessfulDeployment(projectName: string, deploymentId: string, appSettings: ProjectSettings, globalSettings: GlobalSettings) {
        const current = this.deploymentStore.get(deploymentId);
        if (current?.status !== "running") {
            return undefined;
        }

        this.activeDeployments.delete(deploymentId);
        this.deploymentStore.setPhase(projectName, deploymentId, "cleanup");
        const release = await this.captureReleaseSnapshot(projectName, deploymentId, appSettings, globalSettings);
        await this.cleanupCheckoutAfterDeploy(projectName, deploymentId, appSettings, globalSettings);
        await this.cleanupStoppedSwarmTaskContainers(projectName, deploymentId, appSettings, globalSettings);
        this.deploymentStore.finish(projectName, deploymentId, "succeeded", { phase: "succeeded" });
        this.broadcastDeploymentUpdate(projectName);
        void this.refreshServerHealth(appSettings.serverId ?? "local");
        void this.refreshRuntimeStatus(projectName);
        return release;
    }

    /**
     * Removes exited Swarm task containers after finding a live replacement
     * on another verified node, or confirming that their service was pruned.
     */
    private async cleanupStoppedSwarmTaskContainers(projectName: string, deploymentId: string, appSettings: ProjectSettings, globalSettings: GlobalSettings) {
        if (appSettings.deploymentStrategy !== "swarm") return;

        const stackName = composeProjectNameFromPath(appSettings.path ?? defaultProjectPath(globalSettings, projectName), projectName);
        const configuredServerIds = appSettings.serverIds?.length ? appSettings.serverIds : [appSettings.serverId ?? "local"];
        const managerServerId = this.agentManager.findSwarmManagerServerId(configuredServerIds)
            ?? (configuredServerIds.includes("local") ? "local" : appSettings.serverId ?? "local");
        // Include the controller's local Docker daemon as it can be a Swarm
        // node too; remote agents alone may miss the replacement task.
        const serverIds = ["local", ...this.agentManager.listOnlineSwarmServerIds().filter((serverId) => serverId !== "local")];
        if (serverIds.length < 2) {
            this.appendDeploymentLine(projectName, deploymentId, "stdout", "--> Swarm task cleanup skipped: fewer than two online Swarm node agents are available.");
            return;
        }

        this.appendDeploymentLine(projectName, deploymentId, "stdout", "--> Checking for stopped Swarm task containers with a running replacement or a pruned service...");
        let activeServiceIds: string[] | undefined;
        try {
            const stackStatus = await this.agentManager.getClient(managerServerId).inspectStatus(projectName, appSettings, globalSettings);
            if (stackStatus.status !== "unknown" && stackStatus.status !== "error" && !stackStatus.error) {
                activeServiceIds = stackStatus.services.flatMap((service) => service.containerId ? [service.containerId] : []);
            } else {
                this.appendDeploymentLine(projectName, deploymentId, "stderr", "--> Swarm task cleanup could not verify active stack services; orphan cleanup is disabled for this run.");
            }
        } catch (error) {
            this.appendDeploymentLine(projectName, deploymentId, "stderr", `--> Swarm task cleanup could not verify active stack services: ${readErrorMessage(error)}`);
        }

        const nodeResults = await Promise.all(serverIds.map(async (serverId) => {
            try {
                const agent = this.agentManager.getClient(serverId);
                const topology = await agent.inspectDocker();
                if (!topology.available || !topology.nodeId || !["swarm-manager", "swarm-worker"].includes(topology.mode)) {
                    return null;
                }
                const inventory = await agent.inspectContainers();
                return {
                    serverId,
                    nodeId: topology.nodeId,
                    clusterKey: topology.swarmClusterId ? `cluster:${topology.swarmClusterId}` : `node:${topology.nodeId}`,
                    containers: inventory.containers
                };
            } catch (error) {
                this.appendDeploymentLine(projectName, deploymentId, "stderr", `--> Swarm task cleanup could not inspect ${serverId}: ${readErrorMessage(error)}`);
                return null;
            }
        }));
        const inspectedNodes = nodeResults.filter((node): node is NonNullable<typeof node> => node !== null);
        const nodesByDockerNodeId = new Map<string, (typeof inspectedNodes)[number]>();
        for (const node of inspectedNodes) {
            const identity = `${node.clusterKey}:${node.nodeId}`;
            if (!nodesByDockerNodeId.has(identity)) {
                nodesByDockerNodeId.set(identity, node);
            }
        }
        const nodes = [...nodesByDockerNodeId.values()];
        if (nodes.length < 2) {
            this.appendDeploymentLine(projectName, deploymentId, "stdout", "--> Swarm task cleanup skipped: fewer than two Swarm nodes could be inspected.");
            return;
        }

        const stackContainers = nodes.flatMap((node) => node.containers
            .filter((container) => container.composeProject === stackName && isSwarmTask(container))
            .map((container) => ({ ...node, container })));
        const stoppedTasks = stackContainers.filter(({ container }) => isStoppedSwarmTask(container));
        this.appendDeploymentLine(
            projectName,
            deploymentId,
            "stdout",
            `--> Swarm task inventory: inspected ${nodes.length} node(s), found ${stackContainers.length} project task container(s), ${stoppedTasks.length} stopped.`
        );
        let removedCount = 0;

        for (const stopped of stoppedTasks) {
            const replacementNodes = stackContainers.filter((candidate) => candidate.container.state === "running"
                && candidate.container.id !== stopped.container.id
                && candidate.clusterKey === stopped.clusterKey
                && sameSwarmTaskService(stopped.container, candidate.container));
            const serviceStillInStack = !stopped.container.swarmServiceId
                || activeServiceIds === undefined
                || activeServiceIds.some((serviceId) => stopped.container.swarmServiceId!.startsWith(serviceId));
            let removed = false;

            for (const replacement of replacementNodes) {
                try {
                    // Recheck both sides immediately before removal to avoid acting on stale inventory.
                    const replacementInventory = await this.agentManager.getClient(replacement.serverId).inspectContainers();
                    const replacementStillRunning = replacementInventory.containers.some((container) => container.state === "running"
                        && container.id !== stopped.container.id
                        && container.composeProject === stackName
                        && sameSwarmTaskService(stopped.container, container));
                    if (!replacementStillRunning) continue;

                    const stoppedInventory = await this.agentManager.getClient(stopped.serverId).inspectContainers();
                    const stoppedStillStopped = stoppedInventory.containers.some((container) => container.id === stopped.container.id
                        && container.composeProject === stackName
                        && isStoppedSwarmTask(container));
                    if (!stoppedStillStopped) continue;

                    const result = await this.agentManager.getClient(stopped.serverId).containerAction(stopped.container.id, "remove");
                    removedCount++;
                    this.appendDeploymentLine(projectName, deploymentId, "stdout", `--> Removed stopped Swarm task container ${stopped.container.name} from ${stopped.serverId}; the same service is running on ${replacement.serverId}.`);
                    this.appendDeploymentLine(projectName, deploymentId, "stdout", `--> ${result.output}`);
                    removed = true;
                    break;
                } catch (error) {
                    this.appendDeploymentLine(projectName, deploymentId, "stderr", `--> Could not remove stopped Swarm task container ${stopped.container.name} from ${stopped.serverId}: ${readErrorMessage(error)}`);
                    removed = true;
                    break;
                }
            }

            if (!removed && !serviceStillInStack && activeServiceIds !== undefined) {
                try {
                    // A pruned/renamed service has no live replacement. Remove
                    // its stopped task only after confirming it is still stopped.
                    const currentInventory = await this.agentManager.getClient(stopped.serverId).inspectContainers();
                    const stillStopped = currentInventory.containers.some((container) => container.id === stopped.container.id
                        && container.composeProject === stackName
                        && container.swarmServiceId === stopped.container.swarmServiceId
                        && ["exited", "dead"].includes(container.state));
                    if (!stillStopped) continue;

                    const result = await this.agentManager.getClient(stopped.serverId).containerAction(stopped.container.id, "remove");
                    removedCount++;
                    this.appendDeploymentLine(projectName, deploymentId, "stdout", `--> Removed stopped orphan Swarm task container ${stopped.container.name} from ${stopped.serverId}; its service is no longer in stack ${stackName}.`);
                    this.appendDeploymentLine(projectName, deploymentId, "stdout", `--> ${result.output}`);
                    removed = true;
                } catch (error) {
                    this.appendDeploymentLine(projectName, deploymentId, "stderr", `--> Could not remove stopped orphan Swarm task container ${stopped.container.name} from ${stopped.serverId}: ${readErrorMessage(error)}`);
                    removed = true;
                }
            }
            if (removed) continue;
        }

        const cleanupSummary = removedCount
            ? `--> Swarm task cleanup removed ${removedCount} stopped container(s).`
            : stoppedTasks.length
                ? `--> Swarm task cleanup found ${stoppedTasks.length} stopped task container(s), but none had a confirmed running replacement on another node.`
                : `--> Swarm task cleanup found no stopped task containers for stack ${stackName}.`;
        this.appendDeploymentLine(projectName, deploymentId, "stdout", cleanupSummary);
    }

    private handleSuccessfulDeployment(projectName: string, deployment: DeploymentRecord, appSettings: ProjectSettings, globalSettings: GlobalSettings) {
        void this.finishSuccessfulDeployment(projectName, deployment.id, appSettings, globalSettings).then((release) => {
            this.scheduledDeploymentTargets.delete(deployment.id);
            this.startQueuedRegistryReplicas(projectName, deployment, appSettings, release);
        }).catch((error) => {
            this.scheduledDeploymentTargets.delete(deployment.id);
            const current = this.deploymentStore.get(deployment.id);
            if (current?.status === "running") {
                this.deploymentStore.finish(projectName, deployment.id, "failed", {
                    error: readErrorMessage(error),
                    exitCode: "deployment-finalization",
                    phase: "failed"
                });
            }
            this.broadcastDeploymentUpdate(projectName);
            this.failQueuedRegistryReplicas(projectName, deployment, appSettings, "The primary target could not finish before replica deployment.");
        });
    }

    private startQueuedRegistryReplicas(
        projectName: string,
        masterDeployment: DeploymentRecord,
        appSettings: ProjectSettings,
        release?: NonNullable<ReturnType<ReleaseStore["get"]>>
    ) {
        const run = masterDeployment.runId ? this.deploymentStore.getRun(masterDeployment.runId) : null;
        if (!run?.masterServerId || !run.targets?.length) {
            return;
        }
        const masterServerId = run.masterServerId;
        const masterTarget = run.targets.find((target) => target.serverId === masterServerId);
        if (!masterTarget || masterTarget.serverId !== masterDeployment.serverId || masterTarget.status !== "succeeded") {
            return;
        }

        for (const target of run.targets.filter((target) => target.serverId !== masterServerId)) {
            if (target.status !== "running") continue;
            this.appendDeploymentLine(projectName, target.id, "stdout", `--> Primary target ${masterDeployment.serverId} published the image; pulling the shared registry image now.`);
            const reusableSnapshot = release && !release.sourceCheckoutRequired && release.buildServices.length === 0 ? release : undefined;
            this.startDeploymentTarget(projectName, appSettings, target, target.serverId, reusableSnapshot);
        }
    }

    private failQueuedRegistryReplicas(projectName: string, deployment: DeploymentRecord, appSettings: ProjectSettings, reason: string) {
        const run = deployment.runId ? this.deploymentStore.getRun(deployment.runId) : null;
        if (!run?.masterServerId || !run.targets?.length) {
            return;
        }
        const masterServerId = run.masterServerId;
        if (masterServerId !== deployment.serverId) return;

        for (const target of run.targets.filter((candidate) => candidate.serverId !== masterServerId)) {
            if (target.status !== "running" || target.phase !== "queued") continue;
            const message = `Replica deployment was not started because primary target ${deployment.serverId} failed. ${reason}`;
            this.appendDeploymentLine(projectName, target.id, "stderr", `--> ${message}`);
            this.deploymentStore.finish(projectName, target.id, "failed", {
                error: message,
                exitCode: "registry-master-failed",
                phase: "failed"
            });
        }
        this.broadcastDeploymentUpdate(projectName);
    }

    private registryFanoutMasterServerId(appSettings: ProjectSettings, serverIds: string[]) {
        if (!this.registryFanoutEnabled(appSettings, serverIds)) {
            return null;
        }
        const primaryServerId = appSettings.serverId?.trim();
        return primaryServerId && serverIds.includes(primaryServerId) ? primaryServerId : serverIds[0] ?? null;
    }

    private registryFanoutEnabled(appSettings: ProjectSettings, serverIds: string[]) {
        return appSettings.deploymentStrategy !== "swarm"
            && serverIds.length > 1
            && Boolean(appSettings.registry?.publish)
            && Boolean(appSettings.registry?.deployFromRegistry);
    }

    private registryTargetSettings(appSettings: ProjectSettings, deployment: DeploymentRecord, serverId: string): ProjectSettings {
        const run = deployment.runId ? this.deploymentStore.getRun(deployment.runId) : null;
        const masterServerId = run?.masterServerId;
        const isReplica = Boolean(masterServerId) && masterServerId !== serverId;
        if (!isReplica) {
            return { ...appSettings, serverId };
        }

        return {
            ...appSettings,
            serverId,
            registry: {
                ...appSettings.registry,
                publish: false,
                deployFromRegistry: true
            }
        };
    }

    private reconcileQueuedRegistryReplica(projectName: string, deployment: DeploymentRecord, appSettings: ProjectSettings) {
        const run = deployment.runId ? this.deploymentStore.getRun(deployment.runId) : null;
        if (!run?.masterServerId || !run.targets?.length) return false;
        const masterServerId = run.masterServerId;
        const master = run.targets.find((target) => target.serverId === masterServerId);
        if (!master) return false;
        if (deployment.serverId === master.serverId) return false;

        if (master.status === "failed") {
            this.failQueuedRegistryReplicas(projectName, master, appSettings, "The primary build/publish target failed.");
            return true;
        }
        if (master.status !== "succeeded") {
            return true;
        }
        if (deployment.phase === "queued" && !deployment.agentJobId) {
            this.appendDeploymentLine(projectName, deployment.id, "stdout", `--> Primary target ${master.serverId} has published the registry image; starting this replica.`);
            this.startDeploymentTarget(projectName, appSettings, deployment, deployment.serverId);
            return true;
        }
        return false;
    }

    private async captureReleaseSnapshot(projectName: string, deploymentId: string, appSettings: ProjectSettings, globalSettings: GlobalSettings) {
        const deployment = this.deploymentStore.get(deploymentId);
        if (!deployment) {
            return undefined;
        }

        try {
            const agent = this.agentManager.getClient(appSettings.serverId ?? "local");
            const snapshot = await agent.captureReleaseSnapshot(projectName, appSettings, globalSettings);
            const release = this.releaseStore.save(projectName, deployment, snapshot, globalSettings.releaseSnapshotLimit);
            this.appendDeploymentLine(projectName, deploymentId, "stdout", release.rollbackAvailable
                ? `--> Release snapshot saved: ${release.id}.`
                : `--> Release snapshot saved: ${release.id}. Rollback unavailable because ${release.rollbackUnavailableReason}`);
            return release;
        } catch (error) {
            this.appendDeploymentLine(projectName, deploymentId, "stderr", `--> Release snapshot skipped: ${readErrorMessage(error)}`);
            return undefined;
        }
    }

    private async cleanupCheckoutAfterDeploy(projectName: string, deploymentId: string, appSettings: ProjectSettings, globalSettings: GlobalSettings) {
        await this.cleanupTempDeploymentCheckout(projectName, appSettings, globalSettings, deploymentId);
        await this.cleanupReleaseDeploymentCheckout(projectName, appSettings, globalSettings, deploymentId);
    }

    private async cleanupTempDeploymentCheckout(projectName: string, appSettings: ProjectSettings, globalSettings: GlobalSettings, deploymentId?: string) {
        if (!globalSettings.cleanupAfterDeploy) {
            this.logCleanupLine(projectName, deploymentId, "stdout", "--> Cleanup after deploy disabled in global settings.");
            return;
        }

        const serverId = appSettings.serverId ?? "local";
        const agent = this.agentManager.getClient(serverId);
        this.logCleanupLine(projectName, deploymentId, "stdout", "--> Cleanup after deploy requested. Verifying temporary checkout bind mounts...");

        try {
            const checkoutPath = assertSafeDeletePath(tempDeployPath(appSettings.path ?? defaultProjectPath(globalSettings, projectName)), globalSettings.dataRoot);
            const bindMountInspection = await agent.inspectCheckoutBindMounts(checkoutPath);
            if (bindMountInspection.references.length > 0) {
                this.logCleanupLine(projectName, deploymentId, "stdout", `--> Cleanup skipped: ${bindMountInspection.references.length} running bind mount(s) still reference the temporary checkout.`);
                for (const reference of bindMountInspection.references.slice(0, 5)) {
                    this.logCleanupLine(projectName, deploymentId, "stdout", `--> Active mount: ${reference.containerName || reference.containerId || "container"} ${reference.source}:${reference.target}`);
                }
                if (bindMountInspection.references.length > 5) {
                    this.logCleanupLine(projectName, deploymentId, "stdout", `--> ${bindMountInspection.references.length - 5} more active temporary-checkout mount(s) omitted.`);
                }
                return;
            }

            const cleanup = await agent.deleteCheckout(checkoutPath);
            for (const step of cleanup.steps) {
                this.logCleanupLine(projectName, deploymentId, "stdout", `--> ${step}`);
            }
            this.logCleanupLine(projectName, deploymentId, "stdout", "--> Cleanup after deploy completed.");
        } catch (error) {
            this.logCleanupLine(projectName, deploymentId, "stderr", `--> Cleanup after deploy skipped: ${readErrorMessage(error)}`);
        }
    }

    private async cleanupReleaseDeploymentCheckout(projectName: string, appSettings: ProjectSettings, globalSettings: GlobalSettings, deploymentId?: string) {
        if (!globalSettings.cleanupAfterDeploy) {
            return;
        }

        const serverId = appSettings.serverId ?? "local";
        const agent = this.agentManager.getClient(serverId);
        this.logCleanupLine(projectName, deploymentId, "stdout", "--> Verifying stable release checkout bind mounts...");

        try {
            const releasePath = assertSafeDeletePath(releaseDeployPath(appSettings.path ?? defaultProjectPath(globalSettings, projectName)), globalSettings.dataRoot);
            const bindMountInspection = await agent.inspectCheckoutBindMounts(releasePath);
            if (bindMountInspection.references.length > 0) {
                this.logCleanupLine(projectName, deploymentId, "stdout", `--> Release cleanup skipped: ${bindMountInspection.references.length} running bind mount(s) still reference the stable release checkout.`);
                return;
            }

            const cleanup = await agent.deleteCheckout(releasePath);
            for (const step of cleanup.steps) {
                this.logCleanupLine(projectName, deploymentId, "stdout", `--> ${step}`);
            }
            this.logCleanupLine(projectName, deploymentId, "stdout", "--> Release checkout cleanup completed.");
        } catch (error) {
            this.logCleanupLine(projectName, deploymentId, "stderr", `--> Release cleanup skipped: ${readErrorMessage(error)}`);
        }
    }

    private appendDeploymentLine(projectName: string, deploymentId: string, stream: "stdout" | "stderr", message: string) {
        this.deploymentStore.append(projectName, deploymentId, stream, `${message}\n`);
        this.broadcastDeployment(projectName);
        this.publishDeployment(projectName, this.deploymentStore.latest(projectName));
    }

    private logCleanupLine(projectName: string, deploymentId: string | undefined, stream: "stdout" | "stderr", message: string) {
        if (deploymentId) {
            this.appendDeploymentLine(projectName, deploymentId, stream, message);
            return;
        }

        const line = `[deployment-cleanup] ${projectName}: ${message}`;
        if (stream === "stderr") {
            logger.error(line);
        } else {
            logger.info(line);
        }
    }

    /**
     * Cancels the latest active deployment for a project in this controller
     * process and records it as a failed deployment with a canceled exit code.
     */
    cancelDeployment(projectName: string, appSettings: ProjectSettings) {
        const latest = this.deploymentStore.latest(appSettings.id ?? projectName);
        if (latest?.status !== "running") {
            throw new Error("No running deployment exists for this project.");
        }

        const targets = latest.targets?.length ? latest.targets : [latest];
        if (!targets.some((target) => this.activeDeployments.has(target.id))) {
            throw new Error("This deployment is not active in the current controller process.");
        }

        for (const target of targets) {
            this.scheduledDeploymentTargets.delete(target.id);
            const targetStream = this.activeDeployments.get(target.id);
            if (targetStream) {
                this.activeDeployments.delete(target.id);
                targetStream.stop();
            }
            this.deploymentStore.append(projectName, target.id, "stdout", "--> Deployment canceled by user.\n");
            this.deploymentStore.finish(projectName, target.id, "failed", {
                error: "Deployment canceled by user.",
                exitCode: "canceled",
                phase: "canceled"
            });
        }
        this.broadcastDeploymentUpdate(projectName);
        void this.refreshServerHealth(appSettings.serverId ?? "local");
        void this.refreshRuntimeStatus(projectName);
        return this.deploymentStore.latest(appSettings.id ?? projectName);
    }

    async markProjectDeployed(projectName: string, appSettings: ProjectSettings) {
        const projectId = appSettings.id ?? projectName;
        if (this.resolvingConcurrentProjects.has(projectId)) {
            throw new Error("Deployment recovery is still running for this project. Try again shortly.");
        }

        this.resolvingConcurrentProjects.add(projectId);
        try {
            return await this.resolveProjectDeploymentState(projectName, appSettings, projectId);
        } finally {
            this.resolvingConcurrentProjects.delete(projectId);
        }
    }

    private async resolveProjectDeploymentState(projectName: string, appSettings: ProjectSettings, projectId: string) {
        const projectTargets = (targets: DeploymentRecord[]) => targets.filter((target) =>
            target.projectId === projectId || target.projectName === projectName
        );
        let pendingTargets = projectTargets(this.deploymentStore.listRunning());
        if (!pendingTargets.length) {
            this.startupConcurrentRuns.delete(projectId);
            this.startupConcurrentFailureLogged.delete(projectId);
            return { deployment: this.deploymentStore.latest(projectId), clearedRuns: 0 };
        }

        await Promise.all(pendingTargets
            .map((target) => this.deploymentReconciliations.get(target.id))
            .filter((reconciliation): reconciliation is Promise<void> => Boolean(reconciliation)));
        pendingTargets = projectTargets(this.deploymentStore.listRunning());
        if (!pendingTargets.length) {
            this.startupConcurrentRuns.delete(projectId);
            this.startupConcurrentFailureLogged.delete(projectId);
            return { deployment: this.deploymentStore.latest(projectId), clearedRuns: 0 };
        }

        const runIds = [...new Set(pendingTargets.map((target) => target.runId ?? target.id))];
        const targetsToComplete = new Map<string, DeploymentRecord>();
        for (const target of pendingTargets) {
            const run = target.runId ? this.deploymentStore.getRun(target.runId) : null;
            for (const runTarget of run?.targets ?? [target]) {
                targetsToComplete.set(runTarget.id, runTarget);
            }
        }

        const globalSettings = this.globalSettingsStore.readSettings();
        const serverIds = [...new Set(pendingTargets.map((target) => target.serverId || "local"))];
        const results = await Promise.allSettled(serverIds.map(async (serverId) => {
            const agent = this.agentManager.getClient(serverId);
            if (!agent.cancelProjectDeploymentWorkers) {
                throw new Error(`Server ${serverId} does not support deployment worker cancellation.`);
            }
            return agent.cancelProjectDeploymentWorkers(projectName, { ...appSettings, serverId }, globalSettings);
        }));
        const failedCancellationIndex = results.findIndex((result) => result.status === "rejected");
        if (failedCancellationIndex >= 0) {
            const result = results[failedCancellationIndex];
            const reason = result.status === "rejected" ? readErrorMessage(result.reason) : "Worker cancellation failed.";
            throw new Error(`Could not clear pending deployments because workers on ${serverIds[failedCancellationIndex]} could not be stopped: ${reason}`);
        }

        const stoppedWorkers = results.reduce((total, result) => total + (result.status === "fulfilled" ? result.value : 0), 0);
        for (const target of targetsToComplete.values()) {
            const current = this.deploymentStore.get(target.id);
            if (!current || current.status === "succeeded") continue;

            this.scheduledDeploymentTargets.delete(target.id);
            const stream = this.activeDeployments.get(target.id);
            this.activeDeployments.delete(target.id);
            this.deploymentStore.append(
                projectName,
                target.id,
                "stdout",
                `--> Marked as deployed by user. Cleared pending work and stopped ${stoppedWorkers} deployment worker(s).\n`
            );
            this.deploymentStore.finish(projectName, target.id, "succeeded", {
                exitCode: "manual-resolution",
                phase: "succeeded"
            });
            stream?.stop();
        }

        this.startupConcurrentRuns.delete(projectId);
        this.startupConcurrentFailureLogged.delete(projectId);
        this.broadcastDeploymentUpdate(projectName);
        for (const serverId of serverIds) {
            void this.refreshServerHealth(serverId);
        }
        void this.refreshRuntimeStatus(projectName);
        return { deployment: this.deploymentStore.latest(projectId), clearedRuns: runIds.length };
    }

    /**
     * Closes deployments that were left running by a controller restart.
     *
     * This happens during self-updates: the old controller process starts the
     * Docker Compose replacement, then the compose action restarts that same
     * controller before the worker callback can mark the deployment complete.
     */
    async reconcileRunningDeployments(projects: Record<string, ProjectSettings>) {
        await this.cancelConcurrentDeploymentRuns(projects);
        const runningDeployments = this.deploymentStore.listRunning();
        const globalSettings = this.globalSettingsStore.readSettings();
        for (const deployment of runningDeployments) {
            if (this.startupConcurrentRuns.has(deployment.projectId ?? deployment.projectName)) {
                continue;
            }
            if (this.activeDeployments.has(deployment.id)) {
                continue;
            }

            const appSettings = projects[deployment.projectName];
            if (!appSettings) {
                this.deploymentStore.finish(deployment.projectName, deployment.id, "failed", {
                    error: "Controller restarted while deployment was running, and the project no longer exists.",
                    exitCode: "controller-restart"
                });
                this.broadcastDeploymentUpdate(deployment.projectName);
                void this.refreshServerHealth(deployment.serverId || "local");
                void this.refreshRuntimeStatus(deployment.projectName);
                continue;
            }

            if (this.reconcileQueuedRegistryReplica(deployment.projectName, deployment, appSettings)) {
                continue;
            }

            const serverId = deployment.serverId || appSettings.serverId || "local";
            const targetSettings = { ...appSettings, serverId };
            if (serverId !== "local" && !deployment.agentJobId) {
                this.scheduleRemoteDeploymentRecovery(deployment.projectName, deployment, targetSettings, globalSettings);
                continue;
            }
            if (this.reconnectDeploymentTarget(deployment.projectName, deployment, targetSettings, globalSettings)) {
                continue;
            }

            if (serverId === "local") {
                await this.reconcileDeployment(
                    deployment.projectName,
                    deployment.id,
                    targetSettings,
                    globalSettings,
                    "Controller restarted before local deployment completion was recorded",
                    "controller-restart"
                );
                continue;
            }

            this.deploymentStore.setPhase(deployment.projectName, deployment.id, "reconnecting");
            this.scheduleRemoteDeploymentRecovery(deployment.projectName, deployment, targetSettings, globalSettings);
        }
    }

    /**
     * Removes leftover temp checkouts after controller restarts.
     */
    async cleanupStaleTempDeployments(projects: Record<string, ProjectSettings>, globalSettings = this.globalSettingsStore.readSettings()) {
        if (!globalSettings.cleanupAfterDeploy) {
            return;
        }

        for (const [projectName, appSettings] of Object.entries(projects)) {
            const latest = this.deploymentStore.latest(appSettings.id ?? projectName);
            if (latest?.status === "running") {
                continue;
            }

            for (const serverId of targetServerIds(appSettings)) {
                const targetSettings = { ...appSettings, serverId };
                await this.cleanupTempDeploymentCheckout(projectName, targetSettings, globalSettings);
                await this.cleanupReleaseDeploymentCheckout(projectName, targetSettings, globalSettings);
            }
        }
    }

    /**
     * Reconciles the latest deployment for one project if it is still marked
     * running but this controller no longer has its original worker callbacks.
     */
    async reconcileLatestDeployment(projectName: string, appSettings: ProjectSettings) {
        const projectKey = appSettings.id ?? projectName;
        await this.cancelConcurrentDeploymentRuns({ [projectName]: appSettings }, projectKey);
        if (this.startupConcurrentRuns.has(projectKey)) {
            return this.deploymentStore.latest(projectKey);
        }

        const latest = this.deploymentStore.latest(appSettings.id ?? projectName);
        if (latest?.status !== "running") {
            return latest;
        }

        const targets = latest.targets?.length ? latest.targets : [latest];
        const globalSettings = this.globalSettingsStore.readSettings();
        for (const target of targets) {
            if (target.status !== "running" || this.activeDeployments.has(target.id) || this.scheduledDeploymentTargets.has(target.id)) {
                continue;
            }
            if (this.reconcileQueuedRegistryReplica(projectName, target, appSettings)) {
                continue;
            }
            const serverId = target.serverId || appSettings.serverId || "local";
            const targetSettings = { ...appSettings, serverId };
            if (serverId !== "local" && !target.agentJobId) {
                this.scheduleRemoteDeploymentRecovery(projectName, target, targetSettings, globalSettings);
                continue;
            }
            if (this.reconnectDeploymentTarget(projectName, target, targetSettings, globalSettings)) {
                continue;
            }
            if (serverId === "local") {
                await this.reconcileDeployment(
                    projectName,
                    target.id,
                    targetSettings,
                    globalSettings,
                    "Controller restarted before local deployment completion was recorded",
                    "controller-restart"
                );
                continue;
            }
            this.scheduleRemoteDeploymentRecovery(projectName, target, targetSettings, globalSettings);
        }
        return this.deploymentStore.latest(appSettings.id ?? projectName);
    }

    private async cancelConcurrentDeploymentRuns(projects: Record<string, ProjectSettings>, onlyProjectKey?: string) {
        const targetsByProject = new Map<string, DeploymentRecord[]>();
        for (const target of this.deploymentStore.listRunning()) {
            const projectKey = target.projectId ?? target.projectName;
            if (onlyProjectKey && projectKey !== onlyProjectKey) continue;
            const targets = targetsByProject.get(projectKey) ?? [];
            targets.push(target);
            targetsByProject.set(projectKey, targets);
        }

        for (const [projectKey, targets] of targetsByProject) {
            const runIds = [...new Set(targets.map((target) => target.runId ?? target.id))];
            if (runIds.length > 1 && !this.startupConcurrentRuns.has(projectKey)) {
                this.startupConcurrentRuns.set(projectKey, {
                    projectName: targets[0].projectName,
                    runIds,
                    targets
                });
            }
        }

        const globalSettings = this.globalSettingsStore.readSettings();
        const pendingCancellations = [...this.startupConcurrentRuns.entries()]
            .filter(([projectKey]) => !onlyProjectKey || projectKey === onlyProjectKey);

        await Promise.all(pendingCancellations.map(async ([projectKey, conflict]) => {
            if (this.resolvingConcurrentProjects.has(projectKey)) return;
            this.resolvingConcurrentProjects.add(projectKey);
            try {
                const projectSettings = projects[conflict.projectName] ?? {
                    id: projectKey,
                    path: defaultProjectPath(globalSettings, conflict.projectName)
                };
                const serverIds = [...new Set(conflict.targets.map((target) => target.serverId || "local"))];
                const results = await Promise.allSettled(serverIds.map(async (serverId) => {
                    const agent = this.agentManager.getClient(serverId);
                    if (!agent.cancelProjectDeploymentWorkers) {
                        throw new Error(`Server ${serverId} does not support deployment worker cancellation.`);
                    }
                    return agent.cancelProjectDeploymentWorkers(conflict.projectName, { ...projectSettings, serverId }, globalSettings);
                }));
                const failedCancellation = results.find((result) => result.status === "rejected");
                if (failedCancellation?.status === "rejected") {
                    throw failedCancellation.reason;
                }

                const stoppedWorkers = results.reduce((total, result) => total + (result.status === "fulfilled" ? result.value : 0), 0);
                for (const target of conflict.targets) {
                    const current = this.deploymentStore.get(target.id);
                    if (current?.status !== "running") continue;

                    this.scheduledDeploymentTargets.delete(target.id);
                    const stream = this.activeDeployments.get(target.id);
                    this.activeDeployments.delete(target.id);
                    stream?.stop();
                    this.deploymentStore.append(
                        conflict.projectName,
                        target.id,
                        "stdout",
                        `--> Canceled at startup because ${conflict.runIds.length} concurrent deployment runs were active for this project. Stopped ${stoppedWorkers} worker container(s).\n`
                    );
                    this.deploymentStore.finish(conflict.projectName, target.id, "failed", {
                        error: "Canceled at startup because multiple deployments were active for this project.",
                        exitCode: "concurrent-deployment",
                        phase: "canceled"
                    });
                }

                this.startupConcurrentRuns.delete(projectKey);
                this.startupConcurrentFailureLogged.delete(projectKey);
                this.broadcastDeploymentUpdate(conflict.projectName);
            } catch (error) {
                const message = `Startup found concurrent deployments but could not cancel every worker. Keeping this project locked: ${readErrorMessage(error)}`;
                if (!this.startupConcurrentFailureLogged.has(projectKey)) {
                    logger.error(`[deployment-recovery] ${conflict.projectName}: ${message}`);
                    for (const target of conflict.targets) {
                        if (this.deploymentStore.get(target.id)?.status !== "running") continue;
                        this.deploymentStore.append(conflict.projectName, target.id, "stderr", `--> ${message}\n`);
                    }
                    this.startupConcurrentFailureLogged.add(projectKey);
                    this.broadcastDeploymentUpdate(conflict.projectName);
                }
            } finally {
                this.resolvingConcurrentProjects.delete(projectKey);
            }
        }));
    }

    private throwIfStartupCancellationPending(projectName: string, appSettings: ProjectSettings) {
        const pending = this.startupConcurrentRuns.get(appSettings.id ?? projectName);
        if (pending) {
            throw new DeploymentAlreadyRunningError(pending.runIds[0]);
        }
    }

    private reconnectDeploymentTarget(projectName: string, deployment: DeploymentRecord, appSettings: ProjectSettings, globalSettings: GlobalSettings) {
        if (this.deploymentStore.get(deployment.id)?.status !== "running" || !deployment.agentJobId || !deployment.agentStreamToken) {
            return false;
        }

        const agent = this.agentManager.getClient(appSettings.serverId ?? deployment.serverId ?? "local");
        if (!("reconnectDeploymentLog" in agent) || typeof agent.reconnectDeploymentLog !== "function") {
            return false;
        }

        this.deploymentStore.setPhase(projectName, deployment.id, "reconnecting");
        this.broadcastDeployment(projectName);
        this.scheduledDeploymentTargets.add(deployment.id);
        const stream = agent.reconnectDeploymentLog(deployment.agentJobId, deployment.agentStreamToken, this.deploymentHooks(projectName, deployment.id, appSettings, globalSettings));
        this.activeDeployments.set(deployment.id, stream);
        return true;
    }

    private scheduleRemoteDeploymentRecovery(projectName: string, deployment: DeploymentRecord, appSettings: ProjectSettings, globalSettings: GlobalSettings) {
        const inProgress = this.remoteDeploymentRecoveries.get(deployment.id);
        if (inProgress) return inProgress;

        const agent = this.agentManager.getClient(appSettings.serverId ?? deployment.serverId);
        const recovery = (async () => {
            this.deploymentStore.setPhase(projectName, deployment.id, "reconnecting");
            this.deploymentStore.append(projectName, deployment.id, "stdout", "--> Controller restarted without a stored remote job reference. Searching the agent for the deployment job.\n");
            this.broadcastDeploymentUpdate(projectName);

            let lastError: unknown;
            for (let attempt = 0; attempt < 6; attempt += 1) {
                if (this.deploymentStore.get(deployment.id)?.status !== "running") return;
                if (agent.findDeploymentJob) {
                    try {
                        const recoveredJob = await agent.findDeploymentJob(
                            projectName,
                            deployment.projectId ?? projectName,
                            deployment.startedAt
                        );
                        if (this.deploymentStore.get(deployment.id)?.status !== "running") return;
                        if (recoveredJob) {
                            this.deploymentStore.setAgentJob(projectName, deployment.id, recoveredJob);
                            this.deploymentStore.append(projectName, deployment.id, "stdout", "--> Recovered the remote deployment job reference. Reconnecting to its log stream.\n");
                            this.broadcastDeploymentUpdate(projectName);
                            const current = this.deploymentStore.get(deployment.id) ?? deployment;
                            if (this.reconnectDeploymentTarget(projectName, current, appSettings, globalSettings)) return;
                        }
                    } catch (error) {
                        lastError = error;
                    }
                }
                if (attempt < 5) await delay(3_000);
            }

            if (this.deploymentStore.get(deployment.id)?.status !== "running") return;
            const reason = lastError
                ? `The remote job could not be recovered (${readErrorMessage(lastError)}). Reconciling runtime status instead.`
                : "No recoverable remote job was found. Reconciling runtime status instead.";
            this.deploymentStore.append(projectName, deployment.id, lastError ? "stderr" : "stdout", `--> ${reason}\n`);
            this.broadcastDeploymentUpdate(projectName);
            await this.reconcileDeployment(
                projectName,
                deployment.id,
                appSettings,
                globalSettings,
                "Controller restarted before remote deployment completion was recorded",
                "remote-agent-job-missing"
            );
        })();
        this.remoteDeploymentRecoveries.set(deployment.id, recovery);
        const clearRecovery = () => {
            if (this.remoteDeploymentRecoveries.get(deployment.id) === recovery) {
                this.remoteDeploymentRecoveries.delete(deployment.id);
            }
        };
        void recovery.then(clearRecovery, clearRecovery);
        return recovery;
    }

    private deploymentHooks(projectName: string, deploymentId: string, appSettings: ProjectSettings, globalSettings: GlobalSettings) {
        return {
            onOutput: (stream: "stdout" | "stderr", chunk: string) => {
                if (this.deploymentStore.get(deploymentId)?.status !== "running") return;
                this.deploymentStore.setPhase(projectName, deploymentId, "running");
                this.deploymentStore.append(projectName, deploymentId, stream, chunk);
                this.broadcastDeployment(projectName);
                this.publishDeployment(projectName, this.deploymentStore.latest(projectName));
            },
            onSuccess: () => {
                const deployment = this.deploymentStore.get(deploymentId);
                if (deployment) this.handleSuccessfulDeployment(projectName, deployment, appSettings, globalSettings);
            },
            onFailure: (error: Error & { code?: number | string }) => {
                const current = this.deploymentStore.get(deploymentId);
                if (current?.status !== "running") {
                    return;
                }
                this.activeDeployments.delete(deploymentId);
                if (error.code === "remote-agent-job-lost") {
                    this.deploymentStore.setPhase(projectName, deploymentId, "reconnecting");
                    this.deploymentStore.append(projectName, deploymentId, "stdout", "--> Remote job stream is unavailable. Reconciling runtime status before finalizing.\n");
                    this.broadcastDeploymentUpdate(projectName);
                    void this.reconcileDeployment(
                        projectName,
                        deploymentId,
                        appSettings,
                        globalSettings,
                        "Remote agent restarted before deployment completion was recorded",
                        "remote-agent-job-lost"
                    );
                    return;
                }
                this.deploymentStore.finish(projectName, deploymentId, "failed", {
                    error: error.message,
                    exitCode: error.code,
                    phase: "failed"
                });
                this.scheduledDeploymentTargets.delete(deploymentId);
                this.broadcastDeploymentUpdate(projectName);
                if (current) this.failQueuedRegistryReplicas(projectName, current, appSettings, "The primary build/publish target failed.");
            }
        };
    }

    private reconcileDeployment(
        projectName: string,
        deploymentId: string,
        appSettings: ProjectSettings,
        globalSettings = this.globalSettingsStore.readSettings(),
        reason = "Controller restarted before deployment completion was recorded",
        exitCode = "controller-restart"
    ) {
        const inProgress = this.deploymentReconciliations.get(deploymentId);
        if (inProgress) {
            return inProgress;
        }
        if (this.deploymentStore.get(deploymentId)?.status !== "running") {
            return Promise.resolve();
        }

        const reconciliation = this.runDeploymentReconciliation(projectName, deploymentId, appSettings, globalSettings, reason, exitCode);
        this.deploymentReconciliations.set(deploymentId, reconciliation);
        const clearReconciliation = () => {
            if (this.deploymentReconciliations.get(deploymentId) === reconciliation) {
                this.deploymentReconciliations.delete(deploymentId);
            }
        };
        void reconciliation.then(clearReconciliation, clearReconciliation);
        return reconciliation;
    }

    private async runDeploymentReconciliation(
        projectName: string,
        deploymentId: string,
        appSettings: ProjectSettings,
        globalSettings: GlobalSettings,
        reason: string,
        exitCode: number | string
    ) {
        try {
            await delay(5000);
            if (this.deploymentStore.get(deploymentId)?.status !== "running") {
                return;
            }
            if (this.activeDeployments.has(deploymentId)) {
                return;
            }
            this.deploymentStore.setPhase(projectName, deploymentId, "reconciling");
            this.broadcastDeployment(projectName);
            const status = await this.agentManager.getClient(appSettings.serverId ?? "local").inspectStatus(projectName, appSettings, globalSettings);
            if (this.deploymentStore.get(deploymentId)?.status !== "running") {
                return;
            }
            if (status.status === "running" || status.status === "partial") {
                this.deploymentStore.append(
                    projectName,
                    deploymentId,
                    "stdout",
                    `--> ${reason}. Runtime status is ${status.status}; marking deployment as succeeded.\n`
                );
                await this.cleanupCheckoutAfterDeploy(projectName, deploymentId, appSettings, globalSettings);
                await this.cleanupStoppedSwarmTaskContainers(projectName, deploymentId, appSettings, globalSettings);
                this.deploymentStore.finish(projectName, deploymentId, "succeeded", { exitCode });
            } else {
                this.deploymentStore.finish(projectName, deploymentId, "failed", {
                    error: `${reason}. Runtime status is ${status.status}.`,
                    exitCode
                });
            }
        } catch (error) {
            this.deploymentStore.finish(projectName, deploymentId, "failed", {
                error: error instanceof Error ? `${reason}, and runtime reconciliation failed: ${error.message}` : `${reason}, and runtime reconciliation failed.`,
                exitCode
            });
        }

        const reconciled = this.deploymentStore.get(deploymentId);
        if (reconciled?.status === "succeeded") {
            this.scheduledDeploymentTargets.delete(deploymentId);
            this.startQueuedRegistryReplicas(projectName, reconciled, appSettings);
        } else if (reconciled?.status === "failed") {
            this.scheduledDeploymentTargets.delete(deploymentId);
            this.failQueuedRegistryReplicas(projectName, reconciled, appSettings, "The primary build/publish target failed during recovery.");
        }
        this.broadcastDeploymentUpdate(projectName);
        void this.refreshServerHealth(appSettings.serverId ?? "local");
        void this.refreshRuntimeStatus(projectName);
    }

    private broadcastDeploymentUpdate(projectName: string, deployment = this.deploymentStore.latest(projectName)) {
        this.broadcastDeployment(projectName);
        this.publishDeployment(projectName, deployment);
    }

    private targetDeploymentServerIds(appSettings: ProjectSettings) {
        const ids = targetServerIds(appSettings);
        if (appSettings.deploymentStrategy !== "swarm") {
            return ids;
        }

        const managerId = this.agentManager.findSwarmManagerServerId(ids);
        return [managerId ?? ids[0] ?? "local"];
    }

    private async resolveDeploymentSecrets(appSettings: ProjectSettings): Promise<ProjectSettings> {
        const secrets = appSettings.envSecrets ?? [];
        const infisicalBindings = secrets.filter((secret) => secret.source === "infisical");
        const targetSettings = { ...appSettings };
        delete targetSettings.infisical;
        if (!secrets.some((secret) => secret.source === "vault") && !infisicalBindings.length) {
            return targetSettings;
        }

        const infisicalValues = infisicalBindings.length
            ? await fetchInfisicalSecrets(appSettings.infisical ?? {
                enabled: false,
                siteUrl: "",
                clientId: "",
                clientSecret: "",
                projectId: "",
                environment: "",
                secretPath: "/"
            }, infisicalBindings.map((secret) => ({
                name: secret.infisicalSecretName ?? "",
                path: secret.infisicalSecretPath?.trim() || appSettings.infisical?.secretPath || "/"
            })))
            : new Map<string, string>();

        return {
            ...targetSettings,
            envSecrets: secrets.map((secret) => {
                if (secret.source === "infisical") {
                    const secretName = secret.infisicalSecretName?.trim() ?? "";
                    const secretPath = secret.infisicalSecretPath?.trim() || appSettings.infisical?.secretPath || "/";
                    const value = infisicalValues.get(infisicalSecretReferenceKey(secretName, secretPath));
                    if (value === undefined) {
                        throw new Error("Infisical secret binding for " + secret.service + "." + secret.key + " could not be resolved.");
                    }
                    return {
                        service: secret.service,
                        key: secret.key,
                        value,
                        mode: secret.mode,
                        source: "inline" as const,
                        exposure: secret.exposure,
                        helperCommand: secret.helperCommand,
                        uid: secret.uid,
                        gid: secret.gid
                    };
                }
                if (secret.source !== "vault") {
                    return secret;
                }
                if (!secret.vaultSecretId) {
                    throw new Error(`Vault secret reference for ${secret.service}.${secret.key} is missing a secret ID.`);
                }

                return {
                    service: secret.service,
                    key: secret.key,
                    value: this.vaultSecretStore.resolveValue(secret.vaultSecretId),
                    mode: "docker_secret" as const,
                    source: "inline" as const,
                    exposure: secret.exposure === "env" ? "env" as const : "file" as const,
                    helperCommand: secret.exposure === "env" ? secret.helperCommand ?? "" : "",
                    uid: secret.uid,
                    gid: secret.gid
                };
            })
        };
    }
}

function targetServerIds(appSettings: ProjectSettings) {
    const ids = (appSettings.serverIds?.length ? appSettings.serverIds : [appSettings.serverId ?? "local"])
        .map((serverId) => serverId.trim())
        .filter(Boolean);
    return [...new Set(ids.length ? ids : ["local"])];
}

function delay(ms: number) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRuntimeLogStream(value: RuntimeLogStream | Promise<RuntimeLogStream | void> | void): value is RuntimeLogStream {
    return !!value && typeof value === "object" && "stop" in value && typeof value.stop === "function";
}

function readErrorMessage(error: unknown) {
    return error instanceof Error ? error.message : String(error);
}

function tempDeployPath(projectRoot: string) {
    return `${projectRoot.replace(/\/+$/, "")}/.updater/tmpdeploy`;
}

function releaseDeployPath(projectRoot: string) {
    return `${projectRoot.replace(/\/+$/, "")}/.updater/release`;
}
