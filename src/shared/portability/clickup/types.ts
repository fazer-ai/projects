// NOTE: The parts of ClickUp's API v2 the importer reads (docs/portability.md 6.2), typed from the
// reference (https://developer.clickup.com/reference) and its OpenAPI document. Every field is
// optional or nullable where the reference shows it absent on some objects: the parser reads them
// defensively, since a source format changes without notice.

export interface ClickUpUser {
  id: number | string;
  username?: string | null;
  email?: string | null;
  profilePicture?: string | null;
  initials?: string | null;
}

export interface ClickUpTeam {
  id: string;
  name?: string;
  members?: { user: ClickUpUser }[];
}

export interface ClickUpStatus {
  id?: string;
  status: string;
  type?: string | null;
  orderindex?: number | string | null;
  color?: string | null;
}

export interface ClickUpSpace {
  id: string;
  name: string;
  private?: boolean;
  color?: string | null;
  archived?: boolean;
  statuses?: ClickUpStatus[];
  members?: { user: ClickUpUser }[];
}

export interface ClickUpFolder {
  id: string;
  name: string;
  orderindex?: number;
  hidden?: boolean;
  archived?: boolean;
  override_statuses?: boolean;
  statuses?: ClickUpStatus[];
}

export interface ClickUpList {
  id: string;
  name: string;
  orderindex?: number;
  content?: string | null;
  archived?: boolean;
  override_statuses?: boolean;
  statuses?: ClickUpStatus[];
  folder?: { id: string; name?: string; hidden?: boolean } | null;
  space?: { id: string; name?: string } | null;
}

export interface ClickUpTag {
  name: string;
  tag_fg?: string | null;
  tag_bg?: string | null;
}

export interface ClickUpChecklistItem {
  id: string;
  name: string;
  orderindex?: number | string | null;
  resolved?: boolean;
  assignee?: ClickUpUser | null;
  parent?: string | null;
  children?: ClickUpChecklistItem[];
}

export interface ClickUpChecklist {
  id: string;
  name: string;
  orderindex?: number | string | null;
  items?: ClickUpChecklistItem[];
}

export interface ClickUpDependency {
  task_id: string;
  depends_on: string;
  type?: number;
}

export interface ClickUpLinkedTask {
  task_id: string;
  link_id: string;
}

export interface ClickUpCustomFieldOption {
  id: string;
  name?: string;
  label?: string;
  orderindex?: number | string;
}

export interface ClickUpCustomField {
  id: string;
  name: string;
  type: string;
  type_config?: { options?: ClickUpCustomFieldOption[] } | null;
  value?: unknown;
}

export interface ClickUpAttachment {
  id: string;
  title?: string | null;
  url: string;
  mimetype?: string | null;
  size?: number | null;
  date?: number | string | null;
  user?: ClickUpUser | null;
}

export interface ClickUpTask {
  id: string;
  name: string;
  text_content?: string | null;
  description?: string | null;
  markdown_description?: string | null;
  status: ClickUpStatus;
  orderindex?: string | number;
  date_created?: string | null;
  date_updated?: string | null;
  date_closed?: string | null;
  date_done?: string | null;
  archived?: boolean;
  creator?: ClickUpUser | null;
  assignees?: ClickUpUser[];
  group_assignees?: { id: string; name?: string }[];
  watchers?: ClickUpUser[];
  checklists?: ClickUpChecklist[];
  tags?: ClickUpTag[];
  parent?: string | null;
  priority?: { id?: string; priority?: string | null } | null;
  due_date?: string | null;
  start_date?: string | null;
  // NOTE: Whether the date carries a time of day. The reference shows it on a List and on the bodies
  // that write a task, never on a task it answers; read when present, see `apiDate` in parse.ts.
  due_date_time?: boolean | null;
  start_date_time?: boolean | null;
  points?: number | string | null;
  time_estimate?: number | string | null;
  time_spent?: number | string | null;
  custom_fields?: ClickUpCustomField[];
  dependencies?: ClickUpDependency[];
  linked_tasks?: ClickUpLinkedTask[];
  attachments?: ClickUpAttachment[];
  list?: { id: string; name?: string } | null;
  folder?: { id: string; name?: string; hidden?: boolean } | null;
  space?: { id: string } | null;
  url?: string;
}

// NOTE: A comment's rich text is a Quill delta: runs of text with inline attributes, and the line's
// block attributes on the newline run that ends it.
export interface ClickUpCommentSegment {
  text?: string;
  type?: string;
  attributes?: {
    bold?: boolean;
    italic?: boolean;
    strike?: boolean;
    code?: boolean;
    link?: string;
    header?: number;
    blockquote?: unknown;
    "code-block"?: unknown;
    list?: { list?: string } | string;
    // NOTE: How deep a list item sits under other items, 0 at the top.
    indent?: number;
    // NOTE: Not Quill's: the line goes on the item above instead of starting another (a line break
    // inside an item, or its text after a nested list).
    continues?: boolean;
  } | null;
  user?: ClickUpUser | null;
  emoticon?: { code?: string } | null;
}

export interface ClickUpComment {
  id: string;
  comment?: ClickUpCommentSegment[];
  comment_text?: string | null;
  user?: ClickUpUser | null;
  assignee?: ClickUpUser | null;
  date: string;
  reply_count?: string | number;
}
