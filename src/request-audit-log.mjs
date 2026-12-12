import { createBoundedLog } from './bounded-log.mjs';

export function createRequestAuditLog(directory, { maxBytes, files, maxPending, maxAgeMs = 7 * 24 * 60 * 60 * 1000 } = {}) {
  return createBoundedLog(directory, {
    prefix: 'request-audit', errorEvent: 'request_audit_log_error', droppedEvent: 'request_audit_dropped',
    maxBytes, files, maxPending, maxAgeMs,
  });
}
