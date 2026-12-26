-- Strike activity alerts use a dedicated notification type.
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'NEW_STRIKE';
