-- fazer-ai/projects#1374: the team answered a bug report or moved its status, told to whoever sent it
-- (docs/bug-reports.md). Only notifications of that kind carry the value: the preferences keep its
-- channels in columns of their own (the next migration).
ALTER TYPE "NotificationKind" ADD VALUE 'bug_report_update';
