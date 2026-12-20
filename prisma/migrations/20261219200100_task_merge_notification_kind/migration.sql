-- fazer-ai/projects#1241: a task someone follows was merged into another. Only notifications of that
-- kind carry the value: the preferences keep its channels in columns of their own.
ALTER TYPE "NotificationKind" ADD VALUE 'merged';
