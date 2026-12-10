// Synthetic Trello boards for the parser's tests (docs/portability.md 6.5): invented from the shapes
// Trello documents, never from a real export. `trelloBoard()` holds one of every row of the table in
// section 6.1, each loss included; `trelloBoard({ actions: n })` pads the file's actions to n.

import type {
  TrelloAction,
  TrelloBoard,
  TrelloCard,
} from "@/shared/portability/trello/types";

// NOTE: Trello ids are 24 hex digits whose first 8 are the creation second. These start at
// 2026-01-05T12:00:00Z (0x695ba7c0) and count up.
const BASE = 0x695ba7c0;
export const tid = (n: number) =>
  `${(BASE + n).toString(16).padStart(8, "0")}${n.toString(16).padStart(16, "0")}`;

export const IDS = {
  board: tid(1),
  ana: tid(2),
  bruno: tid(3),
  listTodo: tid(10),
  listDoing: tid(11),
  listOld: tid(12),
  labelRed: tid(20),
  labelNameless: tid(21),
  labelBlackDark: tid(22),
  plain: tid(100),
  long: tid(101),
  checklist: tid(102),
  attachments: tid(103),
  linked: tid(104),
  archived: tid(105),
  inArchivedList: tid(106),
  extras: tid(107),
  dueComplete: tid(108),
  fieldDefText: tid(30),
  fieldDefList: tid(31),
  fieldDefCheck: tid(32),
  fieldOption: tid(33),
  checklistA: tid(40),
  upload: tid(50),
  link: tid(51),
  cardLink: tid(52),
  comment1: tid(60),
  comment2: tid(61),
  createCard: tid(62),
};

const card = (id: string, over: Partial<TrelloCard>): TrelloCard => ({
  id,
  name: `Cartão ${id.slice(-4)}`,
  desc: "",
  idList: IDS.listTodo,
  closed: false,
  pos: Number.parseInt(id.slice(-4), 16),
  due: null,
  start: null,
  dueComplete: false,
  idMembers: [],
  idLabels: [],
  idMembersVoted: [],
  shortLink: `sl${id.slice(-6)}`,
  attachments: [],
  customFieldItems: [],
  ...over,
});

export function trelloBoard(options: { actions?: number } = {}): TrelloBoard {
  const comments: TrelloAction[] = [
    {
      id: IDS.comment1,
      type: "commentCard",
      date: "2026-01-06T10:00:00.000Z",
      idMemberCreator: IDS.bruno,
      memberCreator: {
        id: IDS.bruno,
        username: "brunoexemplo",
        fullName: "Bruno Exemplo",
      },
      data: { text: "Comentário de **exemplo**.", card: { id: IDS.plain } },
    },
    {
      id: IDS.comment2,
      type: "commentCard",
      date: "2026-01-07T10:00:00.000Z",
      idMemberCreator: IDS.ana,
      memberCreator: {
        id: IDS.ana,
        username: "anaexemplo",
        fullName: "Ana Exemplo",
      },
      data: {
        text: "Editado depois.",
        dateLastEdited: "2026-01-07T11:00:00.000Z",
        card: { id: IDS.plain },
      },
    },
    {
      id: IDS.createCard,
      type: "createCard",
      date: "2026-01-05T12:01:40.000Z",
      idMemberCreator: IDS.ana,
      data: { card: { id: IDS.plain } },
    },
  ];
  const padding: TrelloAction[] = [];
  for (let i = comments.length; i < (options.actions ?? comments.length); i++) {
    padding.push({
      id: tid(10_000 + i),
      type: "updateCard",
      date: "2026-01-04T00:00:00.000Z",
      idMemberCreator: IDS.ana,
      data: { card: { id: IDS.plain } },
    });
  }
  return {
    id: IDS.board,
    name: "Lançamento de exemplo",
    desc: "Board inventado para os testes.",
    closed: false,
    prefs: { permissionLevel: "private" },
    members: [
      {
        id: IDS.ana,
        username: "anaexemplo",
        fullName: "Ana Exemplo",
        avatarUrl: "https://trello-members.s3.amazonaws.com/x/ana",
      },
      {
        id: IDS.bruno,
        username: "brunoexemplo",
        fullName: "Bruno Exemplo",
        avatarUrl: null,
      },
    ],
    labels: [
      { id: IDS.labelRed, name: "urgente", color: "red" },
      { id: IDS.labelNameless, name: "", color: "sky" },
      { id: IDS.labelBlackDark, name: "", color: "black_dark" },
    ],
    lists: [
      { id: IDS.listTodo, name: "A fazer", closed: false, pos: 1 },
      { id: IDS.listDoing, name: "Fazendo", closed: false, pos: 2 },
      { id: IDS.listOld, name: "Antigo", closed: true, pos: 3 },
    ],
    customFields: [
      { id: IDS.fieldDefText, name: "Cliente", type: "text" },
      {
        id: IDS.fieldDefList,
        name: "Fase",
        type: "list",
        options: [{ id: IDS.fieldOption, value: { text: "Piloto" } }],
      },
      { id: IDS.fieldDefCheck, name: "Aprovado", type: "checkbox" },
    ],
    checklists: [
      {
        id: IDS.checklistA,
        name: "Passos",
        idCard: IDS.checklist,
        pos: 1,
        checkItems: [
          { id: tid(41), name: "Primeiro", state: "complete", pos: 1 },
          {
            id: tid(42),
            name: "Segundo",
            state: "incomplete",
            pos: 2,
            idMember: IDS.bruno,
            due: "2026-02-01T12:00:00.000Z",
          },
        ],
      },
    ],
    cards: [
      card(IDS.plain, {
        name: "Revisar o contrato de exemplo",
        desc: "Texto em **markdown**.",
        due: "2026-01-10T02:30:00.000Z",
        start: "2026-01-08T15:00:00.000Z",
        idMembers: [IDS.ana, IDS.bruno],
        idLabels: [IDS.labelRed, IDS.labelNameless],
        dateLastActivity: "2026-01-07T11:00:00.000Z",
      }),
      card(IDS.long, { name: `Título longo ${"x".repeat(600)}` }),
      card(IDS.checklist, { name: "Com checklist", desc: "Antes da lista." }),
      card(IDS.attachments, {
        name: "Com anexos",
        attachments: [
          {
            id: IDS.upload,
            name: "nota.txt",
            url: `https://trello.com/1/cards/${IDS.attachments}/attachments/${IDS.upload}/download/nota.txt`,
            isUpload: true,
            mimeType: "text/plain",
            bytes: 12,
            date: "2026-01-06T09:00:00.000Z",
            idMember: IDS.ana,
          },
          {
            id: IDS.link,
            name: "Site de exemplo",
            url: "https://example.com/pagina",
            isUpload: false,
          },
          {
            id: IDS.cardLink,
            name: "Outro cartão",
            url: `https://trello.com/c/sl${IDS.linked.slice(-6)}/titulo`,
            isUpload: false,
          },
        ],
        customFieldItems: [
          {
            idCustomField: IDS.fieldDefText,
            value: { text: "Cliente | Exemplo" },
          },
          { idCustomField: IDS.fieldDefList, idValue: IDS.fieldOption },
          { idCustomField: IDS.fieldDefCheck, value: { checked: "true" } },
        ],
      }),
      card(IDS.linked, { name: "Cartão ligado", idList: IDS.listDoing }),
      card(IDS.archived, { name: "Arquivado à mão", closed: true }),
      card(IDS.inArchivedList, {
        name: "Numa lista arquivada",
        idList: IDS.listOld,
      }),
      card(IDS.extras, {
        name: "Com extras",
        idMembersVoted: [IDS.ana],
        stickers: [{ image: "taco-cool" }],
        cover: { idAttachment: null, color: "green" },
        locationName: "Sala de reuniões",
        pluginData: [{ idPlugin: "repeater", value: "{}" }],
      }),
      card(IDS.dueComplete, {
        name: "Feito numa lista aberta",
        dueComplete: true,
        due: "2026-01-09T12:00:00.000Z",
      }),
    ],
    actions: [...comments, ...padding],
  };
}
