import { describe, expect, test } from "bun:test";
import {
  activityData,
  activityOrgId,
  type RecordActivityInput,
  USER_ACTION_SCOPE,
} from "@/api/features/core/activity/activity.data";
import { ACTIVITY_ACTIONS } from "@/shared/activity";

// NOTE: fazer-ai/projects#645 (docs/organizations.md, section 3.1). An activity is stored with the
// organization of the write, except an identity action on a person, which is no organization's.

describe("which organization an activity is stored in", () => {
  // NOTE: the bug this catches: a `USER` action added to the vocabulary with no line in the table,
  // which would be stored under whatever organization recorded it and show one organization's
  // administrators a profile change of a person who is also in another.
  test("every USER action of the vocabulary is classified", () => {
    const unclassified = ACTIVITY_ACTIONS.USER.filter(
      (action) => !(action in USER_ACTION_SCOPE),
    );
    expect(unclassified).toEqual([]);
    expect(Object.keys(USER_ACTION_SCOPE).sort()).toEqual(
      [...ACTIVITY_ACTIONS.USER].sort(),
    );
  });

  test("a profile or an agent's name is the identity's, a key and joining are its organization's", () => {
    expect(USER_ACTION_SCOPE).toEqual({
      "user.created": "identity",
      "user.updated": "identity",
      "agent.created": "identity",
      "agent.updated": "identity",
      "api_key.created": "organization",
      "api_key.revoked": "organization",
      "member.joined": "organization",
    });
  });

  const base = { entityId: 1n, actorId: 2n, actorVia: "WEB" as const };

  test("an identity action stores no organization, even one slipped in by a cast", () => {
    const input = {
      ...base,
      entityType: "USER",
      action: "user.updated",
      orgId: 7n,
    } as unknown as RecordActivityInput;
    expect(activityOrgId(input)).toBeNull();
    expect(activityData(input).orgId).toBeNull();
  });

  test("a key's activity on a person and any other entity's store the write's organization", () => {
    expect(
      activityData({
        ...base,
        entityType: "USER",
        action: "api_key.created",
        orgId: 7n,
      }).orgId,
    ).toBe(7n);
    expect(
      activityData({
        ...base,
        entityType: "TASK",
        action: "task.created",
        orgId: 9n,
      }).orgId,
    ).toBe(9n);
  });
});
