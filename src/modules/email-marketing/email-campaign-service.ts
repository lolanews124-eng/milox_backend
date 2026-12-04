import { createHmac, timingSafeEqual } from "node:crypto";

import {
  EmailCampaignRecipientStatus,
  EmailCampaignStatus,
  EmailJobStatus,
  EmailJobType,
  Prisma,
  UserRole,
  UserStatus,
  type EmailCampaign,
  type PrismaClient,
} from "@prisma/client";

import { AppError } from "../../shared/errors/app-error.js";

export const MAX_CAMPAIGN_RECIPIENTS = 5_000;
export const UNKNOWN_COUNTRY = "Unknown";

export type CampaignAudienceInput = {
  inactiveDays: number;
  requireEmailVerified: boolean;
  /** Empty / omitted = all countries. */
  countries?: string[];
  /** 0 = do not exclude. */
  excludeEmailedWithinDays?: number;
  batchSize?: number;
};

function normalizeCountries(countries: string[] | undefined): string[] {
  if (!countries?.length) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of countries) {
    const value = String(raw ?? "").trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value.slice(0, 80));
    if (out.length >= 50) break;
  }
  return out;
}

function clampBatchSize(batchSize: number | undefined): number {
  const n = Number.isFinite(batchSize) ? Math.trunc(batchSize as number) : MAX_CAMPAIGN_RECIPIENTS;
  return Math.min(MAX_CAMPAIGN_RECIPIENTS, Math.max(1, n || MAX_CAMPAIGN_RECIPIENTS));
}

function countryWhere(countries: string[]): Prisma.UserWhereInput {
  if (countries.length === 0) return {};
  const wantsUnknown = countries.includes(UNKNOWN_COUNTRY);
  const named = countries.filter((c) => c !== UNKNOWN_COUNTRY);
  const parts: Prisma.UserWhereInput[] = [];
  if (named.length > 0) {
    parts.push({ country: { in: named } });
  }
  if (wantsUnknown) {
    parts.push({ OR: [{ country: "" }, { country: UNKNOWN_COUNTRY }] });
  }
  if (parts.length === 0) return {};
  if (parts.length === 1) return parts[0]!;
  return { OR: parts };
}

function audienceWhere(
  input: CampaignAudienceInput,
  options?: {
    now?: Date;
    /** Users already queued in this campaign are excluded. */
    excludeCampaignId?: string;
  },
): Prisma.UserWhereInput {
  const now = options?.now ?? new Date();
  const cutoff = new Date(
    now.getTime() - input.inactiveDays * 24 * 60 * 60 * 1_000,
  );
  const countries = normalizeCountries(input.countries);
  const excludeDays = Math.max(0, Math.trunc(input.excludeEmailedWithinDays ?? 0));

  const where: Prisma.UserWhereInput = {
    role: UserRole.USER,
    status: UserStatus.ACTIVE,
    deletedAt: null,
    isSystemAccount: false,
    marketingEmailOptOut: false,
    ...(input.requireEmailVerified ? { emailVerifiedAt: { not: null } } : {}),
    ...countryWhere(countries),
    OR: [
      { lastSeenAt: { lt: cutoff } },
      { lastSeenAt: null, createdAt: { lt: cutoff } },
    ],
  };

  const and: Prisma.UserWhereInput[] = [];

  if (options?.excludeCampaignId) {
    and.push({
      emailCampaignRecipients: {
        none: { campaignId: options.excludeCampaignId },
      },
    });
  }

  if (excludeDays > 0) {
    const emailedSince = new Date(
      now.getTime() - excludeDays * 24 * 60 * 60 * 1_000,
    );
    and.push({
      emailCampaignRecipients: {
        none: {
          status: EmailCampaignRecipientStatus.SENT,
          sentAt: { gte: emailedSince },
        },
      },
    });
  }

  if (and.length > 0) {
    where.AND = and;
  }

  return where;
}

export function marketingUnsubscribeToken(
  userId: string,
  secret: string,
): string {
  return createHmac("sha256", secret)
    .update(`marketing-unsub:${userId}`)
    .digest("hex")
    .slice(0, 32);
}

export function verifyMarketingUnsubscribeToken(
  userId: string,
  token: string,
  secret: string,
): boolean {
  const expected = marketingUnsubscribeToken(userId, secret);
  try {
    return timingSafeEqual(
      Buffer.from(expected),
      Buffer.from(String(token).trim()),
    );
  } catch {
    return false;
  }
}

export function buildUnsubscribeUrl(
  publicWebOrigin: string,
  userId: string,
  secret: string,
): string {
  const base = publicWebOrigin.replace(/\/+$/, "");
  const token = marketingUnsubscribeToken(userId, secret);
  return `${base}/unsubscribe?u=${encodeURIComponent(userId)}&t=${encodeURIComponent(token)}`;
}

export function presentEmailCampaign(
  row: EmailCampaign,
  extras?: {
    pendingCount?: number;
    remainingCount?: number;
    countryBreakdown?: Array<{ country: string; count: number }>;
  },
) {
  return {
    id: row.id,
    name: row.name,
    subject: row.subject,
    htmlBody: row.htmlBody,
    textBody: row.textBody,
    audienceInactiveDays: row.audienceInactiveDays,
    requireEmailVerified: row.requireEmailVerified,
    audienceCountries: row.audienceCountries ?? [],
    batchSize: row.batchSize,
    excludeEmailedWithinDays: row.excludeEmailedWithinDays,
    matchedCount: row.matchedCount,
    status: row.status,
    createdByAdminId: row.createdByAdminId,
    queuedAt: row.queuedAt?.toISOString() ?? null,
    startedAt: row.startedAt?.toISOString() ?? null,
    completedAt: row.completedAt?.toISOString() ?? null,
    totalRecipients: row.totalRecipients,
    sentCount: row.sentCount,
    failedCount: row.failedCount,
    skippedCount: row.skippedCount,
    pendingCount: extras?.pendingCount ?? null,
    remainingCount: extras?.remainingCount ?? null,
    countryBreakdown: extras?.countryBreakdown ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export class EmailCampaignService {
  constructor(
    private readonly database: PrismaClient,
    private readonly encryptionSecret: string,
    private readonly publicWebOrigin: string,
  ) {}

  async previewAudience(input: CampaignAudienceInput): Promise<{
    matchedCount: number;
    sendableCount: number;
    /** @deprecated use sendableCount — kept for older admin builds */
    count: number;
    remainingAfterBatch: number;
    inactiveDays: number;
    requireEmailVerified: boolean;
    countries: string[];
    excludeEmailedWithinDays: number;
    batchSize: number;
    cappedAt: number;
    capped: boolean;
    countryBreakdown: Array<{ country: string; count: number }>;
  }> {
    const countries = normalizeCountries(input.countries);
    const batchSize = clampBatchSize(input.batchSize);
    const excludeEmailedWithinDays = Math.max(
      0,
      Math.trunc(input.excludeEmailedWithinDays ?? 0),
    );
    const where = audienceWhere({
      inactiveDays: input.inactiveDays,
      requireEmailVerified: input.requireEmailVerified,
      countries,
      excludeEmailedWithinDays,
    });

    const [matchedCount, countryRows] = await Promise.all([
      this.database.user.count({ where }),
      this.database.user.groupBy({
        by: ["country"],
        where,
        _count: { _all: true },
      }),
    ]);

    const sendableCount = Math.min(matchedCount, batchSize);
    const countryBreakdown = countryRows.map((row) => {
      const raw = (row.country ?? "").trim();
      return {
        country: raw === "" ? UNKNOWN_COUNTRY : raw,
        count: row._count._all,
      };
    });

    // Merge duplicate Unknown buckets if both "" and "Unknown" exist.
    const merged = new Map<string, number>();
    for (const row of countryBreakdown) {
      merged.set(row.country, (merged.get(row.country) ?? 0) + row.count);
    }

    return {
      matchedCount,
      sendableCount,
      count: sendableCount,
      remainingAfterBatch: Math.max(0, matchedCount - sendableCount),
      inactiveDays: input.inactiveDays,
      requireEmailVerified: input.requireEmailVerified,
      countries,
      excludeEmailedWithinDays,
      batchSize,
      cappedAt: batchSize,
      capped: matchedCount > batchSize,
      countryBreakdown: [...merged.entries()]
        .map(([country, count]) => ({ country, count }))
        .sort((a, b) => b.count - a.count || a.country.localeCompare(b.country)),
    };
  }

  async listAudienceCountries(): Promise<Array<{ country: string; count: number }>> {
    const rows = await this.database.user.groupBy({
      by: ["country"],
      where: {
        role: UserRole.USER,
        status: UserStatus.ACTIVE,
        deletedAt: null,
        isSystemAccount: false,
        marketingEmailOptOut: false,
      },
      _count: { _all: true },
    });

    const merged = new Map<string, number>();
    for (const row of rows) {
      const raw = (row.country ?? "").trim();
      const key = raw === "" ? UNKNOWN_COUNTRY : raw;
      merged.set(key, (merged.get(key) ?? 0) + row._count._all);
    }

    return [...merged.entries()]
      .map(([country, count]) => ({ country, count }))
      .sort((a, b) => b.count - a.count || a.country.localeCompare(b.country));
  }

  async listCampaigns(options: { page: number; pageSize: number }) {
    const skip = (options.page - 1) * options.pageSize;
    const [items, total] = await Promise.all([
      this.database.emailCampaign.findMany({
        orderBy: { createdAt: "desc" },
        skip,
        take: options.pageSize,
      }),
      this.database.emailCampaign.count(),
    ]);
    return {
      items: items.map((row) => presentEmailCampaign(row)),
      page: options.page,
      pageSize: options.pageSize,
      total,
      pages: Math.max(1, Math.ceil(total / options.pageSize)),
    };
  }

  async getCampaign(campaignId: string) {
    const row = await this.database.emailCampaign.findUnique({
      where: { id: campaignId },
    });
    if (!row) {
      throw new AppError("NOT_FOUND", "Campaign not found", 404);
    }

    const [pendingCount, remainingCount, countryBreakdown] = await Promise.all([
      this.database.emailCampaignRecipient.count({
        where: {
          campaignId,
          status: EmailCampaignRecipientStatus.PENDING,
        },
      }),
      this.countRemainingForCampaign(row),
      this.recipientCountryBreakdown(campaignId),
    ]);

    return presentEmailCampaign(row, {
      pendingCount,
      remainingCount,
      countryBreakdown,
    });
  }

  async listRecipients(
    campaignId: string,
    options: {
      page: number;
      pageSize: number;
      status?: EmailCampaignRecipientStatus;
      q?: string;
    },
  ) {
    const campaign = await this.database.emailCampaign.findUnique({
      where: { id: campaignId },
      select: { id: true },
    });
    if (!campaign) {
      throw new AppError("NOT_FOUND", "Campaign not found", 404);
    }

    const q = options.q?.trim() ?? "";
    const searchOr: Prisma.EmailCampaignRecipientWhereInput[] = q
      ? [
          { toEmail: { contains: q, mode: "insensitive" } },
          { user: { username: { contains: q, mode: "insensitive" } } },
          ...(q.length >= 8 ? [{ userId: q }] : []),
        ]
      : [];
    const where: Prisma.EmailCampaignRecipientWhereInput = {
      campaignId,
      ...(options.status ? { status: options.status } : {}),
      ...(searchOr.length > 0 ? { OR: searchOr } : {}),
    };

    const skip = (options.page - 1) * options.pageSize;
    const [items, total] = await Promise.all([
      this.database.emailCampaignRecipient.findMany({
        where,
        orderBy: [{ createdAt: "desc" }],
        skip,
        take: options.pageSize,
        include: {
          user: {
            select: {
              id: true,
              username: true,
              displayName: true,
              country: true,
            },
          },
        },
      }),
      this.database.emailCampaignRecipient.count({ where }),
    ]);

    return {
      items: items.map((row) => ({
        id: row.id,
        userId: row.userId,
        toEmail: row.toEmail,
        status: row.status,
        lastError: row.lastError,
        sentAt: row.sentAt?.toISOString() ?? null,
        createdAt: row.createdAt.toISOString(),
        username: row.user.username,
        displayName: row.user.displayName,
        country:
          (row.user.country ?? "").trim() === ""
            ? UNKNOWN_COUNTRY
            : row.user.country,
      })),
      page: options.page,
      pageSize: options.pageSize,
      total,
      pages: Math.max(1, Math.ceil(total / options.pageSize)),
    };
  }

  async createDraft(
    adminId: string,
    input: {
      name: string;
      subject: string;
      htmlBody: string;
      textBody: string;
      audienceInactiveDays: number;
      requireEmailVerified: boolean;
      audienceCountries?: string[];
      batchSize?: number;
      excludeEmailedWithinDays?: number;
    },
  ) {
    const row = await this.database.emailCampaign.create({
      data: {
        name: input.name.trim(),
        subject: input.subject.trim(),
        htmlBody: input.htmlBody.trim(),
        textBody: input.textBody.trim(),
        audienceInactiveDays: input.audienceInactiveDays,
        requireEmailVerified: input.requireEmailVerified,
        audienceCountries: normalizeCountries(input.audienceCountries),
        batchSize: clampBatchSize(input.batchSize),
        excludeEmailedWithinDays: Math.max(
          0,
          Math.trunc(input.excludeEmailedWithinDays ?? 0),
        ),
        status: EmailCampaignStatus.DRAFT,
        createdByAdminId: adminId,
      },
    });
    return presentEmailCampaign(row);
  }

  async launchCampaign(adminId: string, campaignId: string) {
    const campaign = await this.requireCampaign(campaignId);
    if (campaign.status !== EmailCampaignStatus.DRAFT) {
      throw new AppError(
        "INVALID_STATE",
        "Only draft campaigns can be launched",
        400,
      );
    }

    const claimed = await this.database.emailCampaign.updateMany({
      where: { id: campaignId, status: EmailCampaignStatus.DRAFT },
      data: {
        status: EmailCampaignStatus.QUEUED,
        queuedAt: new Date(),
        startedAt: new Date(),
        completedAt: null,
        sentCount: 0,
        failedCount: 0,
        skippedCount: 0,
        totalRecipients: 0,
      },
    });
    if (claimed.count !== 1) {
      throw new AppError("INVALID_STATE", "Campaign was already launched", 409);
    }

    try {
      await this.enqueueBatch(adminId, campaignId, "admin.email_campaign.launched");
    } catch (error: unknown) {
      await this.database.emailCampaign.updateMany({
        where: {
          id: campaignId,
          status: {
            in: [EmailCampaignStatus.QUEUED, EmailCampaignStatus.SENDING],
          },
        },
        data: {
          status: EmailCampaignStatus.FAILED,
          completedAt: new Date(),
        },
      });
      throw error instanceof AppError
        ? error
        : new AppError(
            "LAUNCH_FAILED",
            error instanceof Error
              ? `Campaign enqueue failed: ${error.message}`
              : "Campaign enqueue failed",
            500,
          );
    }

    return this.getCampaign(campaignId);
  }

  async continueCampaign(adminId: string, campaignId: string) {
    const campaign = await this.requireCampaign(campaignId);
    if (
      campaign.status !== EmailCampaignStatus.PAUSED &&
      campaign.status !== EmailCampaignStatus.COMPLETED
    ) {
      throw new AppError(
        "INVALID_STATE",
        "Only paused/completed campaigns with remaining audience can continue",
        400,
      );
    }

    const pending = await this.database.emailCampaignRecipient.count({
      where: {
        campaignId,
        status: EmailCampaignRecipientStatus.PENDING,
      },
    });
    if (pending > 0) {
      throw new AppError(
        "INVALID_STATE",
        "Wait for the current batch to finish before continuing",
        400,
      );
    }

    const remaining = await this.countRemainingForCampaign(campaign);
    if (remaining <= 0) {
      await this.database.emailCampaign.update({
        where: { id: campaignId },
        data: {
          status: EmailCampaignStatus.COMPLETED,
          completedAt: new Date(),
          matchedCount: campaign.totalRecipients,
        },
      });
      throw new AppError(
        "EMPTY_AUDIENCE",
        "No remaining users match this audience right now",
        400,
      );
    }

    const claimed = await this.database.emailCampaign.updateMany({
      where: {
        id: campaignId,
        status: {
          in: [EmailCampaignStatus.PAUSED, EmailCampaignStatus.COMPLETED],
        },
      },
      data: {
        status: EmailCampaignStatus.QUEUED,
        completedAt: null,
      },
    });
    if (claimed.count !== 1) {
      throw new AppError(
        "INVALID_STATE",
        "Campaign is no longer continueable",
        409,
      );
    }

    try {
      await this.enqueueBatch(
        adminId,
        campaignId,
        "admin.email_campaign.continued",
      );
    } catch (error: unknown) {
      await this.database.emailCampaign.updateMany({
        where: {
          id: campaignId,
          status: {
            in: [EmailCampaignStatus.QUEUED, EmailCampaignStatus.SENDING],
          },
        },
        data: {
          status: EmailCampaignStatus.PAUSED,
        },
      });
      throw error instanceof AppError
        ? error
        : new AppError(
            "CONTINUE_FAILED",
            error instanceof Error
              ? `Continue enqueue failed: ${error.message}`
              : "Continue enqueue failed",
            500,
          );
    }

    return this.getCampaign(campaignId);
  }

  async cancelCampaign(adminId: string, campaignId: string) {
    const campaign = await this.requireCampaign(campaignId);
    if (
      campaign.status !== EmailCampaignStatus.QUEUED &&
      campaign.status !== EmailCampaignStatus.SENDING &&
      campaign.status !== EmailCampaignStatus.DRAFT &&
      campaign.status !== EmailCampaignStatus.PAUSED
    ) {
      throw new AppError(
        "INVALID_STATE",
        "Campaign cannot be cancelled in its current state",
        400,
      );
    }

    await this.database.$transaction(async (tx) => {
      await tx.emailCampaign.update({
        where: { id: campaignId },
        data: {
          status: EmailCampaignStatus.CANCELLED,
          completedAt: new Date(),
        },
      });

      const pending = await tx.emailCampaignRecipient.findMany({
        where: {
          campaignId,
          status: EmailCampaignRecipientStatus.PENDING,
        },
        select: { id: true, emailJobId: true },
      });

      if (pending.length > 0) {
        await tx.emailCampaignRecipient.updateMany({
          where: {
            campaignId,
            status: EmailCampaignRecipientStatus.PENDING,
          },
          data: { status: EmailCampaignRecipientStatus.SKIPPED },
        });
        const jobIds = pending
          .map((row) => row.emailJobId)
          .filter((id): id is string => Boolean(id));
        if (jobIds.length > 0) {
          await tx.emailJob.updateMany({
            where: {
              id: { in: jobIds },
              status: {
                in: [EmailJobStatus.PENDING, EmailJobStatus.PROCESSING],
              },
            },
            data: {
              status: EmailJobStatus.FAILED,
              lastError: "Campaign cancelled",
              lockedAt: null,
            },
          });
        }
        await tx.emailCampaign.update({
          where: { id: campaignId },
          data: { skippedCount: { increment: pending.length } },
        });
      }

      await tx.auditLog.create({
        data: {
          actorType: "ADMIN",
          actorUserId: adminId,
          action: "admin.email_campaign.cancelled",
          resourceType: "email_campaign",
          resourceId: campaignId,
          metadata: {},
        },
      });
    });

    return this.getCampaign(campaignId);
  }

  async optOutFromMarketing(userId: string, token: string): Promise<void> {
    if (
      !verifyMarketingUnsubscribeToken(userId, token, this.encryptionSecret)
    ) {
      throw new AppError("INVALID_TOKEN", "Unsubscribe link is invalid", 400);
    }
    await this.database.user.updateMany({
      where: { id: userId },
      data: { marketingEmailOptOut: true },
    });
  }

  private async requireCampaign(campaignId: string): Promise<EmailCampaign> {
    const campaign = await this.database.emailCampaign.findUnique({
      where: { id: campaignId },
    });
    if (!campaign) {
      throw new AppError("NOT_FOUND", "Campaign not found", 404);
    }
    return campaign;
  }

  private audienceInputFromCampaign(campaign: EmailCampaign): CampaignAudienceInput {
    return {
      inactiveDays: campaign.audienceInactiveDays,
      requireEmailVerified: campaign.requireEmailVerified,
      countries: campaign.audienceCountries ?? [],
      excludeEmailedWithinDays: campaign.excludeEmailedWithinDays,
      batchSize: campaign.batchSize,
    };
  }

  private async countRemainingForCampaign(campaign: EmailCampaign): Promise<number> {
    return this.database.user.count({
      where: audienceWhere(this.audienceInputFromCampaign(campaign), {
        excludeCampaignId: campaign.id,
      }),
    });
  }

  private async recipientCountryBreakdown(
    campaignId: string,
  ): Promise<Array<{ country: string; count: number }>> {
    const rows = await this.database.$queryRaw<
      Array<{ country: string; count: bigint | number }>
    >`
      SELECT
        CASE
          WHEN btrim(u."country") = '' THEN ${UNKNOWN_COUNTRY}
          ELSE btrim(u."country")
        END AS country,
        COUNT(*)::int AS count
      FROM "email_campaign_recipients" r
      INNER JOIN "users" u ON u."id" = r."userId"
      WHERE r."campaignId" = ${campaignId}::uuid
      GROUP BY 1
      ORDER BY count DESC, country ASC
      LIMIT 80
    `;
    return rows.map((row) => ({
      country: row.country,
      count: Number(row.count),
    }));
  }

  private async enqueueBatch(
    adminId: string,
    campaignId: string,
    auditAction: string,
  ): Promise<number> {
    const campaign = await this.requireCampaign(campaignId);
    const batchSize = clampBatchSize(campaign.batchSize);
    const audience = this.audienceInputFromCampaign(campaign);

    const matchedCount = await this.database.user.count({
      where: audienceWhere(audience),
    });

    const users = await this.database.user.findMany({
      where: audienceWhere(audience, { excludeCampaignId: campaignId }),
      select: { id: true, email: true },
      orderBy: [{ lastSeenAt: "asc" }, { createdAt: "asc" }],
      take: batchSize,
    });

    if (users.length === 0) {
      await this.database.emailCampaign.update({
        where: { id: campaignId },
        data: {
          status: EmailCampaignStatus.COMPLETED,
          completedAt: new Date(),
          matchedCount,
        },
      });
      throw new AppError(
        "EMPTY_AUDIENCE",
        "No users match this audience right now",
        400,
      );
    }

    const now = new Date();
    const BATCH = 40;
    for (let offset = 0; offset < users.length; offset += BATCH) {
      const chunk = users.slice(offset, offset + BATCH);
      await this.database.$transaction(
        async (tx) => {
          for (const user of chunk) {
            const recipient = await tx.emailCampaignRecipient.create({
              data: {
                campaignId,
                userId: user.id,
                toEmail: user.email,
                status: EmailCampaignRecipientStatus.PENDING,
              },
            });

            const unsubscribeUrl = buildUnsubscribeUrl(
              this.publicWebOrigin,
              user.id,
              this.encryptionSecret,
            );
            const html = injectUnsubscribe(campaign.htmlBody, unsubscribeUrl);
            const text = `${campaign.textBody.trim()}\n\nUnsubscribe: ${unsubscribeUrl}`;

            const job = await tx.emailJob.create({
              data: {
                type: EmailJobType.MARKETING,
                toEmail: user.email,
                payload: {
                  campaignId,
                  recipientId: recipient.id,
                  userId: user.id,
                  subject: campaign.subject,
                  html,
                  text,
                },
                availableAt: now,
              },
            });

            await tx.emailCampaignRecipient.update({
              where: { id: recipient.id },
              data: { emailJobId: job.id },
            });
          }
        },
        { timeout: 60_000 },
      );
    }

    await this.database.$transaction(async (tx) => {
      await tx.emailCampaign.update({
        where: { id: campaignId },
        data: {
          status: EmailCampaignStatus.SENDING,
          matchedCount,
          totalRecipients: { increment: users.length },
          completedAt: null,
        },
      });
      await tx.auditLog.create({
        data: {
          actorType: "ADMIN",
          actorUserId: adminId,
          action: auditAction,
          resourceType: "email_campaign",
          resourceId: campaignId,
          metadata: {
            batchRecipients: users.length,
            matchedCount,
            batchSize,
          },
        },
      });
    });

    return users.length;
  }
}

function injectUnsubscribe(html: string, unsubscribeUrl: string): string {
  const footer = `<hr style="border:none;border-top:1px solid #333;margin:28px 0 16px"/><p style="font-size:12px;color:#a1a1aa;line-height:1.5">You received this because you have a Milox account. <a href="${unsubscribeUrl}" style="color:#c4b5fd">Unsubscribe from marketing emails</a>.</p>`;
  if (html.includes("</body>")) {
    return html.replace("</body>", `${footer}</body>`);
  }
  return `${html}${footer}`;
}

/** Called by email worker after a marketing job succeeds or fails. */
export async function markMarketingRecipientResult(
  database: PrismaClient,
  payload: {
    campaignId: string;
    recipientId: string;
  },
  result: { ok: true } | { ok: false; error: string },
): Promise<void> {
  await database.$transaction(async (tx) => {
    const recipient = await tx.emailCampaignRecipient.findUnique({
      where: { id: payload.recipientId },
    });
    if (!recipient || recipient.status !== EmailCampaignRecipientStatus.PENDING) {
      return;
    }

    if (result.ok) {
      await tx.emailCampaignRecipient.update({
        where: { id: recipient.id },
        data: {
          status: EmailCampaignRecipientStatus.SENT,
          sentAt: new Date(),
          lastError: null,
        },
      });
      await tx.emailCampaign.update({
        where: { id: payload.campaignId },
        data: { sentCount: { increment: 1 } },
      });
    } else {
      await tx.emailCampaignRecipient.update({
        where: { id: recipient.id },
        data: {
          status: EmailCampaignRecipientStatus.FAILED,
          lastError: result.error.slice(0, 1000),
        },
      });
      await tx.emailCampaign.update({
        where: { id: payload.campaignId },
        data: { failedCount: { increment: 1 } },
      });
    }

    const campaign = await tx.emailCampaign.findUnique({
      where: { id: payload.campaignId },
    });
    if (
      !campaign ||
      campaign.status === EmailCampaignStatus.CANCELLED ||
      campaign.status === EmailCampaignStatus.FAILED
    ) {
      return;
    }

    const pendingLeft = await tx.emailCampaignRecipient.count({
      where: {
        campaignId: payload.campaignId,
        status: EmailCampaignRecipientStatus.PENDING,
      },
    });
    if (pendingLeft > 0) return;

    // Batch finished — check whether more audience is still available.
    const remaining = await tx.user.count({
      where: audienceWhere(
        {
          inactiveDays: campaign.audienceInactiveDays,
          requireEmailVerified: campaign.requireEmailVerified,
          countries: campaign.audienceCountries ?? [],
          excludeEmailedWithinDays: campaign.excludeEmailedWithinDays,
        },
        { excludeCampaignId: payload.campaignId },
      ),
    });

    await tx.emailCampaign.update({
      where: { id: payload.campaignId },
      data:
        remaining > 0
          ? {
              status: EmailCampaignStatus.PAUSED,
              completedAt: null,
              matchedCount: campaign.totalRecipients + remaining,
            }
          : {
              status: EmailCampaignStatus.COMPLETED,
              completedAt: new Date(),
              matchedCount: campaign.totalRecipients,
            },
    });
  });
}
