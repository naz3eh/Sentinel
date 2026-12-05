import { createHash } from 'node:crypto';
import canonicalize from 'canonicalize';
import type { CheckReport } from './check-report.js';

export type CheckReportWithoutHash = Omit<CheckReport, 'reportHash'>;

/** sha256 of the RFC 8785 (JCS) canonical JSON of the report with reportHash removed. */
export function computeReportHash(report: CheckReportWithoutHash | CheckReport): string {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { reportHash: _ignored, ...rest } = report as CheckReport;
  const canonical = canonicalize(rest);
  if (canonical === undefined) {
    throw new Error('report could not be canonicalized');
  }
  return 'sha256:' + createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export function withReportHash(report: CheckReportWithoutHash): CheckReport {
  return { ...report, reportHash: computeReportHash(report) };
}

export function verifyReportHash(report: CheckReport): boolean {
  return computeReportHash(report) === report.reportHash;
}
