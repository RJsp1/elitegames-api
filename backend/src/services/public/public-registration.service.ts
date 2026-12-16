import {
  catalogRepository,
  totalPriceFromCents,
} from '../../repositories/catalog.repository.js';
import {
  listAthletesMemoryForTest,
  listGuardiansMemoryForTest,
  listTeamsMemoryForTest,
  listWaiversMemoryForTest,
  paymentRepository,
} from '../../repositories/payment.repository.js';
import { registrationAccessTokenRepository } from '../../repositories/registration-access-token.repository.js';
import { hasDatabase, query, queryOne } from '../../config/database.js';
import { getSupabase } from '../../config/supabase.js';
import { assertValidCpf, maskCpfDisplay, normalizeCpfDigits } from '../../utils/cpf.js';
import { AppError } from '../../utils/app-error.js';
import { centsToPixAmount } from '../../utils/money.js';
import { addSeconds } from '../../utils/date.js';
import { logger } from '../../utils/logger.js';
import type { CreatePublicRegistrationBody } from '../../schemas/public-registration.schema.js';
import { MAX_SIGNATURE_DATA_URL_LENGTH } from '../../schemas/public-registration.schema.js';
import type {
  PublicCategoryDto,
  PublicCategoryRecord,
  PublicEventRecord,
} from '../../types/public-catalog.types.js';
import {
  buildDuplicateLockKey,
  filterBlockingRegistrations,
  pickBlockingRegistration,
  withRegistrationCreateLock,
} from './registration-duplicate.js';

function moneyFromCents(cents: number): string {
  return centsToPixAmount(cents);
}

type PublicCouponRow = {
  id: string;
  code: string;
  discount_type: 'percent' | 'fixed';
  discount_value: number;
};

type CouponDbRow = {
  id: unknown;
  code: unknown;
  discount_type: unknown;
  discount_value: unknown;
  is_active: unknown;
  starts_at: unknown;
  ends_at: unknown;
  max_uses: unknown;
  uses_count: unknown;
  event_id: unknown;
};

function applyCouponDiscount(
  opts: { eventId: string; priceCents: number },
  data: CouponDbRow,
): { totalPrice: number; coupon: PublicCouponRow } {
  if (data.is_active !== true) {
    throw AppError.badRequest('Cupom inválido ou inativo', 'COUPON_INVALID');
  }
  if (data.event_id && String(data.event_id) !== opts.eventId) {
    throw AppError.badRequest('Cupom não válido para este evento', 'COUPON_EVENT_MISMATCH');
  }

  const base = totalPriceFromCents(opts.priceCents);
  const now = Date.now();
  if (data.starts_at && new Date(String(data.starts_at)).getTime() > now) {
    throw AppError.badRequest('Cupom ainda não está válido', 'COUPON_NOT_STARTED');
  }
  if (data.ends_at && new Date(String(data.ends_at)).getTime() < now) {
    throw AppError.badRequest('Cupom expirado', 'COUPON_EXPIRED');
  }
  const maxUses = data.max_uses == null ? null : Number(data.max_uses);
  const usesCount = Number(data.uses_count ?? 0);
  if (maxUses != null && Number.isFinite(maxUses) && usesCount >= maxUses) {
    throw AppError.badRequest('Cupom esgotado', 'COUPON_EXHAUSTED');
  }

  const discountType = data.discount_type === 'fixed' ? 'fixed' : 'percent';
  const discountValue = Number(data.discount_value);
  let discount =
    discountType === 'percent'
      ? Number(((base * discountValue) / 100).toFixed(2))
      : Number(discountValue.toFixed(2));
  discount = Math.min(Math.max(discount, 0), base);
  const totalPrice = Number((base - discount).toFixed(2));

  return {
    totalPrice,
    coupon: {
      id: String(data.id),
      code: String(data.code),
      discount_type: discountType,
      discount_value: discountValue,
    },
  };
}

/** Valida cupom ativo e devolve o total com desconto (em reais). */
async function resolveTotalWithOptionalCoupon(opts: {
  eventId: string;
  priceCents: number;
  couponCode?: string | null;
}): Promise<{ totalPrice: number; coupon: PublicCouponRow | null }> {
  const base = totalPriceFromCents(opts.priceCents);
  const code = opts.couponCode?.trim().toUpperCase();
  if (!code) return { totalPrice: base, coupon: null };

  if (hasDatabase()) {
    try {
      const data = await queryOne<CouponDbRow>(
        `SELECT id, code, discount_type, discount_value, is_active, starts_at, ends_at,
                max_uses, uses_count, event_id, deleted_at
         FROM coupons
         WHERE code = $1 AND deleted_at IS NULL
         LIMIT 1`,
        [code],
      );
      if (!data) {
        throw AppError.badRequest('Cupom inválido ou inativo', 'COUPON_INVALID');
      }
      return applyCouponDiscount(opts, data);
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw AppError.internal(err instanceof Error ? err.message : String(err));
    }
  }

  const supabase = getSupabase();
  if (!supabase) {
    throw AppError.badRequest('Cupom indisponível no momento', 'COUPON_UNAVAILABLE');
  }

  const { data, error } = await supabase
    .from('coupons')
    .select(
      'id, code, discount_type, discount_value, is_active, starts_at, ends_at, max_uses, uses_count, event_id, deleted_at',
    )
    .eq('code', code)
    .is('deleted_at', null)
    .maybeSingle();

  if (error) throw AppError.internal(error.message);
  if (!data) {
    throw AppError.badRequest('Cupom inválido ou inativo', 'COUPON_INVALID');
  }
  return applyCouponDiscount(opts, data as CouponDbRow);
}

async function bumpCouponUses(couponId: string): Promise<void> {
  if (hasDatabase()) {
    try {
      await query(
        `UPDATE coupons SET uses_count = COALESCE(uses_count, 0) + 1 WHERE id = $1`,
        [couponId],
      );
    } catch {
      // best-effort
    }
    return;
  }

  const supabase = getSupabase();
  if (!supabase) return;
  const { data } = await supabase
    .from('coupons')
    .select('uses_count')
    .eq('id', couponId)
    .maybeSingle();
  if (!data) return;
  await supabase
    .from('coupons')
    .update({ uses_count: Number(data.uses_count ?? 0) + 1 })
    .eq('id', couponId);
}

/**
 * Número amigável para o cliente. A coluna `registrations.registration_number` é INT;
 * o valor persistido é numérico. Na resposta pública prefixamos INS- quando vier só dígitos.
 * Nunca usar este valor como chave de relacionamento (usar registrationId UUID).
 */
export function toPublicRegistrationNumber(value: string | number | null | undefined): string {
  const raw = String(value ?? '').trim();
  if (!raw) return raw;
  if (/^INS-/i.test(raw)) return raw;
  if (/^\d+$/.test(raw)) return `INS-${raw}`;
  return raw;
}

/** Contagem exigida: vem da categoria no banco (teamSize), não do frontend. */
export function expectedAthleteCountFromCategory(category: PublicCategoryRecord): number {
  const normalized = String(category.format ?? '').toLowerCase();
  if (normalized === 'individual' || normalized === 'solo') return 1;
  if (normalized === 'dupla' || normalized === 'double') return 2;
  if (normalized === 'equipe' || normalized === 'team') {
    return category.teamSize >= 2 ? category.teamSize : 2;
  }
  return category.teamSize > 0 ? category.teamSize : 1;
}

function ageRangeLabel(category: PublicCategoryRecord): string | null {
  if (category.ageMin == null && category.ageMax == null) return null;
  if (category.ageMin != null && category.ageMax != null) {
    return `${category.ageMin}-${category.ageMax}`;
  }
  if (category.ageMin != null) return `${category.ageMin}+`;
  return `até ${category.ageMax}`;
}

function toPublicCategory(
  category: PublicCategoryRecord,
  windowOpen: boolean,
): PublicCategoryDto {
  return {
    categoryId: category.id,
    slug: category.slug,
    name: category.name,
    shortDescription: category.shortDescription,
    description: category.description,
    format: category.format,
    teamSize: category.teamSize,
    gender: category.gender,
    ageRange: ageRangeLabel(category),
    capacity: category.capacity,
    occupiedSlots: category.occupiedSlots,
    availableSlots: category.availableSlots,
    currentPrice: moneyFromCents(category.priceCents),
    priceBatchId: category.priceBatchId,
    registrationOpen: windowOpen && category.registrationOpen,
    soldOut: category.soldOut,
    notes: category.notes,
    videoUrls: Array.isArray(category.videoUrls) ? category.videoUrls : [],
  };
}

function redactSignature(sig: string | null | undefined): string | null {
  if (!sig) return null;
  return `[data-url omitted length=${sig.length}]`;
}

export class PublicRegistrationService {
  async getPublishedEventBySlug(slug: string): Promise<Record<string, unknown>> {
    const event = await catalogRepository.findPublishedEventBySlug(slug);
    if (!event) throw AppError.notFound('Evento não encontrado', 'EVENT_NOT_FOUND');
    return this.toPublicEvent(event);
  }

  async listCategoriesBySlug(slug: string): Promise<PublicCategoryDto[]> {
    const event = await catalogRepository.findPublishedEventBySlug(slug);
    if (!event) throw AppError.notFound('Evento não encontrado', 'EVENT_NOT_FOUND');
    const categories = await catalogRepository.listCategoriesByEventId(event.id);
    const windowOpen = catalogRepository.isEventOpenForRegistration(event);
    return categories.map((category) => toPublicCategory(category, windowOpen));
  }

  async getCategoryBySlugs(
    eventSlug: string,
    categorySlug: string,
  ): Promise<PublicCategoryDto> {
    const event = await catalogRepository.findPublishedEventBySlug(eventSlug);
    if (!event) throw AppError.notFound('Evento não encontrado', 'EVENT_NOT_FOUND');

    const category = await catalogRepository.findActiveCategoryByEventAndSlug(
      event.id,
      categorySlug,
    );
    if (!category) {
      throw AppError.notFound('Categoria não encontrada', 'CATEGORY_NOT_FOUND');
    }

    const windowOpen = catalogRepository.isEventOpenForRegistration(event);
    return toPublicCategory(category, windowOpen);
  }

  async createRegistration(
    body: CreatePublicRegistrationBody,
    opts?: { requestId?: string; supabaseUserId?: string | null },
  ): Promise<Record<string, unknown>> {
    const requestId = opts?.requestId ?? body.requestId;
    if (requestId) {
      const snapshot = await this.findUsableCreateSnapshot(requestId);
      if (snapshot) return snapshot;
    }

    const event = await catalogRepository.findEventById(body.eventId);
    if (!event || !catalogRepository.isEventOpenForRegistration(event)) {
      if (!event || !event.isPublic || event.deletedAt) {
        throw AppError.notFound('Evento não encontrado ou indisponível', 'EVENT_NOT_FOUND');
      }
      throw AppError.badRequest(
        'Período de inscrição encerrado ou não iniciado',
        'REGISTRATION_CLOSED',
      );
    }

    const category = await catalogRepository.findCategoryById(body.categoryId);
    if (!category || category.eventId !== event.id) {
      throw AppError.notFound('Categoria não encontrada', 'CATEGORY_NOT_FOUND');
    }
    if (category.soldOut) {
      throw AppError.conflict('Categoria esgotada', 'CATEGORY_SOLD_OUT');
    }
    if (!category.registrationOpen) {
      throw AppError.badRequest('Categoria fechada para inscrição', 'CATEGORY_CLOSED');
    }

    const expected = expectedAthleteCountFromCategory(category);
    if (body.athletes.length !== expected) {
      throw AppError.badRequest(
        `Formato '${category.format}' exige exatamente ${expected} atleta(s)`,
        'INVALID_ATHLETE_COUNT',
      );
    }

    for (const athlete of body.athletes) {
      assertValidCpf(athlete.cpf);
    }

    if (!category.priceBatchId || category.priceCents <= 0) {
      throw AppError.badRequest('Categoria sem lote de preço válido', 'PRICE_BATCH_UNAVAILABLE');
    }

    const athleteCpfs = body.athletes.map((a) => normalizeCpfDigits(a.cpf));
    const lockKey = buildDuplicateLockKey(event.id, category.id, athleteCpfs);

    try {
      return await withRegistrationCreateLock(lockKey, async () => {
        // Re-check idempotency inside lock (concurrent same requestId).
        if (requestId) {
          const again = await this.findUsableCreateSnapshot(requestId);
          if (again) return again;
        }

        const blockingRaw = await paymentRepository.findBlockingRegistrationsForAthletes({
          eventId: event.id,
          categoryId: category.id,
          athleteCpfs,
        });
        const blocking = await filterBlockingRegistrations(blockingRaw, {
          hasLinkedAthletes: async (registrationId) => {
            const linked = await paymentRepository.listAthletesForRegistration(registrationId);
            return linked.length > 0;
          },
          hasWaiver: async (registrationId) => {
            const waiver = await paymentRepository.findWaiverByRegistrationId(registrationId);
            return waiver != null;
          },
        });
        const decision = pickBlockingRegistration(blocking);

        if (decision?.kind === 'paid') {
          throw AppError.conflict(
            'Você já possui uma inscrição confirmada nesta categoria.',
            'REGISTRATION_ALREADY_PAID',
            {
              outcome: 'ALREADY_PAID',
              registrationId: decision.registration.id,
              registrationNumber: toPublicRegistrationNumber(
                decision.registration.registrationNumber,
              ),
              status: decision.registration.status,
            },
          );
        }

        if (decision?.kind === 'reusable') {
          const priced = await resolveTotalWithOptionalCoupon({
            eventId: event.id,
            priceCents: category.priceCents,
            couponCode: body.couponCode,
          });

          const previous = decision.registration;
          const prevTotal = Number(Number(previous.totalPrice).toFixed(2));
          const nextTotal = Number(Number(priced.totalPrice).toFixed(2));
          const prevCouponId = previous.couponId ?? null;
          const nextCouponId = priced.coupon?.id ?? null;
          const pricingChanged = prevTotal !== nextTotal || prevCouponId !== nextCouponId;

          let registration = previous;
          if (pricingChanged) {
            registration = await paymentRepository.updateRegistrationPricing(previous.id, {
              totalPrice: nextTotal,
              couponId: nextCouponId,
            });

            // PIX/cobrança aberta ficou com valor antigo → invalida para gerar novo.
            const openPayments = await paymentRepository.listPaymentsByRegistrationId(
              previous.id,
            );
            for (const payment of openPayments) {
              if (payment.status === 'paid') continue;
              if (payment.status === 'pending' || payment.status === 'active') {
                await paymentRepository.expirePaymentBundle(payment);
              }
            }

            if (nextCouponId && nextCouponId !== prevCouponId) {
              await bumpCouponUses(nextCouponId);
            }

            // expirePaymentBundle pode voltar status para draft; mantém pending se já estava.
            if (registration.status === 'draft' && previous.status === 'pending_payment') {
              registration = await paymentRepository.updateRegistrationStatus(
                previous.id,
                'pending_payment',
              );
            }
          }

          const { rawToken } = await registrationAccessTokenRepository.issueToken(
            registration.id,
          );
          const response = {
            registrationId: registration.id,
            registrationNumber: toPublicRegistrationNumber(registration.registrationNumber),
            status: registration.status,
            amount: Number(registration.totalPrice).toFixed(2),
            paymentRequired: true,
            registrationAccessToken: rawToken,
            outcome: 'REUSED_PENDING_REGISTRATION' as const,
          };
          if (requestId) {
            await registrationAccessTokenRepository.saveIdempotent({
              scope: 'public_registration_create',
              requestId,
              resourceType: 'registration',
              resourceId: registration.id,
              responseSnapshot: response,
            });
          }
          logger.info('Inscrição pendente reutilizada', {
            registrationId: registration.id,
            eventId: event.id,
            categoryId: category.id,
            outcome: 'REUSED_PENDING_REGISTRATION',
            pricingChanged,
            amount: response.amount,
            operation: 'public_registration_create',
          });
          return response;
        }

        const priced = await resolveTotalWithOptionalCoupon({
          eventId: event.id,
          priceCents: category.priceCents,
          couponCode: body.couponCode,
        });

        return this.createNewRegistration(body, {
          requestId,
          event,
          category,
          totalPrice: priced.totalPrice,
          coupon: priced.coupon,
        });
      });
    } catch (err) {
      if (err instanceof Error && err.message === 'REGISTRATION_CREATE_LOCK_TIMEOUT') {
        throw AppError.conflict(
          'Outra inscrição em andamento para este atleta. Tente novamente.',
          'REGISTRATION_IN_PROGRESS',
        );
      }
      throw err;
    }
  }

  /**
   * O requestId do site é estável por atleta+categoria+cupom, então o snapshot pode ter
   * dias: só vale enquanto o token ainda é válido e a inscrição ainda aceita pagamento.
   */
  private async findUsableCreateSnapshot(
    requestId: string,
  ): Promise<Record<string, unknown> | null> {
    const scope = 'public_registration_create';
    const existing = await registrationAccessTokenRepository.findIdempotent(scope, requestId);
    const snapshot = existing?.responseSnapshot;
    if (!snapshot) return null;

    const rawToken =
      typeof snapshot.registrationAccessToken === 'string' ? snapshot.registrationAccessToken : '';
    const token = rawToken
      ? await registrationAccessTokenRepository.findValidByRawToken(rawToken)
      : null;
    const tokenValid = token != null;
    const registration = token
      ? await paymentRepository.findRegistrationById(token.registrationId)
      : null;
    if (
      registration &&
      (registration.status === 'draft' || registration.status === 'pending_payment')
    ) {
      return snapshot;
    }

    await registrationAccessTokenRepository.deleteIdempotent(scope, requestId);
    logger.info('Snapshot de idempotência obsoleto descartado', {
      registrationId: existing?.resourceId,
      registrationStatus: registration?.status ?? null,
      tokenValid,
      operation: 'public_registration_create',
    });
    return null;
  }

  private async createNewRegistration(
    body: CreatePublicRegistrationBody,
    ctx: {
      requestId?: string;
      event: PublicEventRecord;
      category: PublicCategoryRecord;
      totalPrice: number;
      coupon: PublicCouponRow | null;
    },
  ): Promise<Record<string, unknown>> {
    const { event, category, totalPrice, requestId, coupon } = ctx;

    // Valida responsável = Atleta 1
    const first = body.athletes[0]!;
    const responsible = body.responsible;

    if (responsible?.isAthlete1 === true && responsible.cpf) {
      if (normalizeCpfDigits(responsible.cpf) !== normalizeCpfDigits(first.cpf)) {
        throw AppError.badRequest(
          'Responsável marcado como Atleta 1, mas CPF não corresponde',
          'RESPONSIBLE_MISMATCH',
        );
      }
    }

    const responsibleCpf =
      responsible?.cpf != null ? normalizeCpfDigits(responsible.cpf) : null;
    const isAthlete1Responsible =
      responsible == null ||
      responsible.isAthlete1 === true ||
      (responsible.isAthlete1 !== false &&
        responsibleCpf != null &&
        responsibleCpf === normalizeCpfDigits(first.cpf));

    const shouldCreateGuardian =
      responsible != null &&
      responsible.isAthlete1 !== true &&
      Boolean(responsible.fullName?.trim()) &&
      Boolean(responsible.phone?.trim()) &&
      Boolean(responsibleCpf) &&
      (responsible.isAthlete1 === false ||
        responsibleCpf !== normalizeCpfDigits(first.cpf));

    const signature = body.waiver?.signatureDataUrl ?? null;
    if (signature && signature.length > MAX_SIGNATURE_DATA_URL_LENGTH) {
      throw AppError.badRequest('Assinatura excede o tamanho máximo', 'SIGNATURE_TOO_LARGE');
    }

    const format = category.format;

    // 1) Upsert atletas ANTES da registration — falha de NOT NULL não cria draft órfã.
    const prepared: Array<{ athleteId: string; role: string }> = [];
    let index = 0;
    for (const athleteInput of body.athletes) {
      const gender = String(athleteInput.gender ?? '').trim();
      if (!gender) {
        throw AppError.badRequest('Informe o gênero do atleta.', 'VALIDATION_ERROR');
      }
      const email = String(athleteInput.email ?? '').trim();
      if (!email) {
        throw AppError.badRequest(
          'Informe um e-mail válido para o atleta.',
          'VALIDATION_ERROR',
        );
      }
      const phone = String(athleteInput.phone ?? '').trim();
      if (!phone) {
        throw AppError.badRequest('Informe o telefone do atleta.', 'VALIDATION_ERROR');
      }
      const birthDate = String(athleteInput.birthDate ?? '').trim();
      if (!birthDate) {
        throw AppError.badRequest(
          'Informe a data de nascimento do atleta.',
          'VALIDATION_ERROR',
        );
      }

      const existing = await paymentRepository.findAthleteByCpf(athleteInput.cpf);
      let athleteId: string;
      if (existing) {
        await paymentRepository.updateAthlete(existing.id, {
          fullName: athleteInput.fullName,
          email,
          phone,
          birthDate,
          gender,
          shirtSize: athleteInput.shirtSize ?? body.shirtSizes?.[index],
          emergencyName: athleteInput.emergencyName,
          emergencyPhone: athleteInput.emergencyPhone,
          medicalNotes: athleteInput.medicalNotes ?? body.medicalNotes,
        });
        athleteId = existing.id;
      } else {
        const created = await paymentRepository.createAthlete({
          fullName: athleteInput.fullName,
          cpf: athleteInput.cpf,
          email,
          phone,
          birthDate,
          gender,
          shirtSize: athleteInput.shirtSize ?? body.shirtSizes?.[index],
          emergencyName: athleteInput.emergencyName,
          emergencyPhone: athleteInput.emergencyPhone,
          medicalNotes: athleteInput.medicalNotes ?? body.medicalNotes,
        });
        athleteId = created.id;
      }
      prepared.push({
        athleteId,
        role: athleteInput.role ?? (index === 0 ? 'athlete_a' : `athlete_${index + 1}`),
      });
      index += 1;
    }

    const createdAthleteIds = prepared.map((p) => p.athleteId);

    // 2) Team (se aplicável)
    let teamId: string | null = null;
    const teamName = body.teamName?.trim();
    if (
      teamName &&
      (format === 'dupla' ||
        format === 'equipe' ||
        format === 'double' ||
        format === 'team')
    ) {
      const team = await paymentRepository.createTeam({
        eventId: event.id,
        categoryId: category.id,
        name: teamName,
      });
      teamId = team.id;
    }

    await catalogRepository.incrementOccupiedSlots(category.id, 1);

    // 3) Registration + vínculos + guardian/waiver/reservation com compensação.
    // Sem RPC transacional: se falhar após criar a registration, cancela (não apaga).
    let registrationId: string | null = null;
    try {
      const registration = await paymentRepository.createRegistration({
        eventId: event.id,
        categoryId: category.id,
        format,
        totalPrice,
        teamId,
        status: 'draft',
        couponId: coupon?.id ?? null,
      });
      registrationId = registration.id;

      if (coupon) {
        await bumpCouponUses(coupon.id);
      }

      for (const row of prepared) {
        await paymentRepository.linkRegistrationAthlete({
          registrationId: registration.id,
          athleteId: row.athleteId,
          role: row.role,
        });
      }

      // Responsável externo → guardians (modelo real). isAthlete1 / omitido: sem guardian.
      if (shouldCreateGuardian) {
        assertValidCpf(responsibleCpf!);
        await paymentRepository.createGuardian({
          athleteId: createdAthleteIds[0]!,
          fullName: responsible!.fullName!,
          cpf: responsibleCpf!,
          phone: responsible!.phone!,
          email: responsible!.email,
          relationship: 'responsável',
        });
      }

      const waiver = body.waiver;
      await paymentRepository.createWaiver({
        registrationId: registration.id,
        athleteId: createdAthleteIds[0] ?? null,
        regulationAccepted: body.termsAccepted === true || waiver?.regulationAccepted === true,
        lgpdAccepted: body.privacyAccepted === true || waiver?.privacyAccepted === true,
        imageUseAccepted: waiver?.imageUseAccepted === true,
        fitnessAccepted: waiver?.fitnessAccepted === true,
        signatureUrl: signature,
      });

      const reservation = await paymentRepository.createReservation({
        registrationId: registration.id,
        categoryId: category.id,
        quantity: 1,
        expiresAt: addSeconds(new Date(), 30 * 60).toISOString(),
        status: 'active',
      });

      const { rawToken } = await registrationAccessTokenRepository.issueToken(registration.id);

      const response = {
        registrationId: registration.id,
        registrationNumber: toPublicRegistrationNumber(registration.registrationNumber),
        status: 'draft',
        amount: totalPrice.toFixed(2),
        paymentRequired: true,
        registrationAccessToken: rawToken,
        outcome: 'NEW_REGISTRATION' as const,
      };

      if (requestId) {
        await registrationAccessTokenRepository.saveIdempotent({
          scope: 'public_registration_create',
          requestId,
          resourceType: 'registration',
          resourceId: registration.id,
          responseSnapshot: response,
        });
      }

      logger.info('Inscrição pública criada', {
        registrationId: registration.id,
        eventId: event.id,
        categoryId: category.id,
        athleteCount: body.athletes.length,
        teamId,
        hasGuardian: shouldCreateGuardian,
        hasWaiver: true,
        signature: redactSignature(signature),
        amount: response.amount,
        reservationId: reservation.id,
        isAthlete1Responsible,
        outcome: 'NEW_REGISTRATION',
        operation: 'public_registration_create',
      });

      return response;
    } catch (err) {
      if (registrationId) {
        try {
          await paymentRepository.updateRegistrationStatus(registrationId, 'cancelled');
          logger.warn('Inscrição parcial cancelada após falha (compensação)', {
            registrationId,
            operation: 'public_registration_create_compensate',
          });
        } catch (compensateErr) {
          logger.error('Falha ao compensar registration parcial', {
            registrationId,
            error: compensateErr instanceof Error ? compensateErr.message : String(compensateErr),
            operation: 'public_registration_create_compensate',
          });
        }
      }
      throw err;
    }
  }

  async getReceipt(registrationId: string): Promise<Record<string, unknown>> {
    const registration = await paymentRepository.findRegistrationById(registrationId);
    if (!registration) throw AppError.notFound('Inscrição não encontrada');
    if (registration.status !== 'paid' && registration.status !== 'confirmed') {
      throw AppError.badRequest('Comprovante disponível apenas para inscrição paga', 'RECEIPT_UNAVAILABLE');
    }

    const payments = await paymentRepository.listPaymentsByRegistrationId(registrationId);
    const paid = payments.find((p) => p.status === 'paid');
    const athletes = await paymentRepository.listAthletesForRegistration(registrationId);
    const event = registration.eventId
      ? await catalogRepository.findEventById(registration.eventId)
      : null;
    const category = registration.categoryId
      ? await catalogRepository.findCategoryById(registration.categoryId)
      : null;

    return {
      registrationNumber: toPublicRegistrationNumber(registration.registrationNumber),
      status: registration.status,
      amount: Number(registration.totalPrice).toFixed(2),
      paidAt: paid?.paidAt ?? null,
      confirmationCodeMasked: paid?.endToEndId
        ? `${paid.endToEndId.slice(0, 4)}…${paid.endToEndId.slice(-4)}`
        : null,
      event: event
        ? {
            id: event.id,
            name: event.name,
            slug: event.slug,
            location: event.location,
          }
        : null,
      category: category
        ? {
            id: category.id,
            name: category.name,
            format: category.format,
          }
        : null,
      athletes: athletes.map((a) => ({
        fullName: a.fullName,
        cpfMasked: maskCpfDisplay(a.cpf),
        role: a.role,
      })),
    };
  }

  private toPublicEvent(event: PublicEventRecord): Record<string, unknown> {
    return {
      id: event.id,
      slug: event.slug,
      name: event.name,
      description: event.description,
      startDate: event.startDate,
      endDate: event.endDate,
      location: event.location,
      registrationStart: event.registrationStart,
      registrationEnd: event.registrationEnd,
      status: event.status,
      regulationUrl: event.regulationUrl,
      bannerUrl: event.bannerUrl,
    };
  }
}

export const publicRegistrationService = new PublicRegistrationService();

/** Exposto só para testes de memória (sem I/O externo). */
export const __testPublicRegistrationMemory = {
  listAthletes: listAthletesMemoryForTest,
  listGuardians: listGuardiansMemoryForTest,
  listTeams: listTeamsMemoryForTest,
  listWaivers: listWaiversMemoryForTest,
};
