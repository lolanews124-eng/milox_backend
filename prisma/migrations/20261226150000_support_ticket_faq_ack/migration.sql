-- Users must confirm they read the FAQ before a support ticket is created.
ALTER TABLE "support_tickets"
ADD COLUMN "faqAcknowledgedAt" TIMESTAMP(3);
