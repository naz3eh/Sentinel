import { z } from 'zod';

// Shared primitives mirroring the $defs / repeated patterns in shared/*.schema.json.

export const Network = z.enum(['hedera:testnet', 'hedera:mainnet']);
export const Verdict = z.enum(['accept', 'resize', 'wait']);

export const RequestId = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);
export const PolicyVersion = z.string().regex(/^[A-Za-z0-9._-]{1,32}$/);
export const ReportHashString = z.string().regex(/^sha256:[0-9a-f]{64}$/);
export const HederaEntityId = z.string().regex(/^0\.0\.[0-9]+$/);
export const RawAmount = z.string().regex(/^[0-9]{1,30}$/);
export const Decimal = z.string().regex(/^[0-9]+(\.[0-9]+)?$/);
export const Bps = z.number().int().min(0).max(100000);
export const TokenDecimals = z.number().int().min(0).max(18);
export const DateTime = z.string().datetime({ offset: true });
