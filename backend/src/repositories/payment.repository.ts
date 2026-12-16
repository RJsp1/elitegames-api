import { randomUUID } from 'node:crypto';
import { hasDatabase, query, queryOne } from '../config/database.js';
import { getSupabase } from '../config/supabase.js';
import type {
  AthleteRecord,
  GuardianRecord,
  PaymentChargeRecord,
  PaymentEventRecord,
  PaymentProviderRecord,
  PaymentRecord,
  PaymentStatusV2,
  RegistrationAthleteLink,
  RegistrationRecord,
  RegistrationStatus,
  ReservationRecord,
  ReservationStatus,
  TeamRecord,
  WaiverRecord,
} from '../types/payment.types.js';
import { nowIso } from '../utils/date.js';
import { AppError } from '../utils/app-error.js';
import { logger } from '../utils/logger.js';

/** Stores em memória para mock/testes sem Supabase. */
const providers = new Map<string, PaymentProviderRecord>();
const registrations = new Map<string, RegistrationRecord>();
const payments = new Map<string, PaymentRecord>();
const charges = new Map<string, PaymentChargeRecord>();
const events = new Map<string, PaymentEventRecord>();
const reservations = new Map<string, ReservationRecord>();
const athletes = new Map<string, AthleteRecord>();
const registrationAthletes = new Map<string, RegistrationAthleteLink>();
const teams = new Map<string, TeamRecord>();
const guardians = new Map<string, GuardianRecord>();
const waivers = new Map<string, WaiverRecord>();
const txidToPaymentId = new Map<string, string>();
const externalEventIndex = new Map<string, string>();

export type ExpireRegistrationMode = 'draft' | 'pending_payment';

let expireRegistrationMode: ExpireRegistrationMode = 'draft';

export function setExpireRegistrationMode(mode: ExpireRegistrationMode): void {
  expireRegistrationMode = mode;
}

export function clearPaymentMemoryStore(): void {
  providers.clear();
  registrations.clear();
  payments.clear();
  charges.clear();
  events.clear();
  reservations.clear();
  athletes.clear();
  registrationAthletes.clear();
  teams.clear();
  guardians.clear();
  waivers.clear();
  txidToPaymentId.clear();
  externalEventIndex.clear();
  seedMockProvider();
}

function seedMockProvider(): void {
  if (providers.size > 0) return;
  const mock: PaymentProviderRecord = {
    id: randomUUID(),
    name: 'Mock Pix',
    code: 'mock',
    environment: 'development',
    isActive: true,
    isDefault: true,
    supportsDynamicCharge: true,
    supportsWebhook: true,
    defaultExpirationSeconds: 1800,
  };
  const sicredi: PaymentProviderRecord = {
    id: randomUUID(),
    name: 'Sicredi Pix',
    code: 'sicredi',
    environment: 'production',
    isActive: true,
    isDefault: false,
    supportsDynamicCharge: true,
    supportsWebhook: true,
    defaultExpirationSeconds: 1800,
  };
  const asaas: PaymentProviderRecord = {
    id: randomUUID(),
    name: 'Asaas Cartão',
    code: 'asaas',
    environment: 'sandbox',
    isActive: true,
    isDefault: false,
    supportsDynamicCharge: true,
    supportsWebhook: true,
    defaultExpirationSeconds: null,
  };
  providers.set(mock.id, mock);
  providers.set(sicredi.id, sicredi);
  providers.set(asaas.id, asaas);
}

seedMockProvider();

function asIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  return String(value ?? '');
}

function asIsoOrNull(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

function pgErrorCode(err: unknown): string {
  return err && typeof err === 'object' && 'code' in err
    ? String((err as { code: unknown }).code)
    : '';
}

/** Seed helpers para testes. */
export function seedRegistrationForTest(
  partial: Partial<RegistrationRecord> & { id: string; totalPrice: number },
): RegistrationRecord {
  const now = nowIso();
  const record: RegistrationRecord = {
    id: partial.id,
    eventId: partial.eventId ?? null,
    categoryId: partial.categoryId ?? null,
    teamId: partial.teamId ?? null,
    registrationNumber: partial.registrationNumber ?? `INS-${partial.id.slice(0, 8)}`,
    format: partial.format ?? 'individual',
    totalPrice: partial.totalPrice,
    couponId: partial.couponId ?? null,
    status: partial.status ?? 'draft',
    reservationId: partial.reservationId ?? null,
    createdAt: partial.createdAt ?? now,
    updatedAt: partial.updatedAt ?? now,
  };
  registrations.set(record.id, record);
  return record;
}

export function seedReservationForTest(
  partial: Partial<ReservationRecord> & { id: string; registrationId: string },
): ReservationRecord {
  const now = nowIso();
  const record: ReservationRecord = {
    id: partial.id,
    registrationId: partial.registrationId,
    categoryId: partial.categoryId ?? null,
    paymentId: partial.paymentId ?? null,
    quantity: partial.quantity ?? 1,
    status: partial.status ?? 'active',
    reservedAt: partial.reservedAt ?? now,
    expiresAt: partial.expiresAt ?? null,
    confirmedAt: partial.confirmedAt ?? null,
    releasedAt: partial.releasedAt ?? null,
    createdAt: partial.createdAt ?? now,
    updatedAt: partial.updatedAt ?? now,
  };
  reservations.set(record.id, record);
  const reg = registrations.get(partial.registrationId);
  if (reg) {
    registrations.set(reg.id, { ...reg, reservationId: record.id, updatedAt: now });
  }
  return record;
}

export function seedAthleteForTest(
  partial: Partial<AthleteRecord> & { id: string; fullName: string; cpf: string },
): AthleteRecord {
  const record: AthleteRecord = {
    id: partial.id,
    fullName: partial.fullName,
    cpf: partial.cpf,
    email: partial.email ?? null,
    phone: partial.phone ?? null,
    birthDate: partial.birthDate ?? null,
    gender: partial.gender ?? null,
    shirtSize: partial.shirtSize ?? null,
    emergencyName: partial.emergencyName ?? null,
    emergencyPhone: partial.emergencyPhone ?? null,
    medicalRestrictions: partial.medicalRestrictions ?? null,
  };
  athletes.set(record.id, record);
  return record;
}

function mapAthleteRow(row: Record<string, unknown>): AthleteRecord {
  return {
    id: String(row.id),
    fullName: String(row.full_name ?? ''),
    cpf: String(row.cpf ?? ''),
    email: (row.email as string) ?? null,
    phone: (row.phone as string) ?? null,
    birthDate: asIsoOrNull(row.birth_date),
    gender: (row.gender as string) ?? null,
    shirtSize: (row.shirt_size as string) ?? null,
    emergencyName: (row.emergency_name as string) ?? null,
    emergencyPhone: (row.emergency_phone as string) ?? null,
    medicalRestrictions: (row.medical_restrictions as string) ?? null,
  };
}

export function listGuardiansMemoryForTest(): GuardianRecord[] {
  return Array.from(guardians.values());
}

export function listTeamsMemoryForTest(): TeamRecord[] {
  return Array.from(teams.values());
}

export function listWaiversMemoryForTest(): WaiverRecord[] {
  return Array.from(waivers.values());
}

export function listAthletesMemoryForTest(): AthleteRecord[] {
  return Array.from(athletes.values());
}

export function seedRegistrationAthleteForTest(
  partial: Partial<RegistrationAthleteLink> & {
    id: string;
    registrationId: string;
    athleteId: string;
  },
): RegistrationAthleteLink {
  const record: RegistrationAthleteLink = {
    id: partial.id,
    registrationId: partial.registrationId,
    athleteId: partial.athleteId,
    role: partial.role ?? null,
  };
  registrationAthletes.set(record.id, record);
  return record;
}

function mapProvider(row: Record<string, unknown>): PaymentProviderRecord {
  return {
    id: String(row.id),
    name: String(row.name),
    code: String(row.code),
    environment: (row.environment as string) ?? null,
    isActive: Boolean(row.is_active),
    isDefault: Boolean(row.is_default),
    supportsDynamicCharge: Boolean(row.supports_dynamic_charge),
    supportsWebhook: Boolean(row.supports_webhook),
    defaultExpirationSeconds:
      row.default_expiration_seconds != null ? Number(row.default_expiration_seconds) : null,
  };
}

function mapRegistration(row: Record<string, unknown>): RegistrationRecord {
  return {
    id: String(row.id),
    eventId: (row.event_id as string) ?? null,
    categoryId: (row.category_id as string) ?? null,
    teamId: (row.team_id as string) ?? null,
    registrationNumber: String(row.registration_number),
    format: (row.format as string) ?? null,
    totalPrice: Number(row.total_price),
    couponId: (row.coupon_id as string) ?? null,
    status: row.status as RegistrationStatus,
    reservationId: (row.reservation_id as string) ?? null,
    createdAt: asIso(row.created_at),
    updatedAt: asIso(row.updated_at),
  };
}

function mapReservation(row: Record<string, unknown>): ReservationRecord {
  return {
    id: String(row.id),
    registrationId: String(row.registration_id),
    categoryId: (row.category_id as string) ?? null,
    paymentId: (row.payment_id as string) ?? null,
    quantity: Number(row.quantity ?? 1),
    status: row.status as ReservationStatus,
    reservedAt: asIsoOrNull(row.reserved_at),
    expiresAt: asIsoOrNull(row.expires_at),
    confirmedAt: asIsoOrNull(row.confirmed_at),
    releasedAt: asIsoOrNull(row.released_at),
    createdAt: asIso(row.created_at),
    updatedAt: asIso(row.updated_at),
  };
}

function mapWaiver(row: Record<string, unknown>): WaiverRecord {
  return {
    id: String(row.id),
    registrationId: String(row.registration_id),
    athleteId: (row.athlete_id as string) ?? null,
    regulationAccepted: Boolean(row.regulation_accepted),
    lgpdAccepted: Boolean(row.lgpd_accepted),
    imageUseAccepted: Boolean(row.image_use_accepted),
    fitnessDeclarationAccepted: Boolean(row.fitness_declaration_accepted),
    signatureUrl: (row.signature_url as string) ?? null,
    signedAt: asIsoOrNull(row.signed_at),
  };
}

function mapGuardian(row: Record<string, unknown>): GuardianRecord {
  return {
    id: String(row.id),
    athleteId: String(row.athlete_id),
    fullName: String(row.full_name),
    cpf: String(row.cpf),
    phone: String(row.phone),
    email: (row.email as string) ?? null,
    relationship: String(row.relationship ?? 'responsável'),
  };
}

function mapTeam(row: Record<string, unknown>): TeamRecord {
  return {
    id: String(row.id),
    eventId: String(row.event_id),
    categoryId: String(row.category_id),
    name: String(row.name),
    isPublic: Boolean(row.is_public),
  };
}

function mapPayment(row: Record<string, unknown>): PaymentRecord {
  return {
    id: String(row.id),
    registrationId: (row.registration_id as string) ?? null,
    teamId: (row.team_id as string) ?? null,
    athleteId: (row.athlete_id as string) ?? null,
    providerId: String(row.provider_id),
    amount: Number(row.amount),
    discountAmount: Number(row.discount_amount ?? 0),
    feeAmount: Number(row.fee_amount ?? 0),
    totalAmount: Number(row.total_amount),
    currency: String(row.currency ?? 'BRL'),
    paymentMethod: String(row.payment_method ?? 'pix'),
    status: row.status as PaymentStatusV2,
    externalReference: (row.external_reference as string) ?? null,
    providerChargeId: (row.provider_charge_id as string) ?? null,
    txid: (row.txid as string) ?? null,
    endToEndId: (row.end_to_end_id as string) ?? null,
    expiresAt: asIsoOrNull(row.expires_at),
    paidAt: asIsoOrNull(row.paid_at),
    pricingSnapshot: (row.pricing_snapshot as Record<string, unknown>) ?? null,
    createdAt: asIso(row.created_at),
    updatedAt: asIso(row.updated_at),
  };
}

function mapCharge(row: Record<string, unknown>): PaymentChargeRecord {
  return {
    id: String(row.id),
    paymentId: String(row.payment_id),
    providerId: String(row.provider_id),
    txid: String(row.txid),
    providerChargeId: (row.provider_charge_id as string) ?? null,
    pixCopyPaste: (row.pix_copy_paste as string) ?? null,
    qrCodeData: (row.qr_code_data as string) ?? null,
    qrCodeImageUrl: (row.qr_code_image_url as string) ?? null,
    amount: Number(row.amount),
    status: row.status as PaymentStatusV2,
    expiresAt: asIsoOrNull(row.expires_at),
    rawRequest: (row.raw_request as Record<string, unknown>) ?? null,
    rawResponse: (row.raw_response as Record<string, unknown>) ?? null,
    isCurrent: Boolean(row.is_current),
    createdAt: asIso(row.created_at),
    updatedAt: asIso(row.updated_at),
  };
}

function mapEvent(row: Record<string, unknown>): PaymentEventRecord {
  return {
    id: String(row.id),
    paymentId: (row.payment_id as string) ?? null,
    providerId: (row.provider_id as string) ?? null,
    eventType: String(row.event_type),
    externalEventId: (row.external_event_id as string) ?? null,
    payload: row.payload,
    signatureValid: row.signature_valid == null ? null : Boolean(row.signature_valid),
    processed: Boolean(row.processed),
    processingError: (row.processing_error as string) ?? null,
    receivedAt: asIso(row.received_at),
    processedAt: asIsoOrNull(row.processed_at),
  };
}

export class PaymentRepository {
  async findRegistrationById(registrationId: string): Promise<RegistrationRecord | null> {
    if (hasDatabase()) {
      try {
        const row = await queryOne<Record<string, unknown>>(
          `SELECT * FROM registrations WHERE id = $1 LIMIT 1`,
          [registrationId],
        );
        return row ? mapRegistration(row) : null;
      } catch (err) {
        throw AppError.internal(err instanceof Error ? err.message : String(err));
      }
    }

    const supabase = getSupabase();
    if (!supabase) return registrations.get(registrationId) ?? null;

    const { data, error } = await supabase
      .from('registrations')
      .select('*')
      .eq('id', registrationId)
      .maybeSingle();
    if (error) throw AppError.internal(error.message);
    return data ? mapRegistration(data as Record<string, unknown>) : null;
  }

  /**
   * Resolve vínculo registration_athletes → athletes.
   * Prefere role = athlete_a; em individual sem athlete_a usa o primeiro vínculo.
   */
  async findPrimaryAthleteForRegistration(
    registrationId: string,
    format?: string | null,
  ): Promise<AthleteRecord> {
    if (hasDatabase()) {
      try {
        const { rows: links } = await query<Record<string, unknown>>(
          `SELECT id, registration_id, athlete_id, role
           FROM registration_athletes
           WHERE registration_id = $1`,
          [registrationId],
        );
        if (links.length === 0) {
          throw AppError.unprocessable(
            'Nenhum atleta vinculado à inscrição',
            'ATHLETE_NOT_LINKED',
          );
        }
        const mapped = links.map((row) => ({
          id: String(row.id),
          registrationId: String(row.registration_id),
          athleteId: String(row.athlete_id),
          role: (row.role as string) ?? null,
        }));
        const preferred =
          mapped.find((l) => (l.role ?? '').toLowerCase() === 'athlete_a') ??
          ((format ?? '').toLowerCase() === 'individual' ? mapped[0] : undefined) ??
          mapped[0];
        if (!preferred) {
          throw AppError.unprocessable(
            'Nenhum atleta vinculado à inscrição',
            'ATHLETE_NOT_LINKED',
          );
        }
        const athleteRow = await queryOne<Record<string, unknown>>(
          `SELECT id, full_name, cpf, email, phone, birth_date, gender, shirt_size,
                  emergency_name, emergency_phone, medical_restrictions
           FROM athletes WHERE id = $1 LIMIT 1`,
          [preferred.athleteId],
        );
        if (!athleteRow) {
          throw AppError.unprocessable(
            'Atleta vinculado não encontrado',
            'ATHLETE_NOT_LINKED',
          );
        }
        return mapAthleteRow(athleteRow);
      } catch (err) {
        if (err instanceof AppError) throw err;
        throw AppError.internal(err instanceof Error ? err.message : String(err));
      }
    }

    const supabase = getSupabase();

    if (!supabase) {
      const links = Array.from(registrationAthletes.values()).filter(
        (l) => l.registrationId === registrationId,
      );
      if (links.length === 0) {
        throw AppError.unprocessable(
          'Nenhum atleta vinculado à inscrição',
          'ATHLETE_NOT_LINKED',
        );
      }
      const preferred =
        links.find((l) => (l.role ?? '').toLowerCase() === 'athlete_a') ??
        ((format ?? '').toLowerCase() === 'individual' ? links[0] : undefined) ??
        links.find((l) => (l.role ?? '').toLowerCase() === 'athlete_a') ??
        links[0];
      if (!preferred) {
        throw AppError.unprocessable(
          'Nenhum atleta vinculado à inscrição',
          'ATHLETE_NOT_LINKED',
        );
      }
      const athlete = athletes.get(preferred.athleteId);
      if (!athlete) {
        throw AppError.unprocessable(
          'Atleta vinculado não encontrado',
          'ATHLETE_NOT_LINKED',
        );
      }
      return athlete;
    }

    const { data: links, error: linkError } = await supabase
      .from('registration_athletes')
      .select('id, registration_id, athlete_id, role')
      .eq('registration_id', registrationId);

    if (linkError) throw AppError.internal(linkError.message);
    if (!links || links.length === 0) {
      throw AppError.unprocessable(
        'Nenhum atleta vinculado à inscrição',
        'ATHLETE_NOT_LINKED',
      );
    }

    const mapped = links.map((row) => ({
      id: String(row.id),
      registrationId: String(row.registration_id),
      athleteId: String(row.athlete_id),
      role: (row.role as string) ?? null,
    }));

    const preferred =
      mapped.find((l) => (l.role ?? '').toLowerCase() === 'athlete_a') ??
      ((format ?? '').toLowerCase() === 'individual' ? mapped[0] : undefined) ??
      mapped[0];

    if (!preferred) {
      throw AppError.unprocessable(
        'Nenhum atleta vinculado à inscrição',
        'ATHLETE_NOT_LINKED',
      );
    }

    const { data: athleteRow, error: athleteError } = await supabase
      .from('athletes')
      .select(
        'id, full_name, cpf, email, phone, birth_date, gender, shirt_size, emergency_name, emergency_phone, medical_restrictions',
      )
      .eq('id', preferred.athleteId)
      .maybeSingle();

    if (athleteError) throw AppError.internal(athleteError.message);
    if (!athleteRow) {
      throw AppError.unprocessable(
        'Atleta vinculado não encontrado',
        'ATHLETE_NOT_LINKED',
      );
    }

    return mapAthleteRow(athleteRow as Record<string, unknown>);
  }

  async findProviderByCode(code: string): Promise<PaymentProviderRecord | null> {
    if (hasDatabase()) {
      try {
        const row = await queryOne<Record<string, unknown>>(
          `SELECT * FROM payment_providers
           WHERE code = $1 AND is_active = true
           LIMIT 1`,
          [code],
        );
        return row ? mapProvider(row) : null;
      } catch (err) {
        throw AppError.internal(err instanceof Error ? err.message : String(err));
      }
    }

    const supabase = getSupabase();
    if (!supabase) {
      for (const p of providers.values()) {
        if (p.code === code && p.isActive) return p;
      }
      return null;
    }

    const { data, error } = await supabase
      .from('payment_providers')
      .select('*')
      .eq('code', code)
      .eq('is_active', true)
      .maybeSingle();
    if (error) throw AppError.internal(error.message);
    return data ? mapProvider(data as Record<string, unknown>) : null;
  }

  async createPayment(data: {
    registrationId: string;
    providerId: string;
    amount: number;
    totalAmount: number;
    discountAmount?: number;
    feeAmount?: number;
    currency?: string;
    paymentMethod?: string;
    status?: PaymentStatusV2;
    externalReference?: string | null;
    pricingSnapshot?: Record<string, unknown> | null;
    teamId?: string | null;
    athleteId?: string | null;
  }): Promise<PaymentRecord> {
    const now = nowIso();
    const record: PaymentRecord = {
      id: randomUUID(),
      registrationId: data.registrationId,
      teamId: data.teamId ?? null,
      athleteId: data.athleteId ?? null,
      providerId: data.providerId,
      amount: data.amount,
      discountAmount: data.discountAmount ?? 0,
      feeAmount: data.feeAmount ?? 0,
      totalAmount: data.totalAmount,
      currency: data.currency ?? 'BRL',
      paymentMethod: data.paymentMethod ?? 'pix',
      status: data.status ?? 'pending',
      externalReference: data.externalReference ?? null,
      providerChargeId: null,
      txid: null,
      endToEndId: null,
      expiresAt: null,
      paidAt: null,
      pricingSnapshot: data.pricingSnapshot ?? null,
      createdAt: now,
      updatedAt: now,
    };

    if (hasDatabase()) {
      try {
        const row = await queryOne<Record<string, unknown>>(
          `INSERT INTO payments (
             id, registration_id, team_id, athlete_id, provider_id,
             amount, discount_amount, fee_amount, total_amount, currency,
             payment_method, status, external_reference, pricing_snapshot,
             created_at, updated_at
           ) VALUES (
             $1, $2, $3, $4, $5,
             $6, $7, $8, $9, $10,
             $11, $12, $13, $14::jsonb,
             $15, $16
           )
           RETURNING *`,
          [
            record.id,
            record.registrationId,
            record.teamId,
            record.athleteId,
            record.providerId,
            record.amount,
            record.discountAmount,
            record.feeAmount,
            record.totalAmount,
            record.currency,
            record.paymentMethod,
            record.status,
            record.externalReference,
            record.pricingSnapshot != null ? JSON.stringify(record.pricingSnapshot) : null,
            record.createdAt,
            record.updatedAt,
          ],
        );
        if (!row) throw new Error('insert payments returned no row');
        return mapPayment(row);
      } catch (err) {
        throw AppError.internal(err instanceof Error ? err.message : String(err));
      }
    }

    const supabase = getSupabase();
    if (!supabase) {
      payments.set(record.id, record);
      return record;
    }

    const { data: row, error } = await supabase
      .from('payments')
      .insert({
        id: record.id,
        registration_id: record.registrationId,
        team_id: record.teamId,
        athlete_id: record.athleteId,
        provider_id: record.providerId,
        amount: record.amount,
        discount_amount: record.discountAmount,
        fee_amount: record.feeAmount,
        total_amount: record.totalAmount,
        currency: record.currency,
        payment_method: record.paymentMethod,
        status: record.status,
        external_reference: record.externalReference,
        pricing_snapshot: record.pricingSnapshot,
        created_at: record.createdAt,
        updated_at: record.updatedAt,
      })
      .select()
      .single();

    if (error) throw AppError.internal(`Falha ao criar payment: ${error.message}`);
    return mapPayment(row as Record<string, unknown>);
  }

  async createPaymentCharge(data: {
    paymentId: string;
    providerId: string;
    txid: string;
    providerChargeId?: string | null;
    pixCopyPaste?: string | null;
    qrCodeData?: string | null;
    qrCodeImageUrl?: string | null;
    amount: number;
    status?: PaymentStatusV2;
    expiresAt?: string | null;
    rawRequest?: Record<string, unknown> | null;
    rawResponse?: Record<string, unknown> | null;
    isCurrent?: boolean;
  }): Promise<PaymentChargeRecord> {
    const now = nowIso();
    const record: PaymentChargeRecord = {
      id: randomUUID(),
      paymentId: data.paymentId,
      providerId: data.providerId,
      txid: data.txid,
      providerChargeId: data.providerChargeId ?? null,
      pixCopyPaste: data.pixCopyPaste ?? null,
      qrCodeData: data.qrCodeData ?? null,
      qrCodeImageUrl: data.qrCodeImageUrl ?? null,
      amount: data.amount,
      status: data.status ?? 'active',
      expiresAt: data.expiresAt ?? null,
      rawRequest: data.rawRequest ?? null,
      rawResponse: data.rawResponse ?? null,
      isCurrent: data.isCurrent ?? true,
      createdAt: now,
      updatedAt: now,
    };

    if (hasDatabase()) {
      try {
        if (record.isCurrent) {
          await query(
            `UPDATE payment_charges
             SET is_current = false, updated_at = $2
             WHERE payment_id = $1 AND is_current = true`,
            [record.paymentId, now],
          );
        }
        const row = await queryOne<Record<string, unknown>>(
          `INSERT INTO payment_charges (
             id, payment_id, provider_id, txid, provider_charge_id,
             pix_copy_paste, qr_code_data, qr_code_image_url, amount, status,
             expires_at, raw_request, raw_response, is_current, created_at, updated_at
           ) VALUES (
             $1, $2, $3, $4, $5,
             $6, $7, $8, $9, $10,
             $11, $12::jsonb, $13::jsonb, $14, $15, $16
           )
           RETURNING *`,
          [
            record.id,
            record.paymentId,
            record.providerId,
            record.txid,
            record.providerChargeId,
            record.pixCopyPaste,
            record.qrCodeData,
            record.qrCodeImageUrl,
            record.amount,
            record.status,
            record.expiresAt,
            record.rawRequest != null ? JSON.stringify(record.rawRequest) : null,
            record.rawResponse != null ? JSON.stringify(record.rawResponse) : null,
            record.isCurrent,
            record.createdAt,
            record.updatedAt,
          ],
        );
        if (!row) throw new Error('insert payment_charges returned no row');
        return mapCharge(row);
      } catch (err) {
        throw AppError.internal(err instanceof Error ? err.message : String(err));
      }
    }

    const supabase = getSupabase();
    if (!supabase) {
      if (record.isCurrent) {
        for (const [id, c] of charges) {
          if (c.paymentId === record.paymentId && c.isCurrent) {
            charges.set(id, { ...c, isCurrent: false, updatedAt: now });
          }
        }
      }
      charges.set(record.id, record);
      return record;
    }

    if (record.isCurrent) {
      await supabase
        .from('payment_charges')
        .update({ is_current: false, updated_at: now })
        .eq('payment_id', record.paymentId)
        .eq('is_current', true);
    }

    const { data: row, error } = await supabase
      .from('payment_charges')
      .insert({
        id: record.id,
        payment_id: record.paymentId,
        provider_id: record.providerId,
        txid: record.txid,
        provider_charge_id: record.providerChargeId,
        pix_copy_paste: record.pixCopyPaste,
        qr_code_data: record.qrCodeData,
        qr_code_image_url: record.qrCodeImageUrl,
        amount: record.amount,
        status: record.status,
        expires_at: record.expiresAt,
        raw_request: record.rawRequest,
        raw_response: record.rawResponse,
        is_current: record.isCurrent,
        created_at: record.createdAt,
        updated_at: record.updatedAt,
      })
      .select()
      .single();

    if (error) throw AppError.internal(`Falha ao criar payment_charge: ${error.message}`);
    return mapCharge(row as Record<string, unknown>);
  }

  async findPaymentById(paymentId: string): Promise<PaymentRecord | null> {
    if (hasDatabase()) {
      try {
        const row = await queryOne<Record<string, unknown>>(
          `SELECT * FROM payments WHERE id = $1 LIMIT 1`,
          [paymentId],
        );
        return row ? mapPayment(row) : null;
      } catch (err) {
        throw AppError.internal(err instanceof Error ? err.message : String(err));
      }
    }

    const supabase = getSupabase();
    if (!supabase) return payments.get(paymentId) ?? null;

    const { data, error } = await supabase.from('payments').select('*').eq('id', paymentId).maybeSingle();
    if (error) throw AppError.internal(error.message);
    return data ? mapPayment(data as Record<string, unknown>) : null;
  }

  async findPaymentByTxid(txid: string): Promise<PaymentRecord | null> {
    if (hasDatabase()) {
      try {
        const row = await queryOne<Record<string, unknown>>(
          `SELECT * FROM payments WHERE txid = $1 LIMIT 1`,
          [txid],
        );
        return row ? mapPayment(row) : null;
      } catch (err) {
        throw AppError.internal(err instanceof Error ? err.message : String(err));
      }
    }

    const supabase = getSupabase();
    if (!supabase) {
      const id = txidToPaymentId.get(txid);
      if (id) return payments.get(id) ?? null;
      for (const p of payments.values()) {
        if (p.txid === txid) return p;
      }
      return null;
    }

    const { data, error } = await supabase.from('payments').select('*').eq('txid', txid).maybeSingle();
    if (error) throw AppError.internal(error.message);
    return data ? mapPayment(data as Record<string, unknown>) : null;
  }

  async findPaymentByProviderChargeId(providerChargeId: string): Promise<PaymentRecord | null> {
    if (hasDatabase()) {
      try {
        const row = await queryOne<Record<string, unknown>>(
          `SELECT * FROM payments
           WHERE provider_charge_id = $1
           ORDER BY created_at DESC
           LIMIT 1`,
          [providerChargeId],
        );
        return row ? mapPayment(row) : null;
      } catch (err) {
        throw AppError.internal(err instanceof Error ? err.message : String(err));
      }
    }

    const supabase = getSupabase();
    if (!supabase) {
      for (const p of payments.values()) {
        if (p.providerChargeId === providerChargeId) return p;
      }
      return null;
    }

    const { data, error } = await supabase
      .from('payments')
      .select('*')
      .eq('provider_charge_id', providerChargeId)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) throw AppError.internal(error.message);
    return data ? mapPayment(data as Record<string, unknown>) : null;
  }

  async findCurrentChargeByPaymentId(paymentId: string): Promise<PaymentChargeRecord | null> {
    if (hasDatabase()) {
      try {
        const row = await queryOne<Record<string, unknown>>(
          `SELECT * FROM payment_charges
           WHERE payment_id = $1 AND is_current = true
           LIMIT 1`,
          [paymentId],
        );
        return row ? mapCharge(row) : null;
      } catch (err) {
        throw AppError.internal(err instanceof Error ? err.message : String(err));
      }
    }

    const supabase = getSupabase();
    if (!supabase) {
      for (const c of charges.values()) {
        if (c.paymentId === paymentId && c.isCurrent) return c;
      }
      return null;
    }

    const { data, error } = await supabase
      .from('payment_charges')
      .select('*')
      .eq('payment_id', paymentId)
      .eq('is_current', true)
      .maybeSingle();
    if (error) throw AppError.internal(error.message);
    return data ? mapCharge(data as Record<string, unknown>) : null;
  }

  async updatePaymentStatus(
    paymentId: string,
    status: PaymentStatusV2,
    data?: {
      txid?: string | null;
      providerChargeId?: string | null;
      endToEndId?: string | null;
      expiresAt?: string | null;
      paidAt?: string | null;
      pricingSnapshot?: Record<string, unknown> | null;
    },
  ): Promise<PaymentRecord> {
    const now = nowIso();

    if (!hasDatabase()) {
      const supabaseEarly = getSupabase();
      if (!supabaseEarly) {
        const existing = payments.get(paymentId);
        if (!existing) throw AppError.notFound('Pagamento não encontrado');
        const updated: PaymentRecord = {
          ...existing,
          status,
          updatedAt: now,
          ...(data?.txid !== undefined ? { txid: data.txid } : {}),
          ...(data?.providerChargeId !== undefined
            ? { providerChargeId: data.providerChargeId }
            : {}),
          ...(data?.endToEndId !== undefined ? { endToEndId: data.endToEndId } : {}),
          ...(data?.expiresAt !== undefined ? { expiresAt: data.expiresAt } : {}),
          ...(data?.paidAt !== undefined ? { paidAt: data.paidAt } : {}),
          ...(data?.pricingSnapshot !== undefined
            ? { pricingSnapshot: data.pricingSnapshot }
            : {}),
        };
        payments.set(paymentId, updated);
        if (updated.txid) txidToPaymentId.set(updated.txid, paymentId);
        return updated;
      }
    } else {
      try {
        const sets: string[] = ['status = $2', 'updated_at = $3'];
        const params: unknown[] = [paymentId, status, now];
        let idx = 4;
        if (data?.txid !== undefined) {
          sets.push(`txid = $${idx}`);
          params.push(data.txid);
          idx += 1;
        }
        if (data?.providerChargeId !== undefined) {
          sets.push(`provider_charge_id = $${idx}`);
          params.push(data.providerChargeId);
          idx += 1;
        }
        if (data?.endToEndId !== undefined) {
          sets.push(`end_to_end_id = $${idx}`);
          params.push(data.endToEndId);
          idx += 1;
        }
        if (data?.expiresAt !== undefined) {
          sets.push(`expires_at = $${idx}`);
          params.push(data.expiresAt);
          idx += 1;
        }
        if (data?.paidAt !== undefined) {
          sets.push(`paid_at = $${idx}`);
          params.push(data.paidAt);
          idx += 1;
        }
        if (data?.pricingSnapshot !== undefined) {
          sets.push(`pricing_snapshot = $${idx}::jsonb`);
          params.push(
            data.pricingSnapshot != null ? JSON.stringify(data.pricingSnapshot) : null,
          );
          idx += 1;
        }
        const row = await queryOne<Record<string, unknown>>(
          `UPDATE payments SET ${sets.join(', ')} WHERE id = $1 RETURNING *`,
          params,
        );
        if (!row) throw AppError.notFound('Pagamento não encontrado');
        return mapPayment(row);
      } catch (err) {
        if (err instanceof AppError) throw err;
        throw AppError.internal(err instanceof Error ? err.message : String(err));
      }
    }

    const supabase = getSupabase()!;
    const payload: Record<string, unknown> = { status, updated_at: now };
    if (data?.txid !== undefined) payload.txid = data.txid;
    if (data?.providerChargeId !== undefined) payload.provider_charge_id = data.providerChargeId;
    if (data?.endToEndId !== undefined) payload.end_to_end_id = data.endToEndId;
    if (data?.expiresAt !== undefined) payload.expires_at = data.expiresAt;
    if (data?.paidAt !== undefined) payload.paid_at = data.paidAt;
    if (data?.pricingSnapshot !== undefined) payload.pricing_snapshot = data.pricingSnapshot;

    const { data: row, error } = await supabase
      .from('payments')
      .update(payload)
      .eq('id', paymentId)
      .select()
      .single();
    if (error) throw AppError.internal(error.message);
    return mapPayment(row as Record<string, unknown>);
  }

  async updateChargeStatus(
    chargeId: string,
    status: PaymentStatusV2,
    data?: {
      rawResponse?: Record<string, unknown> | null;
      expiresAt?: string | null;
      isCurrent?: boolean;
    },
  ): Promise<PaymentChargeRecord> {
    const now = nowIso();

    if (hasDatabase()) {
      try {
        const sets: string[] = ['status = $2', 'updated_at = $3'];
        const params: unknown[] = [chargeId, status, now];
        let idx = 4;
        if (data?.rawResponse !== undefined) {
          sets.push(`raw_response = $${idx}::jsonb`);
          params.push(data.rawResponse != null ? JSON.stringify(data.rawResponse) : null);
          idx += 1;
        }
        if (data?.expiresAt !== undefined) {
          sets.push(`expires_at = $${idx}`);
          params.push(data.expiresAt);
          idx += 1;
        }
        if (data?.isCurrent !== undefined) {
          sets.push(`is_current = $${idx}`);
          params.push(data.isCurrent);
          idx += 1;
        }
        const row = await queryOne<Record<string, unknown>>(
          `UPDATE payment_charges SET ${sets.join(', ')} WHERE id = $1 RETURNING *`,
          params,
        );
        if (!row) throw AppError.notFound('Cobrança não encontrada');
        return mapCharge(row);
      } catch (err) {
        if (err instanceof AppError) throw err;
        throw AppError.internal(err instanceof Error ? err.message : String(err));
      }
    }

    const supabase = getSupabase();

    if (!supabase) {
      const existing = charges.get(chargeId);
      if (!existing) throw AppError.notFound('Cobrança não encontrada');
      const updated: PaymentChargeRecord = {
        ...existing,
        status,
        updatedAt: now,
        ...(data?.rawResponse !== undefined ? { rawResponse: data.rawResponse } : {}),
        ...(data?.expiresAt !== undefined ? { expiresAt: data.expiresAt } : {}),
        ...(data?.isCurrent !== undefined ? { isCurrent: data.isCurrent } : {}),
      };
      charges.set(chargeId, updated);
      return updated;
    }

    const payload: Record<string, unknown> = { status, updated_at: now };
    if (data?.rawResponse !== undefined) payload.raw_response = data.rawResponse;
    if (data?.expiresAt !== undefined) payload.expires_at = data.expiresAt;
    if (data?.isCurrent !== undefined) payload.is_current = data.isCurrent;

    const { data: row, error } = await supabase
      .from('payment_charges')
      .update(payload)
      .eq('id', chargeId)
      .select()
      .single();
    if (error) throw AppError.internal(error.message);
    return mapCharge(row as Record<string, unknown>);
  }

  async listChargesByPaymentId(paymentId: string): Promise<PaymentChargeRecord[]> {
    if (hasDatabase()) {
      try {
        const { rows } = await query<Record<string, unknown>>(
          `SELECT * FROM payment_charges
           WHERE payment_id = $1
           ORDER BY created_at DESC`,
          [paymentId],
        );
        return rows.map((row) => mapCharge(row));
      } catch (err) {
        throw AppError.internal(err instanceof Error ? err.message : String(err));
      }
    }

    const supabase = getSupabase();
    if (!supabase) {
      return Array.from(charges.values())
        .filter((c) => c.paymentId === paymentId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    }

    const { data, error } = await supabase
      .from('payment_charges')
      .select('*')
      .eq('payment_id', paymentId)
      .order('created_at', { ascending: false });
    if (error) throw AppError.internal(error.message);
    return (data ?? []).map((row) => mapCharge(row as Record<string, unknown>));
  }

  async listPaymentsByRegistrationId(registrationId: string): Promise<PaymentRecord[]> {
    if (hasDatabase()) {
      try {
        const { rows } = await query<Record<string, unknown>>(
          `SELECT * FROM payments
           WHERE registration_id = $1
           ORDER BY created_at DESC`,
          [registrationId],
        );
        return rows.map((row) => mapPayment(row));
      } catch (err) {
        throw AppError.internal(err instanceof Error ? err.message : String(err));
      }
    }

    const supabase = getSupabase();
    if (!supabase) {
      return Array.from(payments.values())
        .filter((p) => p.registrationId === registrationId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    }

    const { data, error } = await supabase
      .from('payments')
      .select('*')
      .eq('registration_id', registrationId)
      .order('created_at', { ascending: false });
    if (error) throw AppError.internal(error.message);
    return (data ?? []).map((row) => mapPayment(row as Record<string, unknown>));
  }

  async createPaymentEvent(data: {
    paymentId?: string | null;
    providerId?: string | null;
    eventType: string;
    externalEventId?: string | null;
    payload: unknown;
    signatureValid?: boolean | null;
    processed?: boolean;
    processingError?: string | null;
    receivedAt?: string;
    processedAt?: string | null;
  }): Promise<PaymentEventRecord> {
    if (data.externalEventId) {
      const existing = await this.findPaymentEventByExternalId(data.externalEventId);
      if (existing) {
        throw AppError.conflict('Evento duplicado', 'DUPLICATE_EVENT', {
          eventId: existing.id,
        });
      }
    }

    const now = nowIso();
    const record: PaymentEventRecord = {
      id: randomUUID(),
      paymentId: data.paymentId ?? null,
      providerId: data.providerId ?? null,
      eventType: data.eventType,
      externalEventId: data.externalEventId ?? null,
      payload: data.payload,
      signatureValid: data.signatureValid ?? null,
      processed: data.processed ?? false,
      processingError: data.processingError ?? null,
      receivedAt: data.receivedAt ?? now,
      processedAt: data.processedAt ?? null,
    };

    if (hasDatabase()) {
      try {
        const row = await queryOne<Record<string, unknown>>(
          `INSERT INTO payment_events (
             id, payment_id, provider_id, event_type, external_event_id,
             payload, signature_valid, processed, processing_error,
             received_at, processed_at
           ) VALUES (
             $1, $2, $3, $4, $5,
             $6::jsonb, $7, $8, $9,
             $10, $11
           )
           RETURNING *`,
          [
            record.id,
            record.paymentId,
            record.providerId,
            record.eventType,
            record.externalEventId,
            JSON.stringify(record.payload ?? null),
            record.signatureValid,
            record.processed,
            record.processingError,
            record.receivedAt,
            record.processedAt,
          ],
        );
        if (!row) throw new Error('insert payment_events returned no row');
        return mapEvent(row);
      } catch (err) {
        if (pgErrorCode(err) === '23505') {
          throw AppError.conflict('Evento duplicado', 'DUPLICATE_EVENT');
        }
        throw AppError.internal(err instanceof Error ? err.message : String(err));
      }
    }

    const supabase = getSupabase();
    if (!supabase) {
      events.set(record.id, record);
      if (record.externalEventId) externalEventIndex.set(record.externalEventId, record.id);
      return record;
    }

    const { data: row, error } = await supabase
      .from('payment_events')
      .insert({
        id: record.id,
        payment_id: record.paymentId,
        provider_id: record.providerId,
        event_type: record.eventType,
        external_event_id: record.externalEventId,
        payload: record.payload,
        signature_valid: record.signatureValid,
        processed: record.processed,
        processing_error: record.processingError,
        received_at: record.receivedAt,
        processed_at: record.processedAt,
      })
      .select()
      .single();

    if (error) {
      if (error.code === '23505') {
        throw AppError.conflict('Evento duplicado', 'DUPLICATE_EVENT');
      }
      throw AppError.internal(error.message);
    }
    return mapEvent(row as Record<string, unknown>);
  }

  async findPaymentEventByExternalId(externalEventId: string): Promise<PaymentEventRecord | null> {
    if (hasDatabase()) {
      try {
        const row = await queryOne<Record<string, unknown>>(
          `SELECT * FROM payment_events WHERE external_event_id = $1 LIMIT 1`,
          [externalEventId],
        );
        return row ? mapEvent(row) : null;
      } catch (err) {
        throw AppError.internal(err instanceof Error ? err.message : String(err));
      }
    }

    const supabase = getSupabase();
    if (!supabase) {
      const id = externalEventIndex.get(externalEventId);
      return id ? (events.get(id) ?? null) : null;
    }

    const { data, error } = await supabase
      .from('payment_events')
      .select('*')
      .eq('external_event_id', externalEventId)
      .maybeSingle();
    if (error) throw AppError.internal(error.message);
    return data ? mapEvent(data as Record<string, unknown>) : null;
  }

  async findPaymentEventById(id: string): Promise<PaymentEventRecord | null> {
    if (hasDatabase()) {
      try {
        const row = await queryOne<Record<string, unknown>>(
          `SELECT * FROM payment_events WHERE id = $1 LIMIT 1`,
          [id],
        );
        return row ? mapEvent(row) : null;
      } catch (err) {
        throw AppError.internal(err instanceof Error ? err.message : String(err));
      }
    }

    const supabase = getSupabase();
    if (!supabase) return events.get(id) ?? null;

    const { data, error } = await supabase.from('payment_events').select('*').eq('id', id).maybeSingle();
    if (error) throw AppError.internal(error.message);
    return data ? mapEvent(data as Record<string, unknown>) : null;
  }

  async listPaymentEvents(limit = 50): Promise<PaymentEventRecord[]> {
    if (hasDatabase()) {
      try {
        const { rows } = await query<Record<string, unknown>>(
          `SELECT * FROM payment_events
           ORDER BY received_at DESC
           LIMIT $1`,
          [limit],
        );
        return rows.map((row) => mapEvent(row));
      } catch (err) {
        throw AppError.internal(err instanceof Error ? err.message : String(err));
      }
    }

    const supabase = getSupabase();
    if (!supabase) {
      return Array.from(events.values())
        .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt))
        .slice(0, limit);
    }

    const { data, error } = await supabase
      .from('payment_events')
      .select('*')
      .order('received_at', { ascending: false })
      .limit(limit);
    if (error) throw AppError.internal(error.message);
    return (data ?? []).map((row) => mapEvent(row as Record<string, unknown>));
  }

  async markPaymentEventProcessed(eventId: string): Promise<void> {
    const now = nowIso();

    if (hasDatabase()) {
      try {
        await query(
          `UPDATE payment_events
           SET processed = true, processed_at = $2, processing_error = NULL
           WHERE id = $1`,
          [eventId, now],
        );
        return;
      } catch (err) {
        throw AppError.internal(err instanceof Error ? err.message : String(err));
      }
    }

    const supabase = getSupabase();
    if (!supabase) {
      const existing = events.get(eventId);
      if (existing) {
        events.set(eventId, {
          ...existing,
          processed: true,
          processedAt: now,
          processingError: null,
        });
      }
      return;
    }

    const { error } = await supabase
      .from('payment_events')
      .update({ processed: true, processed_at: now, processing_error: null })
      .eq('id', eventId);
    if (error) throw AppError.internal(error.message);
  }

  async markPaymentEventFailed(eventId: string, errorMessage: string): Promise<void> {
    const now = nowIso();

    if (hasDatabase()) {
      try {
        await query(
          `UPDATE payment_events
           SET processed = false, processing_error = $2, processed_at = $3
           WHERE id = $1`,
          [eventId, errorMessage, now],
        );
        return;
      } catch (err) {
        throw AppError.internal(err instanceof Error ? err.message : String(err));
      }
    }

    const supabase = getSupabase();
    if (!supabase) {
      const existing = events.get(eventId);
      if (existing) {
        events.set(eventId, {
          ...existing,
          processed: false,
          processingError: errorMessage,
          processedAt: now,
        });
      }
      return;
    }

    const { error } = await supabase
      .from('payment_events')
      .update({
        processed: false,
        processing_error: errorMessage,
        processed_at: now,
      })
      .eq('id', eventId);
    if (error) throw AppError.internal(error.message);
  }

  async updateRegistrationStatus(
    registrationId: string,
    status: RegistrationStatus,
  ): Promise<RegistrationRecord> {
    const now = nowIso();

    if (hasDatabase()) {
      try {
        const row = await queryOne<Record<string, unknown>>(
          `UPDATE registrations
           SET status = $2, updated_at = $3
           WHERE id = $1
           RETURNING *`,
          [registrationId, status, now],
        );
        if (!row) throw AppError.notFound('Inscrição não encontrada');
        return mapRegistration(row);
      } catch (err) {
        if (err instanceof AppError) throw err;
        throw AppError.internal(err instanceof Error ? err.message : String(err));
      }
    }

    const supabase = getSupabase();
    if (!supabase) {
      const existing = registrations.get(registrationId);
      if (!existing) throw AppError.notFound('Inscrição não encontrada');
      const updated = { ...existing, status, updatedAt: now };
      registrations.set(registrationId, updated);
      return updated;
    }

    const { data, error } = await supabase
      .from('registrations')
      .update({ status, updated_at: now })
      .eq('id', registrationId)
      .select()
      .single();
    if (error) throw AppError.internal(error.message);
    return mapRegistration(data as Record<string, unknown>);
  }

  /** Atualiza preço/cupom de inscrição pendente (ex.: reuso sem/com cupom). */
  async updateRegistrationPricing(
    registrationId: string,
    input: { totalPrice: number; couponId: string | null },
  ): Promise<RegistrationRecord> {
    const now = nowIso();

    if (hasDatabase()) {
      try {
        const row = await queryOne<Record<string, unknown>>(
          `UPDATE registrations
           SET total_price = $2, coupon_id = $3, updated_at = $4
           WHERE id = $1
           RETURNING *`,
          [registrationId, input.totalPrice, input.couponId, now],
        );
        if (!row) throw AppError.notFound('Inscrição não encontrada');
        return mapRegistration(row);
      } catch (err) {
        if (err instanceof AppError) throw err;
        throw AppError.internal(err instanceof Error ? err.message : String(err));
      }
    }

    const supabase = getSupabase();
    if (!supabase) {
      const existing = registrations.get(registrationId);
      if (!existing) throw AppError.notFound('Inscrição não encontrada');
      const updated = {
        ...existing,
        totalPrice: input.totalPrice,
        couponId: input.couponId,
        updatedAt: now,
      };
      registrations.set(registrationId, updated);
      return updated;
    }

    const { data, error } = await supabase
      .from('registrations')
      .update({
        total_price: input.totalPrice,
        coupon_id: input.couponId,
        updated_at: now,
      })
      .eq('id', registrationId)
      .select('*')
      .single();
    if (error) throw AppError.internal(error.message);
    return mapRegistration(data as Record<string, unknown>);
  }

  async confirmRegistration(registrationId: string): Promise<RegistrationRecord> {
    // Financeiro: liquidação → paid (não confirmed).
    return this.updateRegistrationStatus(registrationId, 'paid');
  }

  async linkActiveReservationPayment(
    registrationId: string,
    paymentId: string,
  ): Promise<ReservationRecord | null> {
    const now = nowIso();

    if (hasDatabase()) {
      try {
        const row = await queryOne<Record<string, unknown>>(
          `UPDATE registration_reservations
           SET payment_id = $2, updated_at = $3
           WHERE registration_id = $1 AND status::text = 'active'
           RETURNING *`,
          [registrationId, paymentId, now],
        );
        return row ? mapReservation(row) : null;
      } catch (err) {
        logger.warn('Falha ao vincular reservation', {
          message: err instanceof Error ? err.message : String(err),
        });
        return null;
      }
    }

    const supabase = getSupabase();

    if (!supabase) {
      for (const [id, r] of reservations) {
        if (r.registrationId === registrationId && r.status === 'active') {
          const updated = { ...r, paymentId, updatedAt: now };
          reservations.set(id, updated);
          return updated;
        }
      }
      const reg = registrations.get(registrationId);
      if (reg?.reservationId) {
        const r = reservations.get(reg.reservationId);
        if (r && r.status === 'active') {
          const updated = { ...r, paymentId, updatedAt: now };
          reservations.set(r.id, updated);
          return updated;
        }
      }
      return null;
    }

    const { data, error } = await supabase
      .from('registration_reservations')
      .update({ payment_id: paymentId, updated_at: now })
      .eq('registration_id', registrationId)
      .eq('status', 'active')
      .select()
      .maybeSingle();

    if (error) {
      logger.warn('Falha ao vincular reservation', { message: error.message });
      return null;
    }
    if (!data) return null;

    return mapReservation(data as Record<string, unknown>);
  }

  async confirmReservation(
    paymentId: string,
    registrationId: string,
  ): Promise<ReservationRecord | null> {
    const now = nowIso();

    if (hasDatabase()) {
      try {
        const row = await queryOne<Record<string, unknown>>(
          `UPDATE registration_reservations
           SET status = 'confirmed',
               payment_id = $2,
               confirmed_at = $3,
               updated_at = $3
           WHERE registration_id = $1
             AND (payment_id = $2 OR status::text = 'active')
           RETURNING *`,
          [registrationId, paymentId, now],
        );
        return row ? mapReservation(row) : null;
      } catch (err) {
        throw AppError.internal(err instanceof Error ? err.message : String(err));
      }
    }

    const supabase = getSupabase();

    if (!supabase) {
      for (const [id, r] of reservations) {
        if (
          r.registrationId === registrationId &&
          (r.paymentId === paymentId || r.status === 'active')
        ) {
          const updated: ReservationRecord = {
            ...r,
            paymentId,
            status: 'confirmed',
            confirmedAt: now,
            updatedAt: now,
          };
          reservations.set(id, updated);
          return updated;
        }
      }
      return null;
    }

    const { data, error } = await supabase
      .from('registration_reservations')
      .update({
        status: 'confirmed',
        payment_id: paymentId,
        confirmed_at: now,
        updated_at: now,
      })
      .eq('registration_id', registrationId)
      .or(`payment_id.eq.${paymentId},status.eq.active`)
      .select()
      .maybeSingle();

    if (error) throw AppError.internal(error.message);
    if (!data) return null;

    return mapReservation(data as Record<string, unknown>);
  }

  async expireReservation(
    paymentId: string,
    registrationId: string,
  ): Promise<ReservationRecord | null> {
    const now = nowIso();

    if (hasDatabase()) {
      try {
        const row = await queryOne<Record<string, unknown>>(
          `UPDATE registration_reservations
           SET status = 'released', released_at = $2, updated_at = $2
           WHERE payment_id = $1 AND status::text = 'active'
           RETURNING *`,
          [paymentId, now],
        );
        return row ? mapReservation(row) : null;
      } catch (err) {
        throw AppError.internal(err instanceof Error ? err.message : String(err));
      }
    }

    const supabase = getSupabase();

    if (!supabase) {
      for (const [id, r] of reservations) {
        if (r.paymentId === paymentId || r.registrationId === registrationId) {
          if (r.status === 'active') {
            const updated: ReservationRecord = {
              ...r,
              status: 'released',
              releasedAt: now,
              updatedAt: now,
            };
            reservations.set(id, updated);
            return updated;
          }
        }
      }
      return null;
    }

    const { data, error } = await supabase
      .from('registration_reservations')
      .update({
        status: 'released',
        released_at: now,
        updated_at: now,
      })
      .eq('payment_id', paymentId)
      .eq('status', 'active')
      .select()
      .maybeSingle();

    if (error) throw AppError.internal(error.message);
    if (!data) return null;

    return mapReservation(data as Record<string, unknown>);
  }

  /**
   * Confirma pagamento liquidado de forma sequencial atômica o quanto possível.
   * (RPC dedicada pode ser adicionada depois sem alterar o contrato desta API.)
   */
  async confirmPaidAtomically(input: {
    paymentId: string;
    chargeId: string;
    registrationId: string;
    endToEndId: string;
    paidAt: string;
    eventId: string;
    chargeRawResponse?: Record<string, unknown>;
  }): Promise<void> {
    await this.updatePaymentStatus(input.paymentId, 'paid', {
      endToEndId: input.endToEndId,
      paidAt: input.paidAt,
    });
    await this.updateChargeStatus(input.chargeId, 'paid', {
      rawResponse: input.chargeRawResponse ?? null,
    });
    await this.confirmRegistration(input.registrationId);
    await this.confirmReservation(input.paymentId, input.registrationId);
    await this.markPaymentEventProcessed(input.eventId);

    // Outras cobranças ACTIVE/PENDING da MESMA inscrição → cancelamento local (histórico preservado).
    // Sem chamada Sicredi: não há endpoint de remoção implementado no projeto.
    const siblings = await this.cancelSiblingOpenPayments({
      registrationId: input.registrationId,
      exceptPaymentId: input.paymentId,
    });
    if (siblings.cancelledPaymentIds.length > 0) {
      logger.info('Cobranças irmãs canceladas localmente após paid', {
        registrationId: input.registrationId,
        paidPaymentId: input.paymentId,
        cancelledPaymentIds: siblings.cancelledPaymentIds,
        operation: 'cancel_sibling_open_payments',
      });
    }
  }

  async listPayments(limit = 50): Promise<PaymentRecord[]> {
    if (hasDatabase()) {
      try {
        const { rows } = await query<Record<string, unknown>>(
          `SELECT * FROM payments ORDER BY created_at DESC LIMIT $1`,
          [limit],
        );
        return rows.map((row) => mapPayment(row));
      } catch (err) {
        throw AppError.internal(err instanceof Error ? err.message : String(err));
      }
    }

    const supabase = getSupabase();
    if (!supabase) {
      return Array.from(payments.values())
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, limit);
    }

    const { data, error } = await supabase
      .from('payments')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(limit);
    if (error) throw AppError.internal(error.message);
    return (data ?? []).map((row) => mapPayment(row as Record<string, unknown>));
  }

  /**
   * Pagamentos Sicredi elegíveis à conciliação por polling:
   * pending/active, com txid, provider sicredi ativo.
   */
  async listReconcilableSicrediPayments(limit = 50): Promise<PaymentRecord[]> {
    const sicredi = await this.findProviderByCode('sicredi');
    if (!sicredi) return [];

    if (hasDatabase()) {
      try {
        const { rows } = await query<Record<string, unknown>>(
          `SELECT * FROM payments
           WHERE provider_id = $1
             AND status::text = ANY($2::text[])
             AND txid IS NOT NULL
           ORDER BY created_at ASC
           LIMIT $3`,
          [sicredi.id, ['pending', 'active'], limit],
        );
        return rows
          .map((row) => mapPayment(row))
          .filter((p) => typeof p.txid === 'string' && p.txid.trim().length > 0);
      } catch (err) {
        throw AppError.internal(err instanceof Error ? err.message : String(err));
      }
    }

    const supabase = getSupabase();
    if (!supabase) {
      return Array.from(payments.values())
        .filter(
          (p) =>
            p.providerId === sicredi.id &&
            (p.status === 'pending' || p.status === 'active') &&
            typeof p.txid === 'string' &&
            p.txid.trim().length > 0,
        )
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        .slice(0, limit);
    }

    const { data, error } = await supabase
      .from('payments')
      .select('*')
      .eq('provider_id', sicredi.id)
      .in('status', ['pending', 'active'])
      .not('txid', 'is', null)
      .order('created_at', { ascending: true })
      .limit(limit);

    if (error) throw AppError.internal(error.message);

    return (data ?? [])
      .map((row) => mapPayment(row as Record<string, unknown>))
      .filter((p) => typeof p.txid === 'string' && p.txid.trim().length > 0);
  }

  async findExpiredActivePayments(reference = new Date()): Promise<PaymentRecord[]> {
    const iso = reference.toISOString();

    if (hasDatabase()) {
      try {
        const { rows } = await query<Record<string, unknown>>(
          `SELECT * FROM payments
           WHERE status::text = ANY($1::text[])
             AND expires_at IS NOT NULL
             AND expires_at <= $2::timestamptz`,
          [['pending', 'active'], iso],
        );
        return rows.map((row) => mapPayment(row));
      } catch (err) {
        throw AppError.internal(err instanceof Error ? err.message : String(err));
      }
    }

    const supabase = getSupabase();
    if (!supabase) {
      return Array.from(payments.values()).filter(
        (p) =>
          (p.status === 'pending' || p.status === 'active') &&
          p.expiresAt != null &&
          p.expiresAt <= iso,
      );
    }

    const { data, error } = await supabase
      .from('payments')
      .select('*')
      .in('status', ['pending', 'active'])
      .lte('expires_at', iso);
    if (error) throw AppError.internal(error.message);
    return (data ?? []).map((row) => mapPayment(row as Record<string, unknown>));
  }

  /**
   * Cobranças elegíveis à expiração local:
   * status active/pending, expires_at preenchido e vencido, payment ainda não paid.
   */
  async findExpiredEligibleCharges(
    limit = 50,
    reference = new Date(),
  ): Promise<Array<{ charge: PaymentChargeRecord; payment: PaymentRecord }>> {
    const iso = reference.toISOString();

    if (hasDatabase()) {
      try {
        const { rows } = await query<Record<string, unknown>>(
          `SELECT * FROM payment_charges
           WHERE status::text = ANY($1::text[])
             AND expires_at IS NOT NULL
             AND expires_at <= $2::timestamptz
           ORDER BY expires_at ASC
           LIMIT $3`,
          [['pending', 'active'], iso, Math.max(limit * 3, limit)],
        );
        const out: Array<{ charge: PaymentChargeRecord; payment: PaymentRecord }> = [];
        for (const row of rows) {
          const charge = mapCharge(row);
          const payment = await this.findPaymentById(charge.paymentId);
          if (!payment || payment.status === 'paid') continue;
          out.push({ charge, payment });
          if (out.length >= limit) break;
        }
        return out;
      } catch (err) {
        throw AppError.internal(err instanceof Error ? err.message : String(err));
      }
    }

    const supabase = getSupabase();

    if (!supabase) {
      const pairs: Array<{ charge: PaymentChargeRecord; payment: PaymentRecord }> = [];
      for (const charge of charges.values()) {
        if (charge.status !== 'pending' && charge.status !== 'active') continue;
        if (!charge.expiresAt || charge.expiresAt > iso) continue;
        const payment = payments.get(charge.paymentId);
        if (!payment) continue;
        if (payment.status === 'paid') continue;
        pairs.push({ charge, payment });
      }
      return pairs
        .sort((a, b) => (a.charge.expiresAt ?? '').localeCompare(b.charge.expiresAt ?? ''))
        .slice(0, limit);
    }

    const { data, error } = await supabase
      .from('payment_charges')
      .select('*')
      .in('status', ['pending', 'active'])
      .not('expires_at', 'is', null)
      .lte('expires_at', iso)
      .order('expires_at', { ascending: true })
      .limit(Math.max(limit * 3, limit));

    if (error) throw AppError.internal(error.message);

    const out: Array<{ charge: PaymentChargeRecord; payment: PaymentRecord }> = [];
    for (const row of data ?? []) {
      const charge = mapCharge(row as Record<string, unknown>);
      const payment = await this.findPaymentById(charge.paymentId);
      if (!payment || payment.status === 'paid') continue;
      out.push({ charge, payment });
      if (out.length >= limit) break;
    }
    return out;
  }

  async expirePaymentBundle(payment: PaymentRecord): Promise<void> {
    const charge = await this.findCurrentChargeByPaymentId(payment.id);
    if (payment.status !== 'paid' && payment.status !== 'expired') {
      await this.updatePaymentStatus(payment.id, 'expired');
    }
    if (charge && charge.status !== 'paid' && charge.status !== 'expired') {
      await this.updateChargeStatus(charge.id, 'expired', { isCurrent: false });
    } else if (charge && charge.status === 'expired' && charge.isCurrent) {
      await this.updateChargeStatus(charge.id, 'expired', { isCurrent: false });
    }
    if (payment.registrationId) {
      const registration = await this.findRegistrationById(payment.registrationId);
      if (registration?.status === 'pending_payment') {
        await this.expireReservation(payment.id, payment.registrationId);
        await this.updateRegistrationStatus(payment.registrationId, expireRegistrationMode);
      }
    }
  }

  getExpireRegistrationMode(): ExpireRegistrationMode {
    return expireRegistrationMode;
  }

  async findProviderById(providerId: string): Promise<PaymentProviderRecord | null> {
    if (hasDatabase()) {
      try {
        const row = await queryOne<Record<string, unknown>>(
          `SELECT * FROM payment_providers WHERE id = $1 LIMIT 1`,
          [providerId],
        );
        return row ? mapProvider(row) : null;
      } catch (err) {
        throw AppError.internal(err instanceof Error ? err.message : String(err));
      }
    }

    const supabase = getSupabase();
    if (!supabase) return providers.get(providerId) ?? null;
    const { data, error } = await supabase
      .from('payment_providers')
      .select('*')
      .eq('id', providerId)
      .maybeSingle();
    if (error) throw AppError.internal(error.message);
    if (!data) return null;
    return mapProvider(data as Record<string, unknown>);
  }

  async findAthleteById(athleteId: string): Promise<AthleteRecord | null> {
    if (hasDatabase()) {
      try {
        const row = await queryOne<Record<string, unknown>>(
          `SELECT id, full_name, cpf, email, phone, birth_date, gender, shirt_size,
                  emergency_name, emergency_phone, medical_restrictions
           FROM athletes WHERE id = $1 LIMIT 1`,
          [athleteId],
        );
        return row ? mapAthleteRow(row) : null;
      } catch (err) {
        throw AppError.internal(err instanceof Error ? err.message : String(err));
      }
    }

    const supabase = getSupabase();
    if (!supabase) return athletes.get(athleteId) ?? null;
    const { data, error } = await supabase
      .from('athletes')
      .select(
        'id, full_name, cpf, email, phone, birth_date, gender, shirt_size, emergency_name, emergency_phone, medical_restrictions',
      )
      .eq('id', athleteId)
      .maybeSingle();
    if (error) throw AppError.internal(error.message);
    if (!data) return null;
    return mapAthleteRow(data as Record<string, unknown>);
  }

  async findAthleteByCpf(cpfDigits: string): Promise<AthleteRecord | null> {
    const digits = cpfDigits.replace(/\D/g, '');

    if (hasDatabase()) {
      try {
        const row = await queryOne<Record<string, unknown>>(
          `SELECT id, full_name, cpf, email, phone, birth_date, gender, shirt_size,
                  emergency_name, emergency_phone, medical_restrictions
           FROM athletes WHERE cpf = $1 LIMIT 1`,
          [digits],
        );
        return row ? mapAthleteRow(row) : null;
      } catch (err) {
        throw AppError.internal(err instanceof Error ? err.message : String(err));
      }
    }

    const supabase = getSupabase();
    if (!supabase) {
      for (const a of athletes.values()) {
        if (a.cpf.replace(/\D/g, '') === digits) return a;
      }
      return null;
    }
    const { data, error } = await supabase
      .from('athletes')
      .select(
        'id, full_name, cpf, email, phone, birth_date, gender, shirt_size, emergency_name, emergency_phone, medical_restrictions',
      )
      .eq('cpf', digits)
      .maybeSingle();
    if (error) throw AppError.internal(error.message);
    if (!data) return null;
    return mapAthleteRow(data as Record<string, unknown>);
  }

  /**
   * Inscrições do mesmo evento+categoria ligadas a qualquer CPF informado,
   * nos status que bloqueiam nova inscrição (draft/pending_payment/paid/confirmed).
   */
  async findBlockingRegistrationsForAthletes(input: {
    eventId: string;
    categoryId: string;
    athleteCpfs: string[];
    blockingStatuses?: RegistrationStatus[];
  }): Promise<RegistrationRecord[]> {
    const cpfs = [
      ...new Set(input.athleteCpfs.map((c) => c.replace(/\D/g, '')).filter((c) => c.length > 0)),
    ];
    if (cpfs.length === 0) return [];

    const statuses: RegistrationStatus[] = input.blockingStatuses ?? [
      'draft',
      'pending_payment',
      'paid',
      'confirmed',
    ];

    if (hasDatabase()) {
      try {
        const { rows: athleteRows } = await query<Record<string, unknown>>(
          `SELECT id, cpf FROM athletes WHERE cpf = ANY($1::text[])`,
          [cpfs],
        );
        const athleteIds = athleteRows.map((r) => String(r.id));
        if (athleteIds.length === 0) return [];

        const { rows: linkRows } = await query<Record<string, unknown>>(
          `SELECT registration_id FROM registration_athletes
           WHERE athlete_id = ANY($1::uuid[])`,
          [athleteIds],
        );
        const regIds = [
          ...new Set(linkRows.map((r) => String(r.registration_id))),
        ];
        if (regIds.length === 0) return [];

        const { rows: regRows } = await query<Record<string, unknown>>(
          `SELECT * FROM registrations
           WHERE id = ANY($1::uuid[])
             AND event_id = $2
             AND category_id = $3
             AND status::text = ANY($4::text[])`,
          [regIds, input.eventId, input.categoryId, statuses],
        );
        return regRows
          .map((row) => mapRegistration(row))
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      } catch (err) {
        throw AppError.internal(err instanceof Error ? err.message : String(err));
      }
    }

    const supabase = getSupabase();
    if (!supabase) {
      const athleteIds = new Set<string>();
      for (const a of athletes.values()) {
        if (cpfs.includes(a.cpf.replace(/\D/g, ''))) athleteIds.add(a.id);
      }
      if (athleteIds.size === 0) return [];
      const regIds = new Set<string>();
      for (const link of registrationAthletes.values()) {
        if (athleteIds.has(link.athleteId)) regIds.add(link.registrationId);
      }
      return Array.from(registrations.values())
        .filter(
          (r) =>
            regIds.has(r.id) &&
            r.eventId === input.eventId &&
            r.categoryId === input.categoryId &&
            statuses.includes(r.status),
        )
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    }

    const { data: athleteRows, error: athErr } = await supabase
      .from('athletes')
      .select('id, cpf')
      .in('cpf', cpfs);
    if (athErr) throw AppError.internal(athErr.message);
    const athleteIds = (athleteRows ?? []).map((r) => String((r as { id: string }).id));
    if (athleteIds.length === 0) return [];

    const { data: linkRows, error: linkErr } = await supabase
      .from('registration_athletes')
      .select('registration_id')
      .in('athlete_id', athleteIds);
    if (linkErr) throw AppError.internal(linkErr.message);
    const regIds = [
      ...new Set((linkRows ?? []).map((r) => String((r as { registration_id: string }).registration_id))),
    ];
    if (regIds.length === 0) return [];

    const { data: regRows, error: regErr } = await supabase
      .from('registrations')
      .select('*')
      .in('id', regIds)
      .eq('event_id', input.eventId)
      .eq('category_id', input.categoryId)
      .in('status', statuses);
    if (regErr) throw AppError.internal(regErr.message);

    return (regRows ?? [])
      .map((row) => mapRegistration(row as Record<string, unknown>))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  /**
   * Cancela localmente payments/charges abertos da inscrição, exceto o payment pago.
   * Não altera status da registration (já deve estar paid). Não chama Sicredi.
   */
  async cancelSiblingOpenPayments(input: {
    registrationId: string;
    exceptPaymentId: string;
  }): Promise<{ cancelledPaymentIds: string[] }> {
    const list = await this.listPaymentsByRegistrationId(input.registrationId);
    const cancelledPaymentIds: string[] = [];
    for (const payment of list) {
      if (payment.id === input.exceptPaymentId) continue;
      if (payment.status === 'paid' || payment.status === 'cancelled' || payment.status === 'refunded') {
        continue;
      }
      if (payment.status !== 'active' && payment.status !== 'pending') continue;

      const charge =
        (await this.findCurrentChargeByPaymentId(payment.id)) ??
        (await this.listChargesByPaymentId(payment.id)).find(
          (c) => c.status === 'active' || c.status === 'pending',
        );
      await this.updatePaymentStatus(payment.id, 'cancelled');
      if (charge && charge.status !== 'paid' && charge.status !== 'cancelled') {
        await this.updateChargeStatus(charge.id, 'cancelled', { isCurrent: false });
      }
      cancelledPaymentIds.push(payment.id);
    }
    return { cancelledPaymentIds };
  }

  async createAthlete(input: {
    fullName: string;
    cpf: string;
    email: string;
    phone: string;
    birthDate: string;
    gender: string;
    shirtSize?: string | null;
    emergencyName?: string | null;
    emergencyPhone?: string | null;
    medicalNotes?: string | null;
  }): Promise<AthleteRecord> {
    const gender = String(input.gender ?? '').trim();
    if (!gender) {
      throw AppError.badRequest('Informe o gênero do atleta.', 'VALIDATION_ERROR');
    }
    const email = String(input.email ?? '').trim();
    if (!email) {
      throw AppError.badRequest(
        'Informe um e-mail válido para o atleta.',
        'VALIDATION_ERROR',
      );
    }
    const phone = String(input.phone ?? '').trim();
    if (!phone) {
      throw AppError.badRequest('Informe o telefone do atleta.', 'VALIDATION_ERROR');
    }
    const birthDate = String(input.birthDate ?? '').trim();
    if (!birthDate) {
      throw AppError.badRequest(
        'Informe a data de nascimento do atleta.',
        'VALIDATION_ERROR',
      );
    }

    const record: AthleteRecord = {
      id: randomUUID(),
      fullName: input.fullName.trim(),
      cpf: input.cpf.replace(/\D/g, ''),
      email,
      phone,
      birthDate,
      gender,
      shirtSize: input.shirtSize?.trim() || null,
      emergencyName: input.emergencyName?.trim() || null,
      emergencyPhone: input.emergencyPhone?.trim() || null,
      medicalRestrictions: input.medicalNotes?.trim() || null,
    };

    if (hasDatabase()) {
      try {
        const row = await queryOne<Record<string, unknown>>(
          `INSERT INTO athletes (
             id, full_name, cpf, email, phone, birth_date, gender,
             shirt_size, emergency_name, emergency_phone, medical_restrictions,
             is_public_profile, consent_image, consent_lgpd, consent_whatsapp, consent_email
           ) VALUES (
             $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,false,true,true,true,true
           ) RETURNING id, full_name, cpf, email, phone, birth_date, gender,
                      shirt_size, emergency_name, emergency_phone, medical_restrictions`,
          [
            record.id,
            record.fullName,
            record.cpf,
            record.email,
            record.phone,
            record.birthDate,
            record.gender,
            record.shirtSize,
            record.emergencyName,
            record.emergencyPhone,
            record.medicalRestrictions,
          ],
        );
        if (!row) throw new Error('insert athletes returned no row');
        return mapAthleteRow(row);
      } catch (err) {
        throw AppError.internal(err instanceof Error ? err.message : String(err));
      }
    }

    if (hasDatabase()) {
      try {
        const insert: Record<string, unknown> = {
          id: record.id,
          full_name: record.fullName,
          cpf: record.cpf,
          email: record.email,
          phone: record.phone,
          birth_date: record.birthDate,
          gender: record.gender,
          is_public_profile: false,
          consent_image: true,
          consent_lgpd: true,
          consent_whatsapp: true,
          consent_email: true,
        };
        if (record.shirtSize) insert.shirt_size = record.shirtSize;
        if (record.emergencyName) insert.emergency_name = record.emergencyName;
        if (record.emergencyPhone) insert.emergency_phone = record.emergencyPhone;
        if (record.medicalRestrictions) {
          insert.medical_restrictions = record.medicalRestrictions;
        }

        const cols = Object.keys(insert);
        const placeholders = cols.map((_, i) => `$${i + 1}`);
        const row = await queryOne<Record<string, unknown>>(
          `INSERT INTO athletes (${cols.join(', ')})
           VALUES (${placeholders.join(', ')})
           RETURNING id, full_name, cpf, email, phone, birth_date, gender, shirt_size,
                     emergency_name, emergency_phone, medical_restrictions`,
          cols.map((c) => insert[c]),
        );
        if (!row) throw new Error('insert athletes returned no row');
        return mapAthleteRow(row);
      } catch (err) {
        throw AppError.internal(err instanceof Error ? err.message : String(err));
      }
    }

    const supabase = getSupabase();
    if (!supabase) {
      athletes.set(record.id, record);
      return record;
    }

    // Sempre envia colunas NOT NULL sem default (email/phone/birth_date/gender/…).
    const insert: Record<string, unknown> = {
      id: record.id,
      full_name: record.fullName,
      cpf: record.cpf,
      email: record.email,
      phone: record.phone,
      birth_date: record.birthDate,
      gender: record.gender,
      is_public_profile: false,
      consent_image: true,
      consent_lgpd: true,
      consent_whatsapp: true,
      consent_email: true,
    };
    if (record.shirtSize) insert.shirt_size = record.shirtSize;
    if (record.emergencyName) insert.emergency_name = record.emergencyName;
    if (record.emergencyPhone) insert.emergency_phone = record.emergencyPhone;
    if (record.medicalRestrictions) insert.medical_restrictions = record.medicalRestrictions;

    const { data, error } = await supabase
      .from('athletes')
      .insert(insert)
      .select(
        'id, full_name, cpf, email, phone, birth_date, gender, shirt_size, emergency_name, emergency_phone, medical_restrictions',
      )
      .single();
    if (error) throw AppError.internal(error.message);
    return mapAthleteRow(data as Record<string, unknown>);
  }

  async updateAthlete(
    athleteId: string,
    input: {
      fullName?: string;
      email?: string | null;
      phone?: string | null;
      birthDate?: string | null;
      gender?: string | null;
      shirtSize?: string | null;
      emergencyName?: string | null;
      emergencyPhone?: string | null;
      medicalNotes?: string | null;
    },
  ): Promise<AthleteRecord> {
    const existing = await this.findAthleteById(athleteId);
    if (!existing) throw AppError.notFound('Atleta não encontrado');

    const next: AthleteRecord = {
      ...existing,
      fullName: input.fullName?.trim() || existing.fullName,
      email: input.email !== undefined ? input.email?.trim() || null : existing.email,
      phone: input.phone !== undefined ? input.phone?.trim() || null : existing.phone,
      birthDate:
        input.birthDate !== undefined ? input.birthDate?.trim() || null : existing.birthDate,
      gender: input.gender !== undefined ? input.gender?.trim() || null : existing.gender,
      shirtSize:
        input.shirtSize !== undefined ? input.shirtSize?.trim() || null : existing.shirtSize,
      emergencyName:
        input.emergencyName !== undefined
          ? input.emergencyName?.trim() || null
          : existing.emergencyName,
      emergencyPhone:
        input.emergencyPhone !== undefined
          ? input.emergencyPhone?.trim() || null
          : existing.emergencyPhone,
      medicalRestrictions:
        input.medicalNotes !== undefined
          ? input.medicalNotes?.trim() || null
          : existing.medicalRestrictions,
    };

    if (hasDatabase()) {
      try {
        const row = await queryOne<Record<string, unknown>>(
          `UPDATE athletes SET
             full_name = $2, email = $3, phone = $4, birth_date = $5, gender = $6,
             shirt_size = $7, emergency_name = $8, emergency_phone = $9,
             medical_restrictions = $10
           WHERE id = $1
           RETURNING id, full_name, cpf, email, phone, birth_date, gender,
                     shirt_size, emergency_name, emergency_phone, medical_restrictions`,
          [
            athleteId,
            next.fullName,
            next.email,
            next.phone,
            next.birthDate,
            next.gender,
            next.shirtSize,
            next.emergencyName,
            next.emergencyPhone,
            next.medicalRestrictions,
          ],
        );
        if (!row) throw AppError.notFound('Atleta não encontrado');
        return mapAthleteRow(row);
      } catch (err) {
        if (err instanceof AppError) throw err;
        throw AppError.internal(err instanceof Error ? err.message : String(err));
      }
    }

    if (hasDatabase()) {
      try {
        const row = await queryOne<Record<string, unknown>>(
          `UPDATE athletes SET
             full_name = $2, email = $3, phone = $4, birth_date = $5, gender = $6,
             shirt_size = $7, emergency_name = $8, emergency_phone = $9,
             medical_restrictions = $10
           WHERE id = $1
           RETURNING id, full_name, cpf, email, phone, birth_date, gender, shirt_size,
                     emergency_name, emergency_phone, medical_restrictions`,
          [
            athleteId,
            next.fullName,
            next.email,
            next.phone,
            next.birthDate,
            next.gender,
            next.shirtSize,
            next.emergencyName,
            next.emergencyPhone,
            next.medicalRestrictions,
          ],
        );
        if (!row) throw AppError.notFound('Atleta não encontrado');
        return mapAthleteRow(row);
      } catch (err) {
        if (err instanceof AppError) throw err;
        throw AppError.internal(err instanceof Error ? err.message : String(err));
      }
    }

    const supabase = getSupabase();
    if (!supabase) {
      athletes.set(next.id, next);
      return next;
    }

    const { data, error } = await supabase
      .from('athletes')
      .update({
        full_name: next.fullName,
        email: next.email,
        phone: next.phone,
        birth_date: next.birthDate,
        gender: next.gender,
        shirt_size: next.shirtSize,
        emergency_name: next.emergencyName,
        emergency_phone: next.emergencyPhone,
        medical_restrictions: next.medicalRestrictions,
      })
      .eq('id', athleteId)
      .select(
        'id, full_name, cpf, email, phone, birth_date, gender, shirt_size, emergency_name, emergency_phone, medical_restrictions',
      )
      .single();
    if (error) throw AppError.internal(error.message);
    return mapAthleteRow(data as Record<string, unknown>);
  }

  async createGuardian(input: {
    athleteId: string;
    fullName: string;
    cpf: string;
    phone: string;
    email?: string | null;
    relationship?: string;
  }): Promise<GuardianRecord> {
    const record: GuardianRecord = {
      id: randomUUID(),
      athleteId: input.athleteId,
      fullName: input.fullName.trim(),
      cpf: input.cpf.replace(/\D/g, ''),
      phone: input.phone.trim(),
      email: input.email?.trim() || null,
      relationship: (input.relationship ?? 'responsável').trim() || 'responsável',
    };

    if (hasDatabase()) {
      try {
        const row = await queryOne<Record<string, unknown>>(
          `INSERT INTO guardians
             (id, athlete_id, full_name, cpf, phone, email, relationship, accepted_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
           RETURNING id, athlete_id, full_name, cpf, phone, email, relationship`,
          [
            record.id,
            record.athleteId,
            record.fullName,
            record.cpf,
            record.phone,
            record.email,
            record.relationship,
            nowIso(),
          ],
        );
        if (!row) throw new Error('insert guardians returned no row');
        return mapGuardian(row);
      } catch (err) {
        throw AppError.internal(err instanceof Error ? err.message : String(err));
      }
    }

    const supabase = getSupabase();
    if (!supabase) {
      guardians.set(record.id, record);
      return record;
    }
    const { data, error } = await supabase
      .from('guardians')
      .insert({
        id: record.id,
        athlete_id: record.athleteId,
        full_name: record.fullName,
        cpf: record.cpf,
        phone: record.phone,
        email: record.email,
        relationship: record.relationship,
        accepted_at: nowIso(),
      })
      .select('id, athlete_id, full_name, cpf, phone, email, relationship')
      .single();
    if (error) throw AppError.internal(error.message);
    return mapGuardian(data as Record<string, unknown>);
  }

  async createTeam(input: {
    eventId: string;
    categoryId: string;
    name: string;
  }): Promise<TeamRecord> {
    const record: TeamRecord = {
      id: randomUUID(),
      eventId: input.eventId,
      categoryId: input.categoryId,
      name: input.name.trim(),
      isPublic: false,
    };

    if (hasDatabase()) {
      try {
        const row = await queryOne<Record<string, unknown>>(
          `INSERT INTO teams (id, event_id, category_id, name, is_public)
           VALUES ($1,$2,$3,$4,false)
           RETURNING id, event_id, category_id, name, is_public`,
          [record.id, record.eventId, record.categoryId, record.name],
        );
        if (!row) throw new Error('insert teams returned no row');
        return mapTeam(row);
      } catch (err) {
        throw AppError.internal(err instanceof Error ? err.message : String(err));
      }
    }

    const supabase = getSupabase();
    if (!supabase) {
      teams.set(record.id, record);
      return record;
    }
    const { data, error } = await supabase
      .from('teams')
      .insert({
        id: record.id,
        event_id: record.eventId,
        category_id: record.categoryId,
        name: record.name,
        is_public: false,
      })
      .select('id, event_id, category_id, name, is_public')
      .single();
    if (error) throw AppError.internal(error.message);
    return mapTeam(data as Record<string, unknown>);
  }

  async findWaiverByRegistrationId(registrationId: string): Promise<WaiverRecord | null> {
    if (hasDatabase()) {
      try {
        const row = await queryOne<Record<string, unknown>>(
          `SELECT * FROM waivers WHERE registration_id = $1 LIMIT 1`,
          [registrationId],
        );
        return row ? mapWaiver(row) : null;
      } catch (err) {
        throw AppError.internal(err instanceof Error ? err.message : String(err));
      }
    }

    const supabase = getSupabase();
    if (!supabase) {
      return (
        Array.from(waivers.values()).find((w) => w.registrationId === registrationId) ?? null
      );
    }
    const { data, error } = await supabase
      .from('waivers')
      .select('*')
      .eq('registration_id', registrationId)
      .limit(1)
      .maybeSingle();
    if (error) throw AppError.internal(error.message);
    if (!data) return null;
    return mapWaiver(data as Record<string, unknown>);
  }

  async createWaiver(input: {
    registrationId: string;
    athleteId?: string | null;
    regulationAccepted: boolean;
    lgpdAccepted: boolean;
    imageUseAccepted: boolean;
    fitnessAccepted: boolean;
    signatureUrl?: string | null;
  }): Promise<WaiverRecord> {
    const record: WaiverRecord = {
      id: randomUUID(),
      registrationId: input.registrationId,
      athleteId: input.athleteId ?? null,
      regulationAccepted: input.regulationAccepted,
      lgpdAccepted: input.lgpdAccepted,
      imageUseAccepted: input.imageUseAccepted,
      fitnessDeclarationAccepted: input.fitnessAccepted,
      signatureUrl: input.signatureUrl ?? null,
      signedAt: nowIso(),
    };

    if (hasDatabase()) {
      try {
        const row = await queryOne<Record<string, unknown>>(
          `INSERT INTO waivers (
             id, registration_id, athlete_id, regulation_accepted, lgpd_accepted,
             image_use_accepted, fitness_declaration_accepted, signature_url, signed_at
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
           RETURNING *`,
          [
            record.id,
            record.registrationId,
            record.athleteId,
            record.regulationAccepted,
            record.lgpdAccepted,
            record.imageUseAccepted,
            record.fitnessDeclarationAccepted,
            record.signatureUrl,
            record.signedAt,
          ],
        );
        if (!row) throw new Error('insert waivers returned no row');
        return mapWaiver(row);
      } catch (err) {
        throw AppError.internal(err instanceof Error ? err.message : String(err));
      }
    }

    const supabase = getSupabase();
    if (!supabase) {
      waivers.set(record.id, record);
      return record;
    }
    const { data, error } = await supabase
      .from('waivers')
      .insert({
        id: record.id,
        registration_id: record.registrationId,
        athlete_id: record.athleteId,
        regulation_accepted: record.regulationAccepted,
        lgpd_accepted: record.lgpdAccepted,
        image_use_accepted: record.imageUseAccepted,
        fitness_declaration_accepted: record.fitnessDeclarationAccepted,
        signature_url: record.signatureUrl,
        signed_at: record.signedAt,
      })
      .select('*')
      .single();
    if (error) throw AppError.internal(error.message);
    return mapWaiver(data as Record<string, unknown>);
  }

  async createRegistration(input: {
    eventId: string;
    categoryId: string;
    format: string;
    totalPrice: number;
    teamId?: string | null;
    status?: RegistrationStatus;
    registrationNumber?: string;
    reservationId?: string | null;
    couponId?: string | null;
  }): Promise<RegistrationRecord> {
    const now = nowIso();
    const record: RegistrationRecord = {
      id: randomUUID(),
      eventId: input.eventId,
      categoryId: input.categoryId,
      teamId: input.teamId ?? null,
      registrationNumber:
        input.registrationNumber ?? `INS-${Date.now().toString(36).toUpperCase()}`,
      format: input.format,
      totalPrice: input.totalPrice,
      couponId: input.couponId ?? null,
      status: input.status ?? 'draft',
      reservationId: input.reservationId ?? null,
      createdAt: now,
      updatedAt: now,
    };

    // `registrations.registration_number` é INT (sequence). Nunca enviar "INS-…" —
    // isso gera: invalid input syntax for type integer.
    // Só persiste número puro quando o caller passa um inteiro; senão usa o DEFAULT nextval.
    const numericNumber = String(input.registrationNumber ?? '').trim();
    const hasNumericNumber = /^\d+$/.test(numericNumber);

    if (hasDatabase()) {
      try {
        const row = hasNumericNumber
          ? await queryOne<Record<string, unknown>>(
              `INSERT INTO registrations (
                 id, event_id, category_id, team_id, format, total_price, status,
                 reservation_id, coupon_id, registration_number, created_at, updated_at
               ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
               RETURNING *`,
              [
                record.id,
                record.eventId,
                record.categoryId,
                record.teamId,
                record.format,
                record.totalPrice,
                record.status,
                record.reservationId,
                record.couponId,
                Number(numericNumber),
                record.createdAt,
                record.updatedAt,
              ],
            )
          : await queryOne<Record<string, unknown>>(
              `INSERT INTO registrations (
                 id, event_id, category_id, team_id, format, total_price, status,
                 reservation_id, coupon_id, created_at, updated_at
               ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
               RETURNING *`,
              [
                record.id,
                record.eventId,
                record.categoryId,
                record.teamId,
                record.format,
                record.totalPrice,
                record.status,
                record.reservationId,
                record.couponId,
                record.createdAt,
                record.updatedAt,
              ],
            );
        if (!row) throw new Error('insert registrations returned no row');
        return mapRegistration(row);
      } catch (err) {
        throw AppError.internal(err instanceof Error ? err.message : String(err));
      }
    }

    const supabase = getSupabase();
    if (!supabase) {
      registrations.set(record.id, record);
      return record;
    }

    const insertRow: Record<string, unknown> = {
      id: record.id,
      event_id: record.eventId,
      category_id: record.categoryId,
      team_id: record.teamId,
      format: record.format,
      total_price: record.totalPrice,
      status: record.status,
      reservation_id: record.reservationId,
      created_at: record.createdAt,
      updated_at: record.updatedAt,
      ...(input.couponId ? { coupon_id: input.couponId } : {}),
    };
    if (hasNumericNumber) {
      insertRow.registration_number = Number(numericNumber);
    }

    const { data, error } = await supabase
      .from('registrations')
      .insert(insertRow)
      .select('*')
      .single();
    if (error) throw AppError.internal(error.message);
    return mapRegistration(data as Record<string, unknown>);
  }

  async linkRegistrationAthlete(input: {
    registrationId: string;
    athleteId: string;
    role?: string | null;
  }): Promise<RegistrationAthleteLink> {
    const record: RegistrationAthleteLink = {
      id: randomUUID(),
      registrationId: input.registrationId,
      athleteId: input.athleteId,
      role: input.role ?? null,
    };

    if (hasDatabase()) {
      try {
        const row = await queryOne<Record<string, unknown>>(
          `INSERT INTO registration_athletes (id, registration_id, athlete_id, role)
           VALUES ($1,$2,$3,$4)
           RETURNING *`,
          [record.id, record.registrationId, record.athleteId, record.role],
        );
        if (!row) throw new Error('insert registration_athletes returned no row');
        return {
          id: String(row.id),
          registrationId: String(row.registration_id),
          athleteId: String(row.athlete_id),
          role: (row.role as string) ?? null,
        };
      } catch (err) {
        throw AppError.internal(err instanceof Error ? err.message : String(err));
      }
    }

    const supabase = getSupabase();
    if (!supabase) {
      registrationAthletes.set(record.id, record);
      return record;
    }
    const { data, error } = await supabase
      .from('registration_athletes')
      .insert({
        id: record.id,
        registration_id: record.registrationId,
        athlete_id: record.athleteId,
        role: record.role,
      })
      .select('*')
      .single();
    if (error) throw AppError.internal(error.message);
    return {
      id: String(data.id),
      registrationId: String(data.registration_id),
      athleteId: String(data.athlete_id),
      role: (data.role as string) ?? null,
    };
  }

  async createReservation(input: {
    registrationId: string;
    categoryId: string | null;
    quantity: number;
    expiresAt?: string | null;
    status?: ReservationStatus;
  }): Promise<ReservationRecord> {
    const now = nowIso();
    const record: ReservationRecord = {
      id: randomUUID(),
      registrationId: input.registrationId,
      categoryId: input.categoryId,
      paymentId: null,
      quantity: input.quantity,
      status: input.status ?? 'active',
      reservedAt: now,
      expiresAt: input.expiresAt ?? null,
      confirmedAt: null,
      releasedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    if (hasDatabase()) {
      try {
        const row = await queryOne<Record<string, unknown>>(
          `INSERT INTO registration_reservations (
             id, registration_id, category_id, payment_id, quantity, status,
             reserved_at, expires_at, created_at, updated_at
           ) VALUES ($1,$2,$3,null,$4,$5,$6,$7,$8,$9)
           RETURNING *`,
          [
            record.id,
            record.registrationId,
            record.categoryId,
            record.quantity,
            record.status,
            record.reservedAt,
            record.expiresAt,
            record.createdAt,
            record.updatedAt,
          ],
        );
        if (!row) throw new Error('insert registration_reservations returned no row');
        await query(
          `UPDATE registrations SET reservation_id = $2, updated_at = $3 WHERE id = $1`,
          [input.registrationId, record.id, now],
        );
        return mapReservation(row);
      } catch (err) {
        throw AppError.internal(err instanceof Error ? err.message : String(err));
      }
    }

    const supabase = getSupabase();
    if (!supabase) {
      reservations.set(record.id, record);
      const reg = registrations.get(input.registrationId);
      if (reg) {
        registrations.set(reg.id, { ...reg, reservationId: record.id, updatedAt: now });
      }
      return record;
    }

    const { data, error } = await supabase
      .from('registration_reservations')
      .insert({
        id: record.id,
        registration_id: record.registrationId,
        category_id: record.categoryId,
        payment_id: null,
        quantity: record.quantity,
        status: record.status,
        reserved_at: record.reservedAt,
        expires_at: record.expiresAt,
        created_at: record.createdAt,
        updated_at: record.updatedAt,
      })
      .select('*')
      .single();
    if (error) throw AppError.internal(error.message);

    await supabase
      .from('registrations')
      .update({ reservation_id: record.id, updated_at: now })
      .eq('id', input.registrationId);

    return mapReservation(data as Record<string, unknown>);
  }

  async listAthletesForRegistration(
    registrationId: string,
  ): Promise<Array<AthleteRecord & { role: string | null }>> {
    if (hasDatabase()) {
      try {
        const { rows } = await query<Record<string, unknown>>(
          `SELECT ra.role,
                  a.id, a.full_name, a.cpf, a.email, a.phone, a.birth_date, a.gender,
                  a.shirt_size, a.emergency_name, a.emergency_phone, a.medical_restrictions
           FROM registration_athletes ra
           JOIN athletes a ON a.id = ra.athlete_id
           WHERE ra.registration_id = $1`,
          [registrationId],
        );
        return rows.map((row) => ({
          ...mapAthleteRow(row),
          role: (row.role as string) ?? null,
        }));
      } catch (err) {
        throw AppError.internal(err instanceof Error ? err.message : String(err));
      }
    }

    const supabase = getSupabase();
    if (!supabase) {
      const links = Array.from(registrationAthletes.values()).filter(
        (l) => l.registrationId === registrationId,
      );
      return links
        .map((l) => {
          const athlete = athletes.get(l.athleteId);
          if (!athlete) return null;
          return { ...athlete, role: l.role };
        })
        .filter((a): a is AthleteRecord & { role: string | null } => a != null);
    }

    const { data, error } = await supabase
      .from('registration_athletes')
      .select(
        'role, athlete_id, athletes(id, full_name, cpf, email, phone, birth_date, gender, shirt_size, emergency_name, emergency_phone, medical_restrictions)',
      )
      .eq('registration_id', registrationId);
    if (error) throw AppError.internal(error.message);

    return (data ?? []).map((row) => {
      const athlete = mapAthleteRow(row.athletes as unknown as Record<string, unknown>);
      return {
        ...athlete,
        role: (row.role as string) ?? null,
      };
    });
  }

  /**
   * Conta inscrições que reservam vaga na categoria.
   * Status: pending_payment | paid | confirmed.
   * Não conta draft / cancelled / expired / refunded / waitlist.
   */
  async countOccupyingRegistrationsByCategoryId(categoryId: string): Promise<number> {
    const occupying = new Set(['pending_payment', 'paid', 'confirmed']);

    if (hasDatabase()) {
      try {
        const row = await queryOne<{ count: string }>(
          `SELECT count(*)::text AS count
           FROM registrations
           WHERE category_id = $1
             AND status::text = ANY($2::text[])`,
          [categoryId, ['pending_payment', 'paid', 'confirmed']],
        );
        return Number(row?.count ?? 0);
      } catch (err) {
        throw AppError.internal(err instanceof Error ? err.message : String(err));
      }
    }

    const supabase = getSupabase();
    if (!supabase) {
      let count = 0;
      for (const reg of registrations.values()) {
        if (reg.categoryId === categoryId && occupying.has(reg.status)) count += 1;
      }
      return count;
    }

    const { count, error } = await supabase
      .from('registrations')
      .select('id', { count: 'exact', head: true })
      .eq('category_id', categoryId)
      .in('status', ['pending_payment', 'paid', 'confirmed']);
    if (error) throw AppError.internal(error.message);
    return count ?? 0;
  }

  /** Lista completa em memória / amostra ampla no Supabase para agregações admin. */
  async listAllPaymentsForAdmin(limit = 5000): Promise<PaymentRecord[]> {
    if (hasDatabase()) {
      try {
        const { rows } = await query<Record<string, unknown>>(
          `SELECT * FROM payments ORDER BY created_at DESC LIMIT $1`,
          [limit],
        );
        return rows.map((row) => mapPayment(row));
      } catch (err) {
        throw AppError.internal(err instanceof Error ? err.message : String(err));
      }
    }

    const supabase = getSupabase();
    if (!supabase) {
      return Array.from(payments.values()).sort((a, b) =>
        b.createdAt.localeCompare(a.createdAt),
      );
    }
    const { data, error } = await supabase
      .from('payments')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(limit);
    if (error) throw AppError.internal(error.message);
    return (data ?? []).map((row) => mapPayment(row as Record<string, unknown>));
  }

  async countChargesByPaymentIds(
    paymentIds: string[],
  ): Promise<Map<string, number>> {
    const result = new Map<string, number>();
    if (paymentIds.length === 0) return result;

    if (hasDatabase()) {
      try {
        const { rows } = await query<{ payment_id: string; count: string }>(
          `SELECT payment_id, count(*)::text AS count
           FROM payment_charges
           WHERE payment_id = ANY($1::uuid[])
           GROUP BY payment_id`,
          [paymentIds],
        );
        for (const row of rows) {
          result.set(String(row.payment_id), Number(row.count));
        }
        return result;
      } catch (err) {
        throw AppError.internal(err instanceof Error ? err.message : String(err));
      }
    }

    const supabase = getSupabase();
    if (!supabase) {
      for (const c of charges.values()) {
        result.set(c.paymentId, (result.get(c.paymentId) ?? 0) + 1);
      }
      return result;
    }

    const { data, error } = await supabase
      .from('payment_charges')
      .select('payment_id')
      .in('payment_id', paymentIds);
    if (error) throw AppError.internal(error.message);
    for (const row of data ?? []) {
      const pid = String((row as { payment_id: string }).payment_id);
      result.set(pid, (result.get(pid) ?? 0) + 1);
    }
    return result;
  }

  async listCurrentChargesByPaymentIds(
    paymentIds: string[],
  ): Promise<Map<string, PaymentChargeRecord>> {
    const result = new Map<string, PaymentChargeRecord>();
    if (paymentIds.length === 0) return result;

    if (hasDatabase()) {
      try {
        const { rows } = await query<Record<string, unknown>>(
          `SELECT * FROM payment_charges
           WHERE payment_id = ANY($1::uuid[]) AND is_current = true`,
          [paymentIds],
        );
        for (const row of rows) {
          const charge = mapCharge(row);
          result.set(charge.paymentId, charge);
        }
        return result;
      } catch (err) {
        throw AppError.internal(err instanceof Error ? err.message : String(err));
      }
    }

    const supabase = getSupabase();
    if (!supabase) {
      for (const c of charges.values()) {
        if (c.isCurrent && paymentIds.includes(c.paymentId)) {
          result.set(c.paymentId, c);
        }
      }
      return result;
    }

    const { data, error } = await supabase
      .from('payment_charges')
      .select('*')
      .in('payment_id', paymentIds)
      .eq('is_current', true);
    if (error) throw AppError.internal(error.message);
    for (const row of data ?? []) {
      const charge = mapCharge(row as Record<string, unknown>);
      result.set(charge.paymentId, charge);
    }
    return result;
  }
}

export const paymentRepository = new PaymentRepository();
