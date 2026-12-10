// NOTE: Arbitrary fixed key for the transaction-scoped advisory lock every STRUCTURAL write takes
// (create, move, merge, delete). Each of them checks the tree and then writes, and the check is only
// true while nobody else reshapes it: two moves that each pass their cycle check against the same
// snapshot (A under B, B under A) would both commit and close a cycle, and a delete that found no
// children would commit next to a create that just added one. Tree writes are rare and short, so
// serializing them costs nothing measurable. Exported so the test can hold it from outside.
//
// Its own module so a writer outside this service (a CLI, which keeps its imports narrow) takes the same lock before it touches `projects`: the access trigger takes it after the
// row's foreign-key locks otherwise, and a move holding it while it waits on that row deadlocks
// (Codex r5 on fazer-ai/projects#213).
export const PROJECT_TREE_LOCK_KEY = 727_501;
