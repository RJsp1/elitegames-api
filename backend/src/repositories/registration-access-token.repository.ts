import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { hasDatabase, query, queryOne } from '../config/database.js';
import { getSupabase } from '../config/supabase.js';
import { nowIso } from '../utils/date.js';
import { AppError } from '../utils/app-error.js';
import type {
  PublicIdempotencyRecord,
  RegistrationAccessTokenRecord,
} from '../types/public-catalog.types.js';

const tokens = new Map<string, RegistrationAccessTokenRecord>();
const idempotency = new Map<string, PublicIdempotencyRecord>();

const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 dias

function asIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  return String(value ?? '');
}

function asIsoOrNull(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

export function clearPublicAccessMemoryStore(): void {
  tokens.clear();
  idempotency.clear();
}

export function hashAccessToken(rawToken: string): string {
  return createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

export function generateRawAccessToken(): string {
  return randomBytes(32).toString('hex');
}

function idemKey(scope: string, requestId: string): string {
  return `${scope}::${requestId}`;
}

function mapToken(row: Record<string, unknown>): RegistrationAccessTokenRecord {
  return {
    id: String(row.id),
    registrationId: String(row.registration_id),
    tokenHash: String(row.token_hash),
    expiresAt: asIso(row.expires_at),
    revokedAt: asIsoOrNull(row.revoked_at),
    createdAt: asIso(row.created_at),
  };
}

function mapIdempotent(row: Record<string, unknown>): PublicIdempotencyRecord {
  return {
    id: String(row.id),
    scope: String(row.scope),
    requestId: String(row.request_id),
    resourceType: String(row.resource_type),
    resourceId: String(row.resource_id),
    responseSnapshot: (row.response_snapshot as Record<string, unknown>) ?? null,
    createdAt: asIso(row.created_at),
  };
}

export class RegistrationAccessTokenRepository {
  async issueToken(
    registrationId: string,
    ttlMs = DEFAULT_TTL_MS,
  ): Promise<{ rawToken: string; record: RegistrationAccessTokenRecord }> {
    const rawToken = generateRawAccessToken();
    const tokenHash = hashAccessToken(rawToken);
    const now = nowIso();
    const record: RegistrationAccessTokenRecord = {
      id: randomUUID(),
      registrationId,
      tokenHash,
      expiresAt: new Date(Date.now() + ttlMs).toISOString(),
      revokedAt: null,
      createdAt: now,
    };

    if (hasDatabase()) {
      try {
        const row = await queryOne<Record<string, unknown>>(
          `INSERT INTO registration_access_tokens
             (id, registration_id, token_hash, expires_at, created_at)
           VALUES ($1, $2, $3, $4, $5)
           RETURNING *`,
          [record.id, record.registrationId, record.tokenHash, record.expiresAt, record.createdAt],
        );
        if (!row) throw new Error('insert registration_access_tokens returned no row');
        return { rawToken, record: mapToken(row) };
      } catch (err) {
        throw AppError.internal(err instanceof Error ? err.message : String(err));
      }
    }

    const supabase = getSupabase();
    if (!supabase) {
      tokens.set(record.tokenHash, record);
      return { rawToken, record };
    }

    const { data, error } = await supabase
      .from('registration_access_tokens')
      .insert({
        id: record.id,
        registration_id: record.registrationId,
        token_hash: record.tokenHash,
        expires_at: record.expiresAt,
        created_at: record.createdAt,
      })
      .select('*')
      .single();
    if (error) throw AppError.internal(error.message);
    return {
      rawToken,
      record: mapToken(data as Record<string, unknown>),
    };
  }

  async findValidByRawToken(rawToken: string): Promise<RegistrationAccessTokenRecord | null> {
    const tokenHash = hashAccessToken(rawToken);
    const now = Date.now();

    if (hasDatabase()) {
      try {
        const row = await queryOne<Record<string, unknown>>(
          `SELECT * FROM registration_access_tokens
           WHERE token_hash = $1
             AND revoked_at IS NULL
             AND expires_at > $2::timestamptz
           LIMIT 1`,
          [tokenHash, new Date(now).toISOString()],
        );
        return row ? mapToken(row) : null;
      } catch (err) {
        throw AppError.internal(err instanceof Error ? err.message : String(err));
      }
    }

    const supabase = getSupabase();
    if (!supabase) {
      const record = tokens.get(tokenHash);
      if (!record) return null;
      if (record.revokedAt) return null;
      if (Date.parse(record.expiresAt) <= now) return null;
      return record;
    }

    const { data, error } = await supabase
      .from('registration_access_tokens')
      .select('*')
      .eq('token_hash', tokenHash)
      .is('revoked_at', null)
      .gt('expires_at', new Date(now).toISOString())
      .maybeSingle();
    if (error) throw AppError.internal(error.message);
    if (!data) return null;
    return mapToken(data as Record<string, unknown>);
  }

  async findIdempotent(
    scope: string,
    requestId: string,
  ): Promise<PublicIdempotencyRecord | null> {
    const key = idemKey(scope, requestId);

    if (hasDatabase()) {
      try {
        const row = await queryOne<Record<string, unknown>>(
          `SELECT * FROM public_idempotency_keys
           WHERE scope = $1 AND request_id = $2
           LIMIT 1`,
          [scope, requestId],
        );
        return row ? mapIdempotent(row) : null;
      } catch (err) {
        throw AppError.internal(err instanceof Error ? err.message : String(err));
      }
    }

    const supabase = getSupabase();
    if (!supabase) return idempotency.get(key) ?? null;

    const { data, error } = await supabase
      .from('public_idempotency_keys')
      .select('*')
      .eq('scope', scope)
      .eq('request_id', requestId)
      .maybeSingle();
    if (error) throw AppError.internal(error.message);
    if (!data) return null;
    return mapIdempotent(data as Record<string, unknown>);
  }

  async deleteIdempotent(scope: string, requestId: string): Promise<void> {
    if (hasDatabase()) {
      try {
        await query(
          `DELETE FROM public_idempotency_keys WHERE scope = $1 AND request_id = $2`,
          [scope, requestId],
        );
        return;
      } catch (err) {
        throw AppError.internal(err instanceof Error ? err.message : String(err));
      }
    }

    const supabase = getSupabase();
    if (!supabase) {
      idempotency.delete(idemKey(scope, requestId));
      return;
    }

    const { error } = await supabase
      .from('public_idempotency_keys')
      .delete()
      .eq('scope', scope)
      .eq('request_id', requestId);
    if (error) throw AppError.internal(error.message);
  }

  async saveIdempotent(input: {
    scope: string;
    requestId: string;
    resourceType: string;
    resourceId: string;
    responseSnapshot: Record<string, unknown>;
  }): Promise<PublicIdempotencyRecord> {
    const record: PublicIdempotencyRecord = {
      id: randomUUID(),
      scope: input.scope,
      requestId: input.requestId,
      resourceType: input.resourceType,
      resourceId: input.resourceId,
      responseSnapshot: input.responseSnapshot,
      createdAt: nowIso(),
    };

    if (hasDatabase()) {
      try {
        const row = await queryOne<Record<string, unknown>>(
          `INSERT INTO public_idempotency_keys
             (id, scope, request_id, resource_type, resource_id, response_snapshot, created_at)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)
           RETURNING *`,
          [
            record.id,
            record.scope,
            record.requestId,
            record.resourceType,
            record.resourceId,
            JSON.stringify(record.responseSnapshot),
            record.createdAt,
          ],
        );
        if (!row) throw new Error('insert public_idempotency_keys returned no row');
        return mapIdempotent(row);
      } catch (err) {
        const code = err && typeof err === 'object' && 'code' in err ? String((err as { code: unknown }).code) : '';
        if (code === '23505') {
          const existing = await this.findIdempotent(input.scope, input.requestId);
          if (existing) return existing;
        }
        throw AppError.internal(err instanceof Error ? err.message : String(err));
      }
    }

    const supabase = getSupabase();
    if (!supabase) {
      idempotency.set(idemKey(input.scope, input.requestId), record);
      return record;
    }

    const { data, error } = await supabase
      .from('public_idempotency_keys')
      .insert({
        id: record.id,
        scope: record.scope,
        request_id: record.requestId,
        resource_type: record.resourceType,
        resource_id: record.resourceId,
        response_snapshot: record.responseSnapshot,
        created_at: record.createdAt,
      })
      .select('*')
      .single();

    if (error) {
      if (String(error.code) === '23505') {
        const existing = await this.findIdempotent(input.scope, input.requestId);
        if (existing) return existing;
      }
      throw AppError.internal(error.message);
    }

    return mapIdempotent(data as Record<string, unknown>);
  }
}

export const registrationAccessTokenRepository = new RegistrationAccessTokenRepository();
