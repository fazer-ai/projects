// NOTE: The shapes the Asana importer reads, as the API reference documents them
// (developers.asana.com/reference): every object is a `gid` and the `opt_fields` the reader asks for,
// so every field is optional and read defensively.

export interface AsanaCompact {
  gid: string;
  name?: string | null;
  resource_type?: string;
}

export interface AsanaUser extends AsanaCompact {
  email?: string | null;
  photo?: { image_60x60?: string | null } | null;
}

export interface AsanaTeam extends AsanaCompact {}

export interface AsanaProject extends AsanaCompact {
  notes?: string | null;
  html_notes?: string | null;
  color?: string | null;
  archived?: boolean;
  team?: AsanaTeam | null;
  workspace?: AsanaCompact | null;
  // NOTE: `public_to_workspace`, `private_to_team` or `private`; `public` is its deprecated twin.
  privacy_setting?: string | null;
  public?: boolean | null;
  members?: AsanaUser[] | null;
}

export interface AsanaSection extends AsanaCompact {}

export interface AsanaTag extends AsanaCompact {
  color?: string | null;
}

export interface AsanaMembership {
  project?: AsanaCompact | null;
  section?: AsanaCompact | null;
}

export interface AsanaEnumOption {
  gid?: string;
  name?: string | null;
  color?: string | null;
}

export interface AsanaCustomField extends AsanaCompact {
  type?: string | null;
  resource_subtype?: string | null;
  display_value?: string | null;
  enum_value?: AsanaEnumOption | null;
  multi_enum_values?: AsanaEnumOption[] | null;
  text_value?: string | null;
  number_value?: number | null;
}

export interface AsanaTask extends AsanaCompact {
  resource_subtype?: string | null;
  approval_status?: string | null;
  html_notes?: string | null;
  notes?: string | null;
  completed?: boolean;
  completed_at?: string | null;
  created_at?: string | null;
  due_on?: string | null;
  due_at?: string | null;
  start_on?: string | null;
  start_at?: string | null;
  assignee?: AsanaUser | null;
  followers?: AsanaUser[] | null;
  tags?: AsanaTag[] | null;
  parent?: AsanaCompact | null;
  memberships?: AsanaMembership[] | null;
  dependencies?: AsanaCompact[] | null;
  dependents?: AsanaCompact[] | null;
  custom_fields?: AsanaCustomField[] | null;
  num_subtasks?: number | null;
  created_by?: AsanaUser | null;
}

export interface AsanaStory extends AsanaCompact {
  resource_subtype?: string | null;
  type?: string | null;
  text?: string | null;
  html_text?: string | null;
  created_at?: string | null;
  created_by?: AsanaUser | null;
  likes?: { user?: AsanaUser | null }[] | null;
}

export interface AsanaAttachment extends AsanaCompact {
  host?: string | null;
  download_url?: string | null;
  view_url?: string | null;
  permanent_url?: string | null;
  size?: number | null;
  created_at?: string | null;
  // NOTE: Not Asana's: the reader writes the hash of the bytes it staged, so the model names the file.
  sha256?: string | null;
}

// NOTE: Every list answer of the API: one page of `data`, and `next_page` with the offset of the next
// one, or null on the last.
export interface AsanaPage<T> {
  data: T[];
  next_page?: { offset?: string | null } | null;
}

// NOTE: What the reader hands the parser: the projects asked for in order, each with its sections and
// tasks (subtasks included, each task once per project it was read from), the stories and attachments
// by task gid, and the bytes of each Asana-hosted attachment fetched right after it was listed.
export interface AsanaRead {
  workspace?: AsanaCompact | null;
  projects: {
    project: AsanaProject;
    sections: AsanaSection[];
    tasks: AsanaTask[];
  }[];
  stories: Record<string, AsanaStory[]>;
  attachments: Record<string, AsanaAttachment[]>;
}
