-- fazer-ai/projects#1671: many sign-in attempts came from one address, told to the instance operators
-- (docs/auth.md, "Bursts of attempts"). Only notifications of that kind carry the value: the preferences
-- keep its channels in columns of their own (the next migration).
ALTER TYPE "NotificationKind" ADD VALUE 'auth_burst';
