import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  SignJWT,
  createRemoteJWKSet,
  importPKCS8,
  jwtVerify,
} from "jose";

import type { AppConfig } from "../../../config/env.js";
import { AppError } from "../../../shared/errors/app-error.js";

export interface GooglePlayServiceAccount {
  clientEmail: string;
  privateKey: string;
  projectId: string | null;
}

export interface GooglePlayProductPurchase {
  orderId?: string | undefined;
  purchaseTimeMillis?: string | undefined;
  purchaseState?: number | undefined; // 0: Purchased, 1: Canceled, 2: Pending
  consumptionState?: number | undefined; // 0: Yet to be consumed, 1: Consumed
  acknowledgementState?: number | undefined; // 0: Yet to be acknowledged, 1: Acknowledged
  obfuscatedExternalAccountId?: string | undefined;
  obfuscatedExternalProfileId?: string | undefined;
  regionCode?: string | undefined;
  purchaseType?: number | undefined; // 0: Test, 1: Promo, 2: Rewarded
}

export interface GooglePlaySubscriptionLineItem {
  productId?: string | undefined;
  expiryTime?: string | undefined;
  autoRenewingPlan?: {
    autoRenewEnabled?: boolean | undefined;
    recurringPrice?: { currencyCode?: string | undefined; units?: string | undefined; nanos?: number | undefined } | undefined;
  } | undefined;
  prepaidPlan?: {
    allowExtendAfterTime?: string | undefined;
  } | undefined;
  offerDetails?: {
    basePlanId?: string | undefined;
    offerId?: string | undefined;
  } | undefined;
}

export interface GooglePlaySubscriptionPurchaseV2 {
  kind?: string | undefined;
  startTime?: string | undefined;
  regionCode?: string | undefined;
  subscriptionState?: string | undefined;
  latestOrderId?: string | undefined;
  acknowledgementState?: string | undefined;
  externalAccountIdentifiers?: {
    obfuscatedExternalAccountId?: string | undefined;
    obfuscatedExternalProfileId?: string | undefined;
  } | undefined;
  canceledStateContext?: Record<string, unknown> | undefined;
  testPurchase?: Record<string, unknown> | undefined;
  lineItems?: GooglePlaySubscriptionLineItem[] | undefined;
}

export interface GooglePlayVoidedPurchase {
  purchaseToken?: string | undefined;
  orderId?: string | undefined;
  purchaseTimeMillis?: string | undefined;
  voidedTimeMillis?: string | undefined;
  voidedSource?: number | undefined;
  voidedReason?: number | undefined;
}

export interface GooglePlayBillingGateway {
  isConfigured(): boolean;
  getStatus(): {
    enabled: boolean;
    configured: boolean;
    packageName: string;
    credentialSource: "file" | "env" | "none";
    rtdnVerificationConfigured: boolean;
  };
  getProductPurchase(
    packageName: string,
    productId: string,
    purchaseToken: string,
  ): Promise<GooglePlayProductPurchase>;
  acknowledgeProductPurchase(
    packageName: string,
    productId: string,
    purchaseToken: string,
  ): Promise<void>;
  consumeProductPurchase(
    packageName: string,
    productId: string,
    purchaseToken: string,
  ): Promise<void>;
  getSubscriptionPurchaseV2(
    packageName: string,
    purchaseToken: string,
  ): Promise<GooglePlaySubscriptionPurchaseV2>;
  acknowledgeSubscriptionPurchase(
    packageName: string,
    productId: string,
    purchaseToken: string,
  ): Promise<void>;
  listVoidedPurchases(
    packageName: string,
    startTimeMillis?: number,
    endTimeMillis?: number,
  ): Promise<GooglePlayVoidedPurchase[]>;
  verifyPubSubOidcToken(authHeader: string | undefined): Promise<{ email: string }>;
}

const GOOGLE_JWKS = createRemoteJWKSet(
  new URL("https://www.googleapis.com/oauth2/v3/certs"),
);

export class GooglePlayClient implements GooglePlayBillingGateway {
  private cachedToken: { value: string; expiresAt: number } | null = null;
  private cachedKeyKey = "";
  private cachedCredentials: {
    source: "file" | "env" | "none";
    account: GooglePlayServiceAccount | null;
  } | null = null;

  constructor(private readonly config: AppConfig) {}

  isConfigured(): boolean {
    if (!this.config.GOOGLE_PLAY_BILLING_ENABLED) return false;
    return Boolean(this.loadCredentials().account);
  }

  getStatus() {
    const loaded = this.loadCredentials();
    return {
      enabled: this.config.GOOGLE_PLAY_BILLING_ENABLED,
      configured: Boolean(this.config.GOOGLE_PLAY_BILLING_ENABLED && loaded.account),
      packageName: this.config.GOOGLE_PLAY_PACKAGE_NAME,
      credentialSource: loaded.source,
      rtdnVerificationConfigured: Boolean(
        this.config.GOOGLE_PLAY_RTDN_AUDIENCE.trim() &&
          this.config.GOOGLE_PLAY_RTDN_SERVICE_ACCOUNT_EMAIL.trim(),
      ),
    };
  }

  private loadCredentials(): {
    source: "file" | "env" | "none";
    account: GooglePlayServiceAccount | null;
  } {
    const envRaw = this.config.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON.trim();
    const pathRaw = this.config.GOOGLE_PLAY_SERVICE_ACCOUNT_PATH.trim();
    const cacheKey = `${pathRaw}::${envRaw.length}`;
    if (this.cachedCredentials && this.cachedKeyKey === cacheKey) {
      return this.cachedCredentials;
    }

    let source: "file" | "env" | "none" = "none";
    let parsedJson: Record<string, unknown> | null = null;

    if (envRaw) {
      try {
        parsedJson = JSON.parse(envRaw) as Record<string, unknown>;
        source = "env";
      } catch {
        parsedJson = null;
      }
    } else if (pathRaw) {
      const resolvedPath = resolve(process.cwd(), pathRaw);
      if (existsSync(resolvedPath)) {
        try {
          parsedJson = JSON.parse(
            readFileSync(resolvedPath, "utf8"),
          ) as Record<string, unknown>;
          source = "file";
        } catch {
          parsedJson = null;
        }
      }
    }

    const clientEmail =
      typeof parsedJson?.client_email === "string"
        ? parsedJson.client_email.trim()
        : "";
    const privateKey =
      typeof parsedJson?.private_key === "string"
        ? parsedJson.private_key.replace(/\\n/g, "\n").trim()
        : "";
    const projectId =
      typeof parsedJson?.project_id === "string"
        ? parsedJson.project_id.trim()
        : null;

    const account =
      clientEmail && privateKey
        ? { clientEmail, privateKey, projectId }
        : null;

    this.cachedKeyKey = cacheKey;
    this.cachedCredentials = { source: account ? source : "none", account };
    return this.cachedCredentials;
  }

  private async accessToken(): Promise<string> {
    if (!this.config.GOOGLE_PLAY_BILLING_ENABLED) {
      throw new AppError(
        "GOOGLE_PLAY_DISABLED",
        "Google Play Billing is disabled",
        503,
      );
    }
    const { account } = this.loadCredentials();
    if (!account) {
      throw new AppError(
        "GOOGLE_PLAY_NOT_CONFIGURED",
        "Google Play service account credentials are not configured yet",
        503,
      );
    }
    if (this.cachedToken && this.cachedToken.expiresAt > Date.now() + 60_000) {
      return this.cachedToken.value;
    }

    const signingKey = await importPKCS8(account.privateKey, "RS256");
    const assertion = await new SignJWT({
      scope: "https://www.googleapis.com/auth/androidpublisher",
    })
      .setProtectedHeader({ alg: "RS256", typ: "JWT" })
      .setIssuer(account.clientEmail)
      .setSubject(account.clientEmail)
      .setAudience("https://oauth2.googleapis.com/token")
      .setIssuedAt()
      .setExpirationTime("55m")
      .sign(signingKey);

    const response = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion,
      }).toString(),
    });
    const json = (await response.json().catch(() => ({}))) as {
      access_token?: string;
      expires_in?: number;
      error?: string;
      error_description?: string;
    };
    if (!response.ok || !json.access_token) {
      throw new AppError(
        "GOOGLE_PLAY_CONFIG_ERROR",
        json.error_description || json.error || "Google Play OAuth token request failed",
        502,
      );
    }
    this.cachedToken = {
      value: json.access_token,
      expiresAt: Date.now() + (json.expires_in ?? 3300) * 1000,
    };
    return this.cachedToken.value;
  }

  private async request<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    const token = await this.accessToken();
    const init: RequestInit = {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    };
    const response = await fetch(
      `https://androidpublisher.googleapis.com/androidpublisher/v3${path}`,
      init,
    );
    if (response.status === 204) {
      return undefined as T;
    }
    const text = await response.text();
    let json: Record<string, unknown> = {};
    try {
      json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      json = {};
    }
    if (!response.ok) {
      const errObj =
        typeof json.error === "object" && json.error
          ? (json.error as { message?: string; status?: string })
          : undefined;
      const msg = errObj?.message || `Google Play API returned ${response.status}`;
      if (response.status === 400 || response.status === 404 || response.status === 410) {
        throw new AppError("GOOGLE_PLAY_TOKEN_INVALID", msg, 400);
      }
      if (response.status === 401 || response.status === 403) {
        throw new AppError("GOOGLE_PLAY_CONFIG_ERROR", msg, 502);
      }
      throw new AppError("GOOGLE_PLAY_API_ERROR", msg, 502);
    }
    return json as T;
  }

  getProductPurchase(
    packageName: string,
    productId: string,
    purchaseToken: string,
  ): Promise<GooglePlayProductPurchase> {
    return this.request<GooglePlayProductPurchase>(
      "GET",
      `/applications/${encodeURIComponent(packageName)}/purchases/products/${encodeURIComponent(productId)}/tokens/${encodeURIComponent(purchaseToken)}`,
    );
  }

  async acknowledgeProductPurchase(
    packageName: string,
    productId: string,
    purchaseToken: string,
  ): Promise<void> {
    await this.request<void>(
      "POST",
      `/applications/${encodeURIComponent(packageName)}/purchases/products/${encodeURIComponent(productId)}/tokens/${encodeURIComponent(purchaseToken)}:acknowledge`,
      {},
    );
  }

  async consumeProductPurchase(
    packageName: string,
    productId: string,
    purchaseToken: string,
  ): Promise<void> {
    await this.request<void>(
      "POST",
      `/applications/${encodeURIComponent(packageName)}/purchases/products/${encodeURIComponent(productId)}/tokens/${encodeURIComponent(purchaseToken)}:consume`,
      {},
    );
  }

  getSubscriptionPurchaseV2(
    packageName: string,
    purchaseToken: string,
  ): Promise<GooglePlaySubscriptionPurchaseV2> {
    return this.request<GooglePlaySubscriptionPurchaseV2>(
      "GET",
      `/applications/${encodeURIComponent(packageName)}/purchases/subscriptionsv2/tokens/${encodeURIComponent(purchaseToken)}`,
    );
  }

  async acknowledgeSubscriptionPurchase(
    packageName: string,
    productId: string,
    purchaseToken: string,
  ): Promise<void> {
    await this.request<void>(
      "POST",
      `/applications/${encodeURIComponent(packageName)}/purchases/subscriptions/${encodeURIComponent(productId)}/tokens/${encodeURIComponent(purchaseToken)}:acknowledge`,
      {},
    );
  }

  async listVoidedPurchases(
    packageName: string,
    startTimeMillis?: number,
    endTimeMillis?: number,
  ): Promise<GooglePlayVoidedPurchase[]> {
    const params = new URLSearchParams();
    if (startTimeMillis !== undefined) params.set("startTime", String(startTimeMillis));
    if (endTimeMillis !== undefined) params.set("endTime", String(endTimeMillis));
    params.set("type", "1"); // include both one-time & subscription voids
    const query = params.toString();
    const res = await this.request<{ voidedPurchases?: GooglePlayVoidedPurchase[] }>(
      "GET",
      `/applications/${encodeURIComponent(packageName)}/purchases/voidedpurchases${query ? `?${query}` : ""}`,
    );
    return res.voidedPurchases ?? [];
  }

  async verifyPubSubOidcToken(authHeader: string | undefined): Promise<{ email: string }> {
    const expectedAudience = this.config.GOOGLE_PLAY_RTDN_AUDIENCE.trim();
    const expectedEmail = this.config.GOOGLE_PLAY_RTDN_SERVICE_ACCOUNT_EMAIL.trim().toLowerCase();
    if (!expectedAudience || !expectedEmail) {
      throw new AppError(
        "GOOGLE_PLAY_RTDN_NOT_CONFIGURED",
        "Google Play RTDN verification is not configured",
        503,
      );
    }
    const bearer = (authHeader ?? "").trim();
    if (!bearer.toLowerCase().startsWith("bearer ")) {
      throw new AppError("GOOGLE_PLAY_RTDN_UNAUTHORIZED", "Missing Pub/Sub OIDC token", 401);
    }
    const jwt = bearer.slice(7).trim();
    if (!jwt) {
      throw new AppError("GOOGLE_PLAY_RTDN_UNAUTHORIZED", "Empty Pub/Sub OIDC token", 401);
    }
    let email = "";
    let emailVerified = false;
    try {
      const verified = await jwtVerify(jwt, GOOGLE_JWKS, {
        issuer: ["https://accounts.google.com", "accounts.google.com"],
        audience: expectedAudience,
      });
      email =
        typeof verified.payload.email === "string"
          ? verified.payload.email.trim().toLowerCase()
          : "";
      emailVerified = verified.payload.email_verified === true;
    } catch {
      throw new AppError("GOOGLE_PLAY_RTDN_UNAUTHORIZED", "Invalid Pub/Sub OIDC token", 401);
    }
    if (!email || !emailVerified || email !== expectedEmail) {
      throw new AppError("GOOGLE_PLAY_RTDN_UNAUTHORIZED", "Pub/Sub service account mismatch", 403);
    }
    return { email };
  }
}
