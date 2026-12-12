import { createBoundedLog } from './bounded-log.mjs';

export function createAdminSecurityLog(directory, { maxBytes, files, maxPending } = {}) {
  return createBoundedLog(directory, {
    prefix: 'admin-security', errorEvent: 'admin_security_log_error', droppedEvent: 'admin_security_dropped',
    maxBytes, files, maxPending,
  });
}
