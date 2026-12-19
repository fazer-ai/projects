-- fazer-ai/projects#1251: a bug report arrived, told to the instance operators in the app
-- (docs/bug-reports.md). Only notifications of that kind carry the value: the preferences keep its
-- channels in columns of their own (the next migration), so no row an older version reads for every
-- person holds it.
ALTER TYPE "NotificationKind" ADD VALUE 'bug_report';
