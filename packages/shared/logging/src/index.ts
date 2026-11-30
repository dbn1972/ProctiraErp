/**
 * @proctira/logging - Structured logging with Pino for the ProctiraERP platform
 *
 * Provides:
 * - createLogger(): Factory for creating Pino loggers with tenant context
 * - loggingPlugin: Fastify plugin for automatic request/response logging
 */

export { createLogger, DEFAULT_REDACT_PATHS } from './logger.js';
export type { CreateLoggerOptions, LogContext } from './logger.js';

export { PII_FIELD_NAMES, PII_REDACT_PATHS, REDACTED, redactLogFields } from './pii-redaction.js';

export { loggingPlugin, sanitizeUrlForLog } from './fastify-plugin.js';
export type { LoggingPluginOptions } from './fastify-plugin.js';
