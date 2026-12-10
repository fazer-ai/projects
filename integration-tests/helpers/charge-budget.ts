// NOTE: fazer-ai/projects#804 (docs/saas.md, section 4.3). One replica of the app charging one
// person's request budget, run as a process of its own by `integration-tests/request-budget.test.ts`:
// `bun integration-tests/helpers/charge-budget.ts <orgId> <personId> <requests>`, with
// `AGENT_REQUESTS_PER_MIN_PER_PERSON` in its environment. Charges every request at once and prints how many were
// let through and how many refused, as JSON.
import { chargePersonRequest } from "@/api/features/usage/request-budget";
import systemPrisma, { systemPool } from "@/api/lib/system-prisma";

const [orgArg, personArg, countArg] = process.argv.slice(2);
const orgId = BigInt(orgArg as string);
const personId = BigInt(personArg as string);
const outcomes = await Promise.all(
  Array.from({ length: Number(countArg) }, () =>
    chargePersonRequest(orgId, personId),
  ),
);
const refused = outcomes.filter((o) => o.counted && o.refused).length;
const counted = outcomes.filter((o) => o.counted).length;
console.log(JSON.stringify({ counted, admitted: counted - refused, refused }));
await systemPrisma.$disconnect();
await systemPool.end();
process.exit(0);
