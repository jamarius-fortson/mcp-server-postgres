import pino, { Logger } from "pino";
import { AuditLogEntry } from "./types.js";

/**
 * Where audit records go. Injectable so tests can assert on what was emitted
 * without parsing a log stream.
 */
export type AuditSink = (entry: AuditLogEntry) => void;

export function createLogger(level = process.env.LOG_LEVEL || "info"): Logger {
  return pino({
    level,
    formatters: {
      level: (label) => ({ level: label.toUpperCase() }),
    },
  });
}

export function pinoAuditSink(logger: Logger): AuditSink {
  return (entry) => {
    const payload = { module: "audit", ...entry };
    if (entry.outcome === "ERROR") logger.error(payload);
    else logger.info(payload);
  };
}

/** Collects entries in memory. Used by the tests. */
export function memoryAuditSink(): AuditSink & { entries: AuditLogEntry[] } {
  const entries: AuditLogEntry[] = [];
  const sink = ((entry: AuditLogEntry) => {
    entries.push(entry);
  }) as AuditSink & { entries: AuditLogEntry[] };
  sink.entries = entries;
  return sink;
}
