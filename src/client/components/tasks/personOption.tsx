import type { TFunction } from "i18next";
import { PersonAvatar } from "@/client/components/Avatar";
import type { PickerOption } from "@/client/components/tasks/PickerPopover";
import type { Person } from "@/client/lib/people";

// NOTE: a person or an agent as a `PickerPopover` row: people under one heading and agents under
// another (fazer-ai/projects#211), and whose agent it is on its own line.
export function personOption(person: Person, t: TFunction): PickerOption {
  const agent = person.kind === "AGENT";
  return {
    id: person.id,
    label: person.name ?? person.handle,
    section: agent
      ? t("people.sections.agents", "Agents")
      : t("people.sections.people", "People"),
    hint: `@${person.handle}`,
    leading: (
      <PersonAvatar
        name={person.name}
        handle={person.handle}
        kind={person.kind}
        avatarUrl={person.avatarUrl}
        owner={person.owner}
      />
    ),
    trailing: !agent
      ? undefined
      : person.owner
        ? t("markdown.mentions.agentOf", "agent of @{{owner}}", {
            owner: person.owner.handle,
          })
        : t("markdown.mentions.agent", "agent"),
  };
}
