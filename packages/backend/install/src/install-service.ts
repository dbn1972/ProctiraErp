/**
 * Install Service - Core implementation.
 *
 * Manages the first-run configuration flow with step-by-step
 * adapter validation. Enforces all-or-nothing bootstrap semantics:
 * all adapters must be configured and validated before the system
 * is considered bootstrapped.
 *
 * Configuration flow: CDN → Database → Storage → Cache → Queue
 */

import { v4 as uuid } from 'uuid';

import {
  CdnValidator,
  DatabaseValidator,
  StorageValidator,
  CacheValidator,
  QueueValidator,
} from './adapter-validators';
import type { BootstrapStore } from './bootstrap-store';
import type { EndpointPolicy } from './endpoint-policy';
import { redactAdapterConfigs, type InstallSecretSink } from './secret-redaction';
import type {
  InstallService,
  BootstrapStatus,
  BootstrapResult,
  ValidationResult,
  AggregatedHealth,
  AdapterHealth,
  AdapterStatus,
  BootstrapStep,
  BootstrapRunRecord,
  InstallAuditEvent,
  InstallRequestContext,
  CdnConfigInput,
  DatabaseConfigInput,
  StorageConfigInput,
  CacheConfigInput,
  QueueConfigInput,
} from './types';
import { BOOTSTRAP_STEPS } from './types';

/**
 * Minimal logger interface compatible with Pino.
 */
export interface Logger {
  info(obj: Record<string, unknown>, msg?: string): void;
  info(msg: string): void;
  warn(obj: Record<string, unknown>, msg?: string): void;
  warn(msg: string): void;
  error(obj: Record<string, unknown>, msg?: string): void;
  error(msg: string): void;
  debug(obj: Record<string, unknown>, msg?: string): void;
  debug(msg: string): void;
}

/**
 * Dependencies injected into the InstallServiceImpl.
 */
export interface InstallServiceDependencies {
  /** Logger instance */
  logger: Logger;
  /** Store for persisting bootstrap run records */
  store: BootstrapStore;
  /** Optional connectivity tester override (for testing) */
  connectivityTester?: ConnectivityTester;
  /**
   * PRC-L568: SSRF policy for URL-typed adapter fields. The install HTTP plugin always sets it;
   * the local operator CLI (trusted, not network exposed) may omit it.
   */
  endpointPolicy?: EndpointPolicy;
  /** PRC-L568: time box for each connectivity test (default 10 s). */
  connectivityTimeoutMs?: number;
  /**
   * PRC-M626: where adapter secrets go (a vault writer). Run records only ever hold
   * redacted configs plus the references this sink returns. Without a sink the
   * secrets are kept in process memory only and never persisted.
   */
  secretSink?: InstallSecretSink;
  /** PRC-L569: audit sink for configure/finalize events (default: structured log line). */
  auditSink?: InstallAuditSink;
}

/** PRC-L569: receives one event per install mutation attempt. */
export interface InstallAuditSink {
  record(event: InstallAuditEvent): Promise<void>;
}

/** PRC-L568: default connectivity-test time box. */
export const DEFAULT_CONNECTIVITY_TIMEOUT_MS = 10_000;

type ConnectivityOutcome = { healthy: boolean; latencyMs: number; error?: string };

/**
 * Interface for testing actual connectivity to adapters.
 * Can be overridden in tests to avoid real network calls.
 */
export interface ConnectivityTester {
  testCdn?(
    config: CdnConfigInput,
  ): Promise<{ healthy: boolean; latencyMs: number; error?: string }>;
  testDatabase?(
    config: DatabaseConfigInput,
  ): Promise<{ healthy: boolean; latencyMs: number; error?: string }>;
  testStorage?(
    config: StorageConfigInput,
  ): Promise<{ healthy: boolean; latencyMs: number; error?: string }>;
  testCache?(
    config: CacheConfigInput,
  ): Promise<{ healthy: boolean; latencyMs: number; error?: string }>;
  testQueue?(
    config: QueueConfigInput,
  ): Promise<{ healthy: boolean; latencyMs: number; error?: string }>;
}

/**
 * Core implementation of the Install Service.
 *
 * Maintains in-memory state of the current bootstrap configuration
 * and persists completed runs to the store.
 */
export class InstallServiceImpl implements InstallService {
  private readonly logger: Logger;
  private readonly store: BootstrapStore;
  private readonly connectivityTester: ConnectivityTester;
  private readonly endpointPolicy?: EndpointPolicy;
  private readonly connectivityTimeoutMs: number;
  private readonly secretSink?: InstallSecretSink;
  private readonly auditSink?: InstallAuditSink;

  // Validators for each step
  private readonly cdnValidator = new CdnValidator();
  private readonly databaseValidator = new DatabaseValidator();
  private readonly storageValidator = new StorageValidator();
  private readonly cacheValidator = new CacheValidator();
  private readonly queueValidator = new QueueValidator();

  // Current bootstrap state (in-memory during configuration)
  private currentRunId: string | null = null;
  private completedSteps: Set<BootstrapStep> = new Set();
  private adapterConfigs: Partial<Record<BootstrapStep, unknown>> = {};
  private isBootstrapped = false;

  constructor(deps: InstallServiceDependencies) {
    this.logger = deps.logger;
    this.store = deps.store;
    this.connectivityTester = deps.connectivityTester ?? {};
    this.endpointPolicy = deps.endpointPolicy;
    this.connectivityTimeoutMs = deps.connectivityTimeoutMs ?? DEFAULT_CONNECTIVITY_TIMEOUT_MS;
    this.secretSink = deps.secretSink;
    this.auditSink = deps.auditSink;
  }

  /** PRC-M626: the configs as persisted: secrets redacted, references alongside. */
  private async persistableConfigs(runId: string) {
    return redactAdapterConfigs(this.adapterConfigs, runId, this.secretSink);
  }

  /**
   * PRC-L568: run a connectivity test with a time box; a throw or timeout is a failed test,
   * never an unhandled error.
   */
  private async runConnectivity(
    test: () => Promise<ConnectivityOutcome>,
  ): Promise<ConnectivityOutcome> {
    const start = Date.now();
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        test(),
        new Promise<ConnectivityOutcome>((resolve) => {
          timer = setTimeout(
            () =>
              resolve({
                healthy: false,
                latencyMs: Date.now() - start,
                error: `Connectivity test timed out after ${this.connectivityTimeoutMs}ms`,
              }),
            this.connectivityTimeoutMs,
          );
        }),
      ]);
    } catch (err) {
      return {
        healthy: false,
        latencyMs: Date.now() - start,
        error: `Connectivity test failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * PRC-L568: apply the SSRF endpoint policy to the URL-typed fields of a step.
   * Returns a failed ValidationResult, or null when every present URL is acceptable.
   */
  private async checkEndpoints(
    step: BootstrapStep,
    urls: Array<[field: string, value: string | undefined, schemes: readonly string[]]>,
  ): Promise<ValidationResult | null> {
    if (!this.endpointPolicy) return null;
    for (const [field, value, schemes] of urls) {
      if (value === undefined || value === '') continue;
      const refusal = await this.endpointPolicy.check(value, schemes);
      if (refusal) {
        return {
          success: false,
          step,
          message: `${field} is not an allowed endpoint`,
          error: refusal,
        };
      }
    }
    return null;
  }

  /**
   * Returns the current bootstrap status.
   */
  async getBootstrapStatus(): Promise<BootstrapStatus> {
    // Check if there's a completed run in the store
    const latestRun = await this.store.getLatestRun();

    if (latestRun && latestRun.status === 'completed') {
      this.isBootstrapped = true;
      return {
        isComplete: true,
        completedSteps: [...BOOTSTRAP_STEPS],
        pendingSteps: [],
        adapterStatuses: Object.fromEntries(
          BOOTSTRAP_STEPS.map((step) => [step, 'configured' as AdapterStatus]),
        ) as Record<BootstrapStep, AdapterStatus>,
        lastRunAt: latestRun.completedAt,
        lastRunId: latestRun.id,
      };
    }

    // Build status from current in-memory state
    const completedSteps = Array.from(this.completedSteps);
    const pendingSteps = BOOTSTRAP_STEPS.filter((s) => !this.completedSteps.has(s));
    const adapterStatuses = Object.fromEntries(
      BOOTSTRAP_STEPS.map((step) => [
        step,
        this.completedSteps.has(step) ? 'configured' : 'pending',
      ]),
    ) as Record<BootstrapStep, AdapterStatus>;

    return {
      isComplete: false,
      completedSteps,
      pendingSteps,
      adapterStatuses,
      lastRunAt: latestRun?.startedAt,
      lastRunId: latestRun?.id,
    };
  }

  // ─── Audited mutations (PRC-L569) ──────────────────────────────────────────

  async configureCDN(config: CdnConfigInput, ctx?: InstallRequestContext) {
    return this.auditedConfigure('cdn', ctx, () => this.doConfigureCDN(config, ctx));
  }

  async configureDatabase(config: DatabaseConfigInput, ctx?: InstallRequestContext) {
    return this.auditedConfigure('database', ctx, () => this.doConfigureDatabase(config, ctx));
  }

  async configureStorage(config: StorageConfigInput, ctx?: InstallRequestContext) {
    return this.auditedConfigure('storage', ctx, () => this.doConfigureStorage(config, ctx));
  }

  async configureCache(config: CacheConfigInput, ctx?: InstallRequestContext) {
    return this.auditedConfigure('cache', ctx, () => this.doConfigureCache(config, ctx));
  }

  async configureQueue(config: QueueConfigInput, ctx?: InstallRequestContext) {
    return this.auditedConfigure('queue', ctx, () => this.doConfigureQueue(config, ctx));
  }

  /**
   * Finalize the bootstrap process (all-or-nothing gate). PRC-L569: the attempt is
   * audited with its actor and outcome.
   */
  async finalizeBootstrap(ctx?: InstallRequestContext): Promise<BootstrapResult> {
    const result = await this.doFinalizeBootstrap(ctx);
    const refused = !result.success && /already finalized|missing steps/i.test(result.error ?? '');
    await this.recordAudit(ctx, {
      action: 'install.finalize',
      step: null,
      outcome: result.success ? 'succeeded' : refused ? 'refused' : 'failed',
      detail: result.error ?? null,
    });
    return result;
  }

  private async auditedConfigure(
    step: BootstrapStep,
    ctx: InstallRequestContext | undefined,
    run: () => Promise<ValidationResult>,
  ): Promise<ValidationResult> {
    const result = await run();
    const refused =
      !result.success &&
      (result.message === 'Bootstrap locked' || /prerequisite/i.test(result.message));
    await this.recordAudit(ctx, {
      action: 'install.configure',
      step,
      outcome: result.success ? 'succeeded' : refused ? 'refused' : 'failed',
      detail: result.success ? null : (result.error ?? result.message),
    });
    return result;
  }

  /**
   * PRC-L569: one audit event per mutation attempt: appended to the store's ledger
   * (install_bootstrap_events) and emitted to the audit sink. A recording fault is
   * logged and does not undo or fail the mutation that already happened.
   */
  private async recordAudit(
    ctx: InstallRequestContext | undefined,
    fields: Pick<InstallAuditEvent, 'action' | 'step' | 'outcome' | 'detail'>,
  ): Promise<void> {
    const event: InstallAuditEvent = {
      id: uuid(),
      runId: this.currentRunId,
      ...fields,
      detail: fields.detail ? fields.detail.slice(0, 1000) : null,
      actor: ctx?.actor ?? 'install-service',
      ip: ctx?.ip ?? null,
      userAgent: ctx?.userAgent ? ctx.userAgent.slice(0, 512) : null,
      createdAt: new Date().toISOString(),
    };
    try {
      await this.store.appendEvent?.(event);
    } catch (err) {
      this.logger.error(
        { err: err instanceof Error ? err.message : String(err), eventId: event.id },
        'install audit event could not be stored',
      );
    }
    try {
      if (this.auditSink) await this.auditSink.record(event);
      else this.logger.info({ audit: event }, 'install audit event');
    } catch (err) {
      this.logger.error(
        { err: err instanceof Error ? err.message : String(err), eventId: event.id },
        'install audit sink failed',
      );
    }
  }

  /**
   * Configure CDN adapter (Step 1).
   */
  private async doConfigureCDN(
    config: CdnConfigInput,
    ctx?: InstallRequestContext,
  ): Promise<ValidationResult> {
    this.logger.info({ adapter: config.adapter }, 'Configuring CDN adapter');

    const locked = await this.assertBootstrapUnlocked('cdn');
    if (locked) return locked;

    // Ensure we have an active run
    await this.ensureActiveRun(ctx);

    // Validate configuration structure
    const result = await this.cdnValidator.validate(config);
    if (!result.success) {
      this.logger.warn({ error: result.error }, 'CDN validation failed');
      return result;
    }
    const cdnEndpoint = await this.checkEndpoints('cdn', [
      ['baseUrl', config.baseUrl, ['https:']],
      ['custom.invalidationEndpoint', config.custom?.invalidationEndpoint, ['https:']],
    ]);
    if (cdnEndpoint) return cdnEndpoint;

    // Test connectivity if tester is available
    if (this.connectivityTester.testCdn) {
      const tester = this.connectivityTester.testCdn.bind(this.connectivityTester);
      const connectivity = await this.runConnectivity(() => tester(config));
      if (!connectivity.healthy) {
        return {
          success: false,
          step: 'cdn',
          message: 'CDN connectivity test failed',
          error: connectivity.error ?? 'Unable to reach CDN endpoint',
          latencyMs: connectivity.latencyMs,
        };
      }
      result.latencyMs = connectivity.latencyMs;
    }

    // Mark step as completed
    this.completedSteps.add('cdn');
    this.adapterConfigs['cdn'] = config;
    await this.persistStepCompletion('cdn');

    this.logger.info({ adapter: config.adapter, latencyMs: result.latencyMs }, 'CDN configured');
    return result;
  }

  /**
   * Configure Database adapter (Step 2).
   */
  private async doConfigureDatabase(
    config: DatabaseConfigInput,
    ctx?: InstallRequestContext,
  ): Promise<ValidationResult> {
    this.logger.info({ provider: config.provider, host: config.host }, 'Configuring database');

    const locked = await this.assertBootstrapUnlocked('database');
    if (locked) return locked;

    await this.ensureActiveRun(ctx);

    // Enforce step ordering: CDN must be configured first
    const orderError = this.checkStepOrder('database');
    if (orderError) return orderError;

    const result = await this.databaseValidator.validate(config);
    if (!result.success) {
      this.logger.warn({ error: result.error }, 'Database validation failed');
      return result;
    }

    // Test connectivity
    if (this.connectivityTester.testDatabase) {
      const tester = this.connectivityTester.testDatabase.bind(this.connectivityTester);
      const connectivity = await this.runConnectivity(() => tester(config));
      if (!connectivity.healthy) {
        return {
          success: false,
          step: 'database',
          message: 'Database connectivity test failed',
          error: connectivity.error ?? 'Unable to connect to database',
          latencyMs: connectivity.latencyMs,
        };
      }
      result.latencyMs = connectivity.latencyMs;
    }

    this.completedSteps.add('database');
    this.adapterConfigs['database'] = config;
    await this.persistStepCompletion('database');

    this.logger.info(
      { provider: config.provider, latencyMs: result.latencyMs },
      'Database configured',
    );
    return result;
  }

  /**
   * Configure Storage adapter (Step 3).
   */
  private async doConfigureStorage(
    config: StorageConfigInput,
    ctx?: InstallRequestContext,
  ): Promise<ValidationResult> {
    this.logger.info({ adapter: config.adapter, bucket: config.bucket }, 'Configuring storage');

    const locked = await this.assertBootstrapUnlocked('storage');
    if (locked) return locked;

    await this.ensureActiveRun(ctx);

    const orderError = this.checkStepOrder('storage');
    if (orderError) return orderError;

    const result = await this.storageValidator.validate(config);
    if (!result.success) {
      this.logger.warn({ error: result.error }, 'Storage validation failed');
      return result;
    }
    const storageEndpoint = await this.checkEndpoints('storage', [
      ['endpoint', config.endpoint, ['https:']],
    ]);
    if (storageEndpoint) return storageEndpoint;

    if (this.connectivityTester.testStorage) {
      const tester = this.connectivityTester.testStorage.bind(this.connectivityTester);
      const connectivity = await this.runConnectivity(() => tester(config));
      if (!connectivity.healthy) {
        return {
          success: false,
          step: 'storage',
          message: 'Storage connectivity test failed',
          error: connectivity.error ?? 'Unable to connect to storage',
          latencyMs: connectivity.latencyMs,
        };
      }
      result.latencyMs = connectivity.latencyMs;
    }

    this.completedSteps.add('storage');
    this.adapterConfigs['storage'] = config;
    await this.persistStepCompletion('storage');

    this.logger.info(
      { adapter: config.adapter, latencyMs: result.latencyMs },
      'Storage configured',
    );
    return result;
  }

  /**
   * Configure Cache adapter (Step 4).
   */
  private async doConfigureCache(
    config: CacheConfigInput,
    ctx?: InstallRequestContext,
  ): Promise<ValidationResult> {
    this.logger.info({ adapter: config.adapter }, 'Configuring cache');

    const locked = await this.assertBootstrapUnlocked('cache');
    if (locked) return locked;

    await this.ensureActiveRun(ctx);

    const orderError = this.checkStepOrder('cache');
    if (orderError) return orderError;

    const result = await this.cacheValidator.validate(config);
    if (!result.success) {
      this.logger.warn({ error: result.error }, 'Cache validation failed');
      return result;
    }

    if (this.connectivityTester.testCache) {
      const tester = this.connectivityTester.testCache.bind(this.connectivityTester);
      const connectivity = await this.runConnectivity(() => tester(config));
      if (!connectivity.healthy) {
        return {
          success: false,
          step: 'cache',
          message: 'Cache connectivity test failed',
          error: connectivity.error ?? 'Unable to connect to cache',
          latencyMs: connectivity.latencyMs,
        };
      }
      result.latencyMs = connectivity.latencyMs;
    }

    this.completedSteps.add('cache');
    this.adapterConfigs['cache'] = config;
    await this.persistStepCompletion('cache');

    this.logger.info({ adapter: config.adapter, latencyMs: result.latencyMs }, 'Cache configured');
    return result;
  }

  /**
   * Configure Queue adapter (Step 5).
   */
  private async doConfigureQueue(
    config: QueueConfigInput,
    ctx?: InstallRequestContext,
  ): Promise<ValidationResult> {
    this.logger.info({ backend: config.backend }, 'Configuring queue');

    const locked = await this.assertBootstrapUnlocked('queue');
    if (locked) return locked;

    await this.ensureActiveRun(ctx);

    const orderError = this.checkStepOrder('queue');
    if (orderError) return orderError;

    const result = await this.queueValidator.validate(config);
    if (!result.success) {
      this.logger.warn({ error: result.error }, 'Queue validation failed');
      return result;
    }
    const queueEndpoint = await this.checkEndpoints('queue', [
      ['rabbitmq.url', config.rabbitmq?.url, ['amqps:']],
      ['sqs.endpoint', config.sqs?.endpoint, ['https:']],
      ['sqs.queueUrlPrefix', config.sqs?.queueUrlPrefix, ['https:']],
    ]);
    if (queueEndpoint) return queueEndpoint;

    if (this.connectivityTester.testQueue) {
      const tester = this.connectivityTester.testQueue.bind(this.connectivityTester);
      const connectivity = await this.runConnectivity(() => tester(config));
      if (!connectivity.healthy) {
        return {
          success: false,
          step: 'queue',
          message: 'Queue connectivity test failed',
          error: connectivity.error ?? 'Unable to connect to queue',
          latencyMs: connectivity.latencyMs,
        };
      }
      result.latencyMs = connectivity.latencyMs;
    }

    this.completedSteps.add('queue');
    this.adapterConfigs['queue'] = config;
    await this.persistStepCompletion('queue');

    this.logger.info({ backend: config.backend, latencyMs: result.latencyMs }, 'Queue configured');
    return result;
  }

  /**
   * Finalize the bootstrap process.
   * All steps must be completed before finalization.
   * This is the all-or-nothing gate.
   */
  private async doFinalizeBootstrap(ctx?: InstallRequestContext): Promise<BootstrapResult> {
    this.logger.info('Finalizing bootstrap');

    if (await this.isBootstrapLocked()) {
      return {
        success: false,
        runId: this.currentRunId ?? 'none',
        completedAt: new Date().toISOString(),
        adapters: Object.fromEntries(
          BOOTSTRAP_STEPS.map((step) => [step, 'configured' as AdapterStatus]),
        ) as Record<BootstrapStep, AdapterStatus>,
        error: 'Bootstrap already finalized; install endpoints are locked.',
      };
    }

    // Check all steps are completed
    const missingSteps = BOOTSTRAP_STEPS.filter((s) => !this.completedSteps.has(s));
    if (missingSteps.length > 0) {
      const error = `Cannot finalize: missing steps: ${missingSteps.join(', ')}`;
      this.logger.error({ missingSteps }, error);

      // Mark run as failed
      if (this.currentRunId) {
        await this.store.updateRun(this.currentRunId, {
          status: 'failed',
          error,
        });
      }

      return {
        success: false,
        runId: this.currentRunId ?? 'none',
        completedAt: new Date().toISOString(),
        adapters: Object.fromEntries(
          BOOTSTRAP_STEPS.map((step) => [
            step,
            this.completedSteps.has(step) ? 'configured' : 'pending',
          ]),
        ) as Record<BootstrapStep, AdapterStatus>,
        error,
      };
    }

    // Mark run as completed
    const completedAt = new Date().toISOString();
    if (this.currentRunId) {
      const { adapterConfigs, secretRefs } = await this.persistableConfigs(this.currentRunId);
      await this.store.updateRun(this.currentRunId, {
        status: 'completed',
        completedSteps: [...BOOTSTRAP_STEPS],
        adapterConfigs,
        secretRefs,
        completedAt,
        ...(ctx
          ? {
              completedBy: ctx.actor,
              completedIp: ctx.ip ?? null,
              completedUserAgent: ctx.userAgent ?? null,
            }
          : {}),
      });
    }

    this.isBootstrapped = true;

    this.logger.info({ runId: this.currentRunId }, 'Bootstrap completed successfully');

    return {
      success: true,
      runId: this.currentRunId ?? uuid(),
      completedAt,
      adapters: Object.fromEntries(
        BOOTSTRAP_STEPS.map((step) => [step, 'configured' as AdapterStatus]),
      ) as Record<BootstrapStep, AdapterStatus>,
    };
  }

  /**
   * Aggregate health checks from all configured adapters.
   */
  async getAdapterHealth(): Promise<AggregatedHealth> {
    const checkedAt = new Date().toISOString();
    const adapters: Record<string, AdapterHealth> = {};

    // Check each configured adapter
    for (const step of BOOTSTRAP_STEPS) {
      if (!this.completedSteps.has(step)) {
        adapters[step] = {
          healthy: false,
          adapter: step,
          latencyMs: 0,
          message: 'Not configured',
          checkedAt,
        };
        continue;
      }

      const config = this.adapterConfigs[step];
      const health = await this.checkAdapterHealth(step, config);
      adapters[step] = health;
    }

    // Determine overall status
    const healthyCount = Object.values(adapters).filter((a) => a.healthy).length;
    const totalCount = Object.values(adapters).length;

    let status: AggregatedHealth['status'];
    if (healthyCount === totalCount) {
      status = 'healthy';
    } else if (healthyCount === 0) {
      status = 'unhealthy';
    } else {
      status = 'degraded';
    }

    return { status, adapters, checkedAt };
  }

  // ─── Private Helpers ─────────────────────────────────────────────────────────

  /**
   * True when bootstrap has already been finalized (one-time lock).
   */
  async isBootstrapLocked(): Promise<boolean> {
    if (this.isBootstrapped) return true;
    const latestRun = await this.store.getLatestRun();
    if (latestRun?.status === 'completed') {
      this.isBootstrapped = true;
      return true;
    }
    return false;
  }

  /**
   * Reject further configure calls after finalize (bootstrap lock).
   */
  private async assertBootstrapUnlocked(step: BootstrapStep): Promise<ValidationResult | null> {
    if (await this.isBootstrapLocked()) {
      return {
        success: false,
        step,
        message: 'Bootstrap locked',
        error: 'Bootstrap already finalized; install endpoints are locked.',
      };
    }
    return null;
  }

  /**
   * Ensures there's an active bootstrap run. Creates one if needed.
   */
  private async ensureActiveRun(ctx?: InstallRequestContext): Promise<void> {
    if (this.currentRunId) return;

    this.currentRunId = uuid();
    const run: BootstrapRunRecord = {
      id: this.currentRunId,
      status: 'in_progress',
      completedSteps: [],
      adapterConfigs: {} as Record<BootstrapStep, unknown>,
      startedAt: new Date().toISOString(),
      ...(ctx
        ? {
            startedBy: ctx.actor,
            startedIp: ctx.ip ?? null,
            startedUserAgent: ctx.userAgent ?? null,
          }
        : {}),
    };

    await this.store.createRun(run);
    this.logger.info({ runId: this.currentRunId }, 'Started new bootstrap run');
  }

  /**
   * Checks that all prerequisite steps are completed before the given step.
   * Enforces the ordered configuration flow.
   */
  private checkStepOrder(step: BootstrapStep): ValidationResult | null {
    const stepIndex = BOOTSTRAP_STEPS.indexOf(step);
    const requiredSteps = BOOTSTRAP_STEPS.slice(0, stepIndex);
    const missingPrereqs = requiredSteps.filter((s) => !this.completedSteps.has(s));

    if (missingPrereqs.length > 0) {
      return {
        success: false,
        step,
        message: `Cannot configure "${step}": prerequisite steps not completed`,
        error: `Missing prerequisites: ${missingPrereqs.join(', ')}`,
      };
    }

    return null;
  }

  /**
   * Persists the completion of a step to the store.
   */
  private async persistStepCompletion(_step: BootstrapStep): Promise<void> {
    if (!this.currentRunId) return;

    const { adapterConfigs, secretRefs } = await this.persistableConfigs(this.currentRunId);
    await this.store.updateRun(this.currentRunId, {
      completedSteps: Array.from(this.completedSteps),
      adapterConfigs,
      secretRefs,
    });
  }

  /**
   * Checks health of a specific adapter using the connectivity tester.
   */
  private async checkAdapterHealth(step: BootstrapStep, config: unknown): Promise<AdapterHealth> {
    const checkedAt = new Date().toISOString();
    const start = Date.now();

    try {
      switch (step) {
        case 'cdn': {
          if (this.connectivityTester.testCdn) {
            const result = await this.connectivityTester.testCdn(config as CdnConfigInput);
            return {
              healthy: result.healthy,
              adapter: 'cdn',
              latencyMs: result.latencyMs,
              message: result.healthy ? 'CDN is reachable' : (result.error ?? 'CDN unreachable'),
              checkedAt,
            };
          }
          break;
        }
        case 'database': {
          if (this.connectivityTester.testDatabase) {
            const result = await this.connectivityTester.testDatabase(
              config as DatabaseConfigInput,
            );
            return {
              healthy: result.healthy,
              adapter: 'database',
              latencyMs: result.latencyMs,
              message: result.healthy
                ? 'Database is connected'
                : (result.error ?? 'Database unreachable'),
              checkedAt,
            };
          }
          break;
        }
        case 'storage': {
          if (this.connectivityTester.testStorage) {
            const result = await this.connectivityTester.testStorage(config as StorageConfigInput);
            return {
              healthy: result.healthy,
              adapter: 'storage',
              latencyMs: result.latencyMs,
              message: result.healthy
                ? 'Storage is accessible'
                : (result.error ?? 'Storage unreachable'),
              checkedAt,
            };
          }
          break;
        }
        case 'cache': {
          if (this.connectivityTester.testCache) {
            const result = await this.connectivityTester.testCache(config as CacheConfigInput);
            return {
              healthy: result.healthy,
              adapter: 'cache',
              latencyMs: result.latencyMs,
              message: result.healthy
                ? 'Cache is responding'
                : (result.error ?? 'Cache unreachable'),
              checkedAt,
            };
          }
          break;
        }
        case 'queue': {
          if (this.connectivityTester.testQueue) {
            const result = await this.connectivityTester.testQueue(config as QueueConfigInput);
            return {
              healthy: result.healthy,
              adapter: 'queue',
              latencyMs: result.latencyMs,
              message: result.healthy
                ? 'Queue is connected'
                : (result.error ?? 'Queue unreachable'),
              checkedAt,
            };
          }
          break;
        }
      }

      // No connectivity tester available — assume healthy if configured
      return {
        healthy: true,
        adapter: step,
        latencyMs: Date.now() - start,
        message: `${step} is configured (no connectivity tester available)`,
        checkedAt,
      };
    } catch (err) {
      return {
        healthy: false,
        adapter: step,
        latencyMs: Date.now() - start,
        message: err instanceof Error ? err.message : 'Health check failed',
        checkedAt,
      };
    }
  }
}
