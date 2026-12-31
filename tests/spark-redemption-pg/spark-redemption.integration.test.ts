import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { PrismaClient, type SocialStrikeKind } from "@prisma/client";
import EmbeddedPostgres from "embedded-postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { AppConfig } from "../../src/config/env.js";
import {
  getAdminSparkAbuseMonitor,
  listAdminSparkRedemptions,
} from "../../src/modules/admin/application/spark-redemption-admin.js";
import { StrikeService } from "../../src/modules/strikes/application/strike-service.js";
import { AppError } from "../../src/shared/errors/app-error.js";

const PG_PORT = 55439;
const PG_USER = "milox_test";
const PG_PASSWORD = "milox_test_password";
const PG_DB = "milox_spark_redeem_test";
const TEST_CONFIG = {
  API_PUBLIC_URL: "https://api.milox.in",
  JWT_ACCESS_SECRET: "spark-pg-test-secret-0123456789abcdefgh",
} as AppConfig;

describe("Spark redemption PostgreSQL integration & concurrency", () => {
  let pg: EmbeddedPostgres;
  let dataDir = "";
  let database: PrismaClient;
  let strikes: StrikeService;

  let recipientId = "";
  let senderActiveId = "";
  let senderSuspendedId = "";
  let senderBannedId = "";
  let senderBlockedId = "";
  let suspendedRecipientId = "";

  let approvedPostId = "";
  let authorDeletedPostId = "";
  let rejectedPostId = "";
  let adminHiddenPostId = "";
  let adminDeletedPostId = "";

  beforeAll(async () => {
    dataDir = mkdtempSync(path.join(os.tmpdir(), "milox-spark-pg-"));
    pg = new EmbeddedPostgres({
      databaseDir: dataDir,
      user: PG_USER,
      password: PG_PASSWORD,
      port: PG_PORT,
      persistent: false,
      initdbFlags: ["--encoding=UTF8", "--locale=C"],
    });
    await pg.initialise();
    await pg.start();
    await pg.createDatabase(PG_DB);

    const dbUrl = `postgresql://${PG_USER}:${PG_PASSWORD}@127.0.0.1:${PG_PORT}/${PG_DB}?schema=public`;
    execSync("npx prisma migrate deploy", {
      cwd: path.resolve(process.cwd()),
      env: { ...process.env, DATABASE_URL: dbUrl },
      stdio: "pipe",
    });

    database = new PrismaClient({
      datasources: { db: { url: dbUrl } },
    });
    await database.$connect();
    strikes = new StrikeService(database, TEST_CONFIG);

    recipientId = randomUUID();
    senderActiveId = randomUUID();
    senderSuspendedId = randomUUID();
    senderBannedId = randomUUID();
    senderBlockedId = randomUUID();
    suspendedRecipientId = randomUUID();

    const usersToCreate = [
      { id: recipientId, username: "recipient_one", status: "ACTIVE" as const, balance: 500 },
      { id: senderActiveId, username: "sender_active", status: "ACTIVE" as const, balance: 1000 },
      { id: senderSuspendedId, username: "sender_susp", status: "SUSPENDED" as const, balance: 1000 },
      { id: senderBannedId, username: "sender_ban", status: "BANNED" as const, balance: 1000 },
      { id: senderBlockedId, username: "sender_blk", status: "ACTIVE" as const, balance: 1000 },
      { id: suspendedRecipientId, username: "susp_recip", status: "SUSPENDED" as const, balance: 100 },
    ];

    for (const u of usersToCreate) {
      await database.user.create({
        data: {
          id: u.id,
          username: u.username,
          usernameNormalized: u.username.toLowerCase(),
          email: `${u.username}@test.milox.local`,
          emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
          passwordHash: "hash",
          ageRange: "AGE_25_28",
          gender: "OTHER",
          country: "India",
          status: u.status,
          role: "USER",
          wallet: {
            create: {
              balance: u.balance,
              lifetimeEarned: u.balance,
              lifetimeSpent: 0,
            },
          },
        },
      });
    }

    approvedPostId = randomUUID();
    authorDeletedPostId = randomUUID();
    rejectedPostId = randomUUID();
    adminHiddenPostId = randomUUID();
    adminDeletedPostId = randomUUID();

    await database.post.createMany({
      data: [
        {
          id: approvedPostId,
          authorId: recipientId,
          body: "Approved post",
          moderationState: "APPROVED",
          isHidden: false,
        },
        {
          id: authorDeletedPostId,
          authorId: recipientId,
          body: "Author self-deleted post",
          moderationState: "APPROVED",
          isHidden: true,
          deletedAt: new Date("2026-06-01T00:00:00Z"),
        },
        {
          id: rejectedPostId,
          authorId: recipientId,
          body: "Rejected post",
          moderationState: "REJECTED",
          isHidden: true,
        },
        {
          id: adminHiddenPostId,
          authorId: recipientId,
          body: "Admin hidden post",
          moderationState: "APPROVED",
          isHidden: true,
          deletedAt: null,
        },
        {
          id: adminDeletedPostId,
          authorId: recipientId,
          body: "Admin deleted post",
          moderationState: "APPROVED",
          isHidden: true,
          deletedAt: new Date("2026-06-01T00:00:00Z"),
          moderationReason: "Policy violation",
        },
      ],
    });

    // Block relationship created AFTER blocked sender already sent a Spark
    await database.block.create({
      data: {
        blockerId: recipientId,
        blockedId: senderBlockedId,
      },
    });
  }, 60_000);

  afterAll(async () => {
    try {
      await database?.$disconnect();
    } catch {
      /* ignore */
    }
    try {
      await pg?.stop();
    } catch {
      /* ignore */
    }
    if (dataDir) {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  async function seedSpark(opts: {
    senderId: string;
    recipientId: string;
    kind: SocialStrikeKind;
    pointsCharged: number;
    postId?: string | null;
    createdAt?: Date;
  }) {
    const id = randomUUID();
    await database.socialStrike.create({
      data: {
        id,
        senderId: opts.senderId,
        recipientId: opts.recipientId,
        kind: opts.kind,
        pointsCharged: opts.pointsCharged,
        postId: opts.postId ?? null,
        idempotencyKey: randomUUID(),
        ...(opts.createdAt ? { createdAt: opts.createdAt } : {}),
      },
    });
    const field = {
      FIRE: "fireStrikeCount",
      LOVE: "loveStrikeCount",
      LIGHTNING: "lightningStrikeCount",
      DIAMOND: "diamondStrikeCount",
      ROYAL: "royalStrikeCount",
    }[opts.kind];
    await database.user.update({
      where: { id: opts.recipientId },
      data: {
        strikeCount: { increment: 1 },
        [field]: { increment: 1 },
      },
    });
    return id;
  }

  it("supports all 5 types, historical prices, partial selection, eligibility rules, lifetime counters, and idempotency", async () => {
    // Eligible historical Sparks with custom pointsCharged to verify persisted pointsCharged is used
    const oldDate = new Date("2025-11-15T12:00:00Z");
    await seedSpark({ senderId: senderActiveId, recipientId, kind: "FIRE", pointsCharged: 5, createdAt: oldDate });
    await seedSpark({ senderId: senderActiveId, recipientId, kind: "FIRE", pointsCharged: 7, createdAt: oldDate }); // historical custom price
    await seedSpark({ senderId: senderActiveId, recipientId, kind: "LOVE", pointsCharged: 10, postId: approvedPostId });
    await seedSpark({ senderId: senderBlockedId, recipientId, kind: "LIGHTNING", pointsCharged: 15 }); // blocked sender AFTER paying -> eligible
    await seedSpark({ senderId: senderActiveId, recipientId, kind: "DIAMOND", pointsCharged: 25, postId: authorDeletedPostId }); // author self-delete -> eligible
    await seedSpark({ senderId: senderActiveId, recipientId, kind: "ROYAL", pointsCharged: 40 });

    // Ineligible Sparks (must remain unredeemed / excluded from payouts)
    await seedSpark({ senderId: senderSuspendedId, recipientId, kind: "FIRE", pointsCharged: 5 });
    await seedSpark({ senderId: senderBannedId, recipientId, kind: "ROYAL", pointsCharged: 40 });
    await seedSpark({ senderId: senderActiveId, recipientId, kind: "LOVE", pointsCharged: 10, postId: rejectedPostId });
    await seedSpark({ senderId: senderActiveId, recipientId, kind: "DIAMOND", pointsCharged: 25, postId: adminHiddenPostId });
    await seedSpark({ senderId: senderActiveId, recipientId, kind: "ROYAL", pointsCharged: 40, postId: adminDeletedPostId });

    const beforeProfile = await database.user.findUniqueOrThrow({
      where: { id: recipientId },
      select: {
        strikeCount: true,
        fireStrikeCount: true,
        loveStrikeCount: true,
        lightningStrikeCount: true,
        diamondStrikeCount: true,
        royalStrikeCount: true,
      },
    });

    // Summary reflects ONLY eligible Sparks (FIRE=12, LOVE=10, LIGHTNING=15, DIAMOND=25, ROYAL=40 => 102)
    const summary1 = await strikes.getRedeemableSummary(recipientId);
    expect(summary1).toMatchObject({
      redeemablePoints: 102,
      redeemableCount: 6,
      lifetimeRedeemedPoints: 0,
      walletBalance: 500,
    });

    // Partial redemption: FIRE + LOVE => 12 + 10 = 22 points
    const key1 = randomUUID();
    const redeem1 = await strikes.redeemSparks({
      userId: recipientId,
      kinds: ["FIRE", "LOVE"],
      idempotencyKey: key1,
    });
    expect(redeem1).toMatchObject({
      redeemedSparkCount: 3,
      creditedPoints: 22,
      walletBalance: 522,
      replayed: false,
      redeemedBreakdown: [
        { kind: "FIRE", count: 2, points: 12 },
        { kind: "LOVE", count: 1, points: 10 },
      ],
    });

    // Repeating same idempotency key returns original result without double credit
    const replay1 = await strikes.redeemSparks({
      userId: recipientId,
      kinds: ["FIRE", "LOVE"],
      idempotencyKey: key1,
    });
    expect(replay1).toEqual({
      ...redeem1,
      replayed: true,
    });

    // Unselected types remain redeemable (15 + 25 + 40 = 80)
    const summary2 = await strikes.getRedeemableSummary(recipientId);
    expect(summary2).toMatchObject({
      redeemablePoints: 80,
      redeemableCount: 3,
      lifetimeRedeemedPoints: 22,
      walletBalance: 522,
    });

    // Re-attempting FIRE with new key returns conflict (no eligible remaining)
    await expect(
      strikes.redeemSparks({
        userId: recipientId,
        kinds: ["FIRE"],
        idempotencyKey: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "NO_REDEEMABLE_SPARKS", statusCode: 409 });

    // Lifetime Spark display counters must remain completely unchanged
    const afterProfile = await database.user.findUniqueOrThrow({
      where: { id: recipientId },
      select: {
        strikeCount: true,
        fireStrikeCount: true,
        loveStrikeCount: true,
        lightningStrikeCount: true,
        diamondStrikeCount: true,
        royalStrikeCount: true,
      },
    });
    expect(afterProfile).toEqual(beforeProfile);

    // Suspended recipient cannot redeem
    await seedSpark({
      senderId: senderActiveId,
      recipientId: suspendedRecipientId,
      kind: "FIRE",
      pointsCharged: 5,
    });
    await expect(
      strikes.redeemSparks({
        userId: suspendedRecipientId,
        kinds: ["FIRE"],
        idempotencyKey: randomUUID(),
      }),
    ).rejects.toBeInstanceOf(AppError);

    // Wallet transaction & Admin report + abuse monitor verification
    const walletTxs = await database.walletTransaction.findMany({
      where: {
        walletUserId: recipientId,
        type: "STRIKE_REDEEM",
      },
    });
    expect(walletTxs).toHaveLength(1);
    expect(walletTxs[0]).toMatchObject({
      amount: 22,
      balanceAfter: 522,
      referenceType: "strike_redemption",
      referenceId: redeem1.redemptionId,
    });

    const adminReport = await listAdminSparkRedemptions(database, {
      page: 1,
      pageSize: 20,
      kind: "FIRE",
    });
    expect(adminReport.total).toBe(1);
    expect(adminReport.items[0]).toMatchObject({
      id: redeem1.redemptionId,
      creditedPoints: 22,
      sparkCount: 3,
      walletTransaction: {
        id: walletTxs[0]!.id,
        amount: 22,
      },
    });

    const abuseMonitor = await getAdminSparkAbuseMonitor(database, 7);
    expect(abuseMonitor.highVolumeRecipients.length).toBeGreaterThanOrEqual(1);
  });

  it("prevents double-redemption under concurrent identical and overlapping kind requests", async () => {
    const raceRecipient = randomUUID();
    await database.user.create({
      data: {
        id: raceRecipient,
        username: "race_recipient",
        usernameNormalized: "race_recipient",
        email: "race_recipient@test.milox.local",
        emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
        passwordHash: "hash",
        ageRange: "AGE_25_28",
        gender: "OTHER",
        country: "India",
        status: "ACTIVE",
        role: "USER",
        wallet: {
          create: { balance: 100, lifetimeEarned: 100, lifetimeSpent: 0 },
        },
      },
    });

    // Seed 2 FIRE (10), 2 LOVE (20), 1 ROYAL (40) => total 70
    await seedSpark({ senderId: senderActiveId, recipientId: raceRecipient, kind: "FIRE", pointsCharged: 5 });
    await seedSpark({ senderId: senderActiveId, recipientId: raceRecipient, kind: "FIRE", pointsCharged: 5 });
    await seedSpark({ senderId: senderActiveId, recipientId: raceRecipient, kind: "LOVE", pointsCharged: 10 });
    await seedSpark({ senderId: senderActiveId, recipientId: raceRecipient, kind: "LOVE", pointsCharged: 10 });
    await seedSpark({ senderId: senderActiveId, recipientId: raceRecipient, kind: "ROYAL", pointsCharged: 40 });

    // Launch two overlapping concurrent redemptions:
    // Request A wants FIRE + LOVE; Request B wants LOVE + ROYAL
    const [resA, resB] = await Promise.allSettled([
      strikes.redeemSparks({
        userId: raceRecipient,
        kinds: ["FIRE", "LOVE"],
        idempotencyKey: randomUUID(),
      }),
      strikes.redeemSparks({
        userId: raceRecipient,
        kinds: ["LOVE", "ROYAL"],
        idempotencyKey: randomUUID(),
      }),
    ]);

    expect(resA.status).toBe("fulfilled");
    expect(resB.status).toBe("fulfilled");
    if (resA.status !== "fulfilled" || resB.status !== "fulfilled") return;

    // Combined credited points must equal exactly 70 (LOVE must only be counted once!)
    const totalCredited = resA.value.creditedPoints + resB.value.creditedPoints;
    const totalSparks = resA.value.redeemedSparkCount + resB.value.redeemedSparkCount;
    expect(totalCredited).toBe(70);
    expect(totalSparks).toBe(5);

    const wallet = await database.wallet.findUniqueOrThrow({
      where: { userId: raceRecipient },
    });
    expect(wallet.balance).toBe(170);

    // Concurrent same-key requests when new Sparks arrive: exactly one redemption created
    await seedSpark({ senderId: senderActiveId, recipientId: raceRecipient, kind: "DIAMOND", pointsCharged: 25 });
    const sharedKey = randomUUID();
    const sameKeyResults = await Promise.all([
      strikes.redeemSparks({
        userId: raceRecipient,
        kinds: ["DIAMOND"],
        idempotencyKey: sharedKey,
      }),
      strikes.redeemSparks({
        userId: raceRecipient,
        kinds: ["DIAMOND"],
        idempotencyKey: sharedKey,
      }),
    ]);

    expect(sameKeyResults[0].redemptionId).toBe(sameKeyResults[1].redemptionId);
    const walletAfterSameKey = await database.wallet.findUniqueOrThrow({
      where: { userId: raceRecipient },
    });
    expect(walletAfterSameKey.balance).toBe(195);

    // Verify zero unredeemed Sparks left
    const finalSummary = await strikes.getRedeemableSummary(raceRecipient);
    expect(finalSummary.redeemablePoints).toBe(0);
    expect(finalSummary.redeemableCount).toBe(0);
    expect(finalSummary.lifetimeRedeemedPoints).toBe(95);
  });

  it("detects shared-IP senders across active and recent revoked sessions without timing out over heavy refresh history", async () => {
    const targetRecipient = randomUUID();
    const ipSenderA = randomUUID();
    const ipSenderB = randomUUID();
    for (const u of [
      { id: targetRecipient, username: "ip_target_recip" },
      { id: ipSenderA, username: "ip_sender_a" },
      { id: ipSenderB, username: "ip_sender_b" },
    ]) {
      await database.user.create({
        data: {
          id: u.id,
          username: u.username,
          usernameNormalized: u.username,
          email: `${u.username}@test.milox.local`,
          emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
          passwordHash: "hash",
          ageRange: "AGE_25_28",
          gender: "OTHER",
          country: "India",
          status: "ACTIVE",
          role: "USER",
          wallet: { create: { balance: 500, lifetimeEarned: 500, lifetimeSpent: 0 } },
        },
      });
    }

    const sharedHash = "a".repeat(64);
    const recentRevokedAt = new Date(Date.now() - 2 * 3_600_000);
    const oldRevokedAt = new Date(Date.now() - 45 * 86_400_000);
    const bulkSessions = [
      // Sender A has active session with sharedHash
      {
        userId: ipSenderA,
        tokenHash: randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, ""),
        familyId: randomUUID(),
        ipHash: sharedHash,
        expiresAt: new Date(Date.now() + 86_400_000),
        revokedAt: null,
      },
      // Sender B has a recently revoked session with sharedHash + 150 historical noise sessions
      {
        userId: ipSenderB,
        tokenHash: randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, ""),
        familyId: randomUUID(),
        ipHash: sharedHash,
        expiresAt: new Date(Date.now() + 86_400_000),
        revokedAt: recentRevokedAt,
      },
      ...Array.from({ length: 150 }, (_, idx) => ({
        userId: ipSenderB,
        tokenHash: `${idx.toString().padStart(8, "0")}${randomUUID().replace(/-/g, "")}`.slice(0, 64),
        familyId: randomUUID(),
        ipHash: `${idx.toString().padStart(4, "0")}${"b".repeat(60)}`,
        expiresAt: oldRevokedAt,
        revokedAt: oldRevokedAt,
      })),
    ];
    await database.refreshSession.createMany({ data: bulkSessions });

    await seedSpark({ senderId: ipSenderA, recipientId: targetRecipient, kind: "ROYAL", pointsCharged: 40 });
    await seedSpark({ senderId: ipSenderA, recipientId: targetRecipient, kind: "ROYAL", pointsCharged: 40 });
    await seedSpark({ senderId: ipSenderB, recipientId: targetRecipient, kind: "ROYAL", pointsCharged: 40 });
    await strikes.redeemSparks({
      userId: targetRecipient,
      kinds: ["ROYAL"],
      idempotencyKey: randomUUID(),
    });

    const monitor = await getAdminSparkAbuseMonitor(database, 7);
    const entry = monitor.highVolumeRecipients.find(
      (item) => item.userId === targetRecipient,
    );
    expect(entry).toBeDefined();
    expect(entry?.sharedIpSenders).toBe(2);
    expect(entry?.riskFlags).toContain("SHARED_IP_SENDERS");
  });
});
