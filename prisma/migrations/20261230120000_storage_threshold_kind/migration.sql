-- fazer-ai/projects#843: the organization's storage is filling up, told to its owners and admins
-- (docs/notifications.md). Only notifications of that kind carry the value: the preferences keep its
-- channels in columns of their own (the next migration).
ALTER TYPE "NotificationKind" ADD VALUE 'storage_threshold';
