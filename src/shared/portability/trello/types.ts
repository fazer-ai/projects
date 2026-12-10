// NOTE: The part of Trello's board JSON the parser reads (the export of menu > Print, export and
// share > Export as JSON, and the same shapes from the REST API: https://developer.atlassian.com/cloud/trello/rest/).
// Every field is optional where Trello leaves it out of some boards, so a parse never trusts its
// presence. Ids are Trello's 24-hex object ids, whose first 8 hex digits are the creation second.

export interface TrelloMember {
  id: string;
  username?: string;
  fullName?: string;
  avatarUrl?: string | null;
}

export interface TrelloLabel {
  id: string;
  name?: string;
  color?: string | null;
}

export interface TrelloList {
  id: string;
  name: string;
  closed?: boolean;
  pos?: number;
}

export interface TrelloAttachment {
  id: string;
  name?: string;
  url: string;
  isUpload?: boolean;
  mimeType?: string | null;
  bytes?: number | null;
  date?: string;
  idMember?: string | null;
}

export interface TrelloCheckItem {
  id: string;
  name: string;
  state: "complete" | "incomplete";
  pos?: number;
  idMember?: string | null;
  due?: string | null;
}

export interface TrelloChecklist {
  id: string;
  name: string;
  idCard: string;
  pos?: number;
  checkItems?: TrelloCheckItem[];
}

export interface TrelloCustomFieldOption {
  id: string;
  value?: { text?: string };
}

export interface TrelloCustomField {
  id: string;
  name: string;
  type: "text" | "number" | "date" | "checkbox" | "list";
  options?: TrelloCustomFieldOption[];
}

export interface TrelloCustomFieldItem {
  idCustomField: string;
  idValue?: string | null;
  value?: {
    text?: string;
    number?: string;
    date?: string;
    checked?: string;
  } | null;
}

export interface TrelloCard {
  id: string;
  name: string;
  desc?: string;
  idList: string;
  closed?: boolean;
  pos?: number;
  due?: string | null;
  start?: string | null;
  dueComplete?: boolean;
  idMembers?: string[];
  idLabels?: string[];
  idMembersVoted?: string[];
  shortLink?: string;
  shortUrl?: string;
  url?: string;
  dateLastActivity?: string;
  attachments?: TrelloAttachment[];
  customFieldItems?: TrelloCustomFieldItem[];
  stickers?: unknown[];
  cover?: {
    idAttachment?: string | null;
    color?: string | null;
    idUploadedBackground?: string | null;
  } | null;
  locationName?: string | null;
  coordinates?: unknown;
  pluginData?: unknown[];
}

export interface TrelloAction {
  id: string;
  type: string;
  date: string;
  idMemberCreator?: string;
  memberCreator?: TrelloMember;
  data?: {
    text?: string;
    dateLastEdited?: string;
    card?: { id: string };
  };
}

export interface TrelloBoard {
  id: string;
  name: string;
  desc?: string;
  url?: string;
  closed?: boolean;
  prefs?: { permissionLevel?: string };
  members?: TrelloMember[];
  labels?: TrelloLabel[];
  lists?: TrelloList[];
  cards?: TrelloCard[];
  checklists?: TrelloChecklist[];
  customFields?: TrelloCustomField[];
  actions?: TrelloAction[];
  pluginData?: unknown[];
}
