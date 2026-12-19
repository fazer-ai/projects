import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { upsertGoogleUser } from "@/api/features/auth/google.service";
import {
  completeSetup,
  initSetupState,
  isSetupRequired,
} from "@/api/features/auth/setup.service";
import { dispatchPending } from "@/api/features/notifications/notifications.dispatcher";
import config from "@/config";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { type Comment, people, postTaskComment } from "./helpers/collaboration";
import { toolData, withoutAvatars } from "./helpers/mcp";
import {
  api,
  createKeyByCookie,
  defaultAgentOf,
  withBearer,
} from "./helpers/principals";
import { requestReview } from "./helpers/reviews";
import {
  createProject,
  createTask,
  okJson,
  readTask,
  resetTaskFixtures,
  snapshotSeedStatuses,
} from "./helpers/tasks";

// NOTE: fazer-ai/projects#208, part 1. A Google sign-in stores the token's `picture` claim on the
// person, and every response that carries a person exposes it as one `avatarUrl` (null for an
// agent, which keeps the bot glyph). The ID token itself is verified against Google's JWKS and is
// the one thing this suite cannot mint, so the sign-in is driven through `upsertGoogleUser` with the
// verified profile, like the other Google tests here.

const PICTURE = "https://lh3.googleusercontent.com/a/ana=s96-c";
const NEW_PICTURE = "https://lh3.googleusercontent.com/a/ana-2=s96-c";

const pictureOf = async (email: string) =>
  (await prisma.user.findUniqueOrThrow({ where: { email } })).googlePictureUrl;

interface PersonOut {
  id: string;
  handle: string;
  kind: "HUMAN" | "AGENT";
  avatarUrl: string | null;
}

describeIntegration("a Google sign-in stores the account's picture", () => {
  const original = {
    signupEnabled: config.signupEnabled,
    setupTokenRequired: config.setupTokenRequired,
    allowedSignupDomains: config.allowedSignupDomains,
    allowedSignupEmails: config.allowedSignupEmails,
  };

  beforeAll(() => {
    config.allowedSignupDomains = [];
    config.allowedSignupEmails = [];
    config.setupTokenRequired = false;
  });

  afterAll(() => {
    Object.assign(config, original);
    completeSetup();
  });

  const seedOperator = async () => {
    await prisma.user.create({
      data: {
        email: "admin@example.com",
        handle: "admin",
        googleId: "google-admin",
        role: "ADMIN",
      },
    });
    completeSetup();
  };

  test("a new account gets it, the next sign-in refreshes it, and one without the claim clears it", async () => {
    await seedOperator();
    config.signupEnabled = true;
    try {
      const profile = {
        sub: "google-ana",
        email: "ana@example.com",
        emailVerified: true,
        name: "Ana",
      };

      const created = await upsertGoogleUser({ ...profile, picture: PICTURE });
      expect(created.googlePictureUrl).toBe(PICTURE);
      expect(await pictureOf("ana@example.com")).toBe(PICTURE);

      const refreshed = await upsertGoogleUser({
        ...profile,
        picture: NEW_PICTURE,
      });
      expect(refreshed.id).toBe(created.id);
      expect(refreshed.googlePictureUrl).toBe(NEW_PICTURE);
      expect(await pictureOf("ana@example.com")).toBe(NEW_PICTURE);

      const cleared = await upsertGoogleUser(profile);
      expect(cleared.googlePictureUrl).toBeNull();
      expect(await pictureOf("ana@example.com")).toBeNull();

      // NOTE: the person's default agent, born in the same transaction, never gets one.
      expect((await defaultAgentOf(created.id)).googlePictureUrl).toBeNull();
    } finally {
      config.signupEnabled = original.signupEnabled;
    }
  });

  test("a row the importer or `bun set-admin` pre-created gets it on its first Google sign-in", async () => {
    await seedOperator();
    config.signupEnabled = false;
    const precreated = await prisma.user.create({
      data: { email: "bia@example.com", handle: "bia", name: "Bia" },
    });
    expect(precreated.googlePictureUrl).toBeNull();

    const claimed = await upsertGoogleUser({
      sub: "google-bia",
      email: "bia@example.com",
      emailVerified: true,
      name: "Bia",
      picture: PICTURE,
    });

    expect(claimed.id).toBe(precreated.id);
    expect(await pictureOf("bia@example.com")).toBe(PICTURE);
  });

  test("the first-run admin gets it too", async () => {
    await initSetupState();
    expect(isSetupRequired()).toBe(true);

    const admin = await upsertGoogleUser({
      sub: "google-operator",
      email: "operator@example.com",
      emailVerified: true,
      name: "Operator",
      picture: PICTURE,
    });

    expect(admin.role).toBe("ADMIN");
    expect(await pictureOf("operator@example.com")).toBe(PICTURE);
  });
});

describeIntegration("every person in a response carries avatarUrl", () => {
  beforeAll(snapshotSeedStatuses);
  beforeEach(resetTaskFixtures);
  afterAll(resetTaskFixtures);

  // NOTE: Gabriel has a picture and Lucas does not. Gabriel's default agent is given the column too,
  // which no real path writes, to prove an agent answers null whatever its row holds.
  const cast = async () => {
    const cast = await people();
    await prisma.user.update({
      where: { id: cast.gabriel.id },
      data: { googlePictureUrl: PICTURE },
    });
    const agent = await defaultAgentOf(cast.gabriel.id);
    await prisma.user.update({
      where: { id: agent.id },
      data: { googlePictureUrl: PICTURE },
    });
    return { ...cast, agent };
  };

  test("/auth/me and /api/v1/me", async () => {
    const { asGabriel, asLucas } = await cast();

    const auth = await okJson<{ user: { avatarUrl: string | null } }>(
      await api("/api/auth/me", { headers: asGabriel }),
    );
    expect(auth.user.avatarUrl).toBe(PICTURE);
    const lucasAuth = await okJson<{ user: { avatarUrl: string | null } }>(
      await api("/api/auth/me", { headers: asLucas }),
    );
    expect(lucasAuth.user.avatarUrl).toBeNull();

    const me = await okJson<{ user: { avatarUrl: string | null } }>(
      await api("/api/v1/me", { headers: asGabriel }),
    );
    expect(me.user.avatarUrl).toBe(PICTURE);
  });

  test("GET /api/v1/people and the people_search tool, with agents null", async () => {
    const { asGabriel, agent } = await cast();

    const page = await okJson<{ data: PersonOut[] }>(
      await api("/api/v1/people?limit=50", { headers: asGabriel }),
    );
    const byHandle = new Map(page.data.map((p) => [p.handle, p]));
    expect(byHandle.get("gabriel")?.avatarUrl).toBe(PICTURE);
    expect(byHandle.get("lucas")?.avatarUrl).toBeNull();
    expect(byHandle.get(agent.handle)?.kind).toBe("AGENT");
    expect(byHandle.get(agent.handle)?.avatarUrl).toBeNull();

    const { token } = await createKeyByCookie(asGabriel.Cookie as string, {
      name: "mcp",
      scopes: ["read"],
    });
    const viaMcp = await toolData<{ data: PersonOut[] }>(
      token,
      "people_search",
      { q: "gabriel" },
    );
    expect(viaMcp.data.find((p) => p.handle === "gabriel")?.avatarUrl).toBe(
      PICTURE,
    );
  });

  test("task assignees and comment authors", async () => {
    const { gabriel, lucas, asGabriel, agent } = await cast();
    const project = await createProject(asGabriel, { title: "Time" });
    const task = await createTask(asGabriel, {
      projectId: project.id,
      title: "Revisar",
      assigneeIds: [gabriel.id, lucas.id, agent.id].map(String),
    });

    const read = await readTask(asGabriel, task.id);
    const assignees = new Map(
      read.assignees.map((a) => [a.handle, a.avatarUrl]),
    );
    expect(assignees).toEqual(
      new Map([
        ["gabriel", PICTURE],
        ["lucas", null],
        [agent.handle, null],
      ]),
    );

    const byPerson = await okJson<Comment>(
      await postTaskComment(asGabriel, task.id, { body: "por aqui" }),
      201,
    );
    expect(byPerson.author.avatarUrl).toBe(PICTURE);

    const { token } = await createKeyByCookie(asGabriel.Cookie as string, {
      name: "bot",
      scopes: ["read", "write"],
    });
    const byAgent = await okJson<Comment>(
      await postTaskComment(withBearer(token), task.id, { body: "feito" }),
      201,
    );
    expect(byAgent.author.kind).toBe("AGENT");
    expect(byAgent.author.avatarUrl).toBeNull();
  });

  test("a notification's actor", async () => {
    await prisma.$executeRaw`TRUNCATE TABLE jobs RESTART IDENTITY`;
    const { lucas, asGabriel, asLucas } = await cast();
    const project = await createProject(asGabriel, { title: "Time" });
    await createTask(asGabriel, {
      projectId: project.id,
      title: "Revisar",
      assigneeIds: [lucas.id.toString()],
    });
    await dispatchPending(new Date());

    const inbox = await okJson<{
      data: Array<{ actor: PersonOut | null }>;
    }>(await api("/api/v1/notifications", { headers: asLucas }));
    expect(inbox.data.length).toBeGreaterThan(0);
    expect(inbox.data[0]?.actor?.handle).toBe("gabriel");
    expect(inbox.data[0]?.actor?.avatarUrl).toBe(PICTURE);
  });

  test("the Admin users list", async () => {
    const { asAdmin } = await cast();
    const page = await okJson<{
      users: Array<{ email: string; avatarUrl: string | null }>;
    }>(await api("/api/admin/users", { headers: asAdmin }));
    const byEmail = new Map(page.users.map((u) => [u.email, u.avatarUrl]));
    expect(byEmail.get("gabriel@example.com")).toBe(PICTURE);
    expect(byEmail.get("lucas@example.com")).toBeNull();
  });
});

// NOTE: fazer-ai/projects#337. Two people's agents share the bot glyph, so every response that
// carries an agent also carries its owner (`ownerOf`, through `AVATAR_SELECT`) with the owner's own
// `avatarUrl`, which the client draws in a badge on the glyph. The agent's own `avatarUrl` stays null,
// and a person's `owner` is null.
describeIntegration(
  "an agent in a response carries its owner's picture",
  () => {
    beforeAll(snapshotSeedStatuses);
    beforeEach(resetTaskFixtures);
    afterAll(resetTaskFixtures);

    interface OwnerOut {
      id: string;
      handle: string;
      name: string | null;
      avatarUrl: string | null;
    }
    type WithOwner = PersonOut & { owner: OwnerOut | null };

    // NOTE: Gabriel has a picture, Lucas has none. Each has a default agent.
    const cast = async () => {
      const cast = await people();
      await prisma.user.update({
        where: { id: cast.gabriel.id },
        data: { googlePictureUrl: PICTURE },
      });
      const agent = await defaultAgentOf(cast.gabriel.id);
      const lucasAgent = await defaultAgentOf(cast.lucas.id);
      const gabrielOwner: OwnerOut = {
        id: cast.gabriel.id.toString(),
        handle: "gabriel",
        name: "Gabriel",
        avatarUrl: PICTURE,
      };
      const lucasOwner: OwnerOut = {
        id: cast.lucas.id.toString(),
        handle: "lucas",
        name: "Lucas",
        avatarUrl: null,
      };
      return { ...cast, agent, lucasAgent, gabrielOwner, lucasOwner };
    };

    test("task assignees, in the REST read and the MCP task_get", async () => {
      const {
        gabriel,
        asGabriel,
        agent,
        lucasAgent,
        gabrielOwner,
        lucasOwner,
      } = await cast();
      const project = await createProject(asGabriel, { title: "Time" });
      const task = await createTask(asGabriel, {
        projectId: project.id,
        title: "Revisar",
        assigneeIds: [gabriel.id, agent.id, lucasAgent.id].map(String),
      });

      const read = (await readTask(asGabriel, task.id)) as unknown as {
        assignees: WithOwner[];
      };
      const byHandle = new Map(read.assignees.map((a) => [a.handle, a]));
      expect(byHandle.get(agent.handle)?.owner).toEqual(gabrielOwner);
      expect(byHandle.get(agent.handle)?.avatarUrl).toBeNull();
      expect(byHandle.get(lucasAgent.handle)?.owner).toEqual(lucasOwner);
      expect(byHandle.get("gabriel")?.owner).toBeNull();

      const { token } = await createKeyByCookie(asGabriel.Cookie as string, {
        name: "mcp",
        scopes: ["read"],
      });
      const viaMcp = await toolData<{ assignees: WithOwner[] }>(
        token,
        "task_get",
        { taskId: task.id },
      );
      // NOTE: fazer-ai/projects#1239. MCP names the owner and leaves the pictures to the web app.
      expect(
        viaMcp.assignees.find((a) => a.handle === agent.handle)?.owner,
      ).toEqual(withoutAvatars(gabrielOwner));
    });

    test("a comment's author", async () => {
      const { asGabriel, gabrielOwner } = await cast();
      const project = await createProject(asGabriel, { title: "Time" });
      const task = await createTask(asGabriel, {
        projectId: project.id,
        title: "Revisar",
      });
      const { token } = await createKeyByCookie(asGabriel.Cookie as string, {
        name: "bot",
        scopes: ["read", "write"],
      });
      const byAgent = await okJson<Comment & { author: WithOwner }>(
        await postTaskComment(withBearer(token), task.id, { body: "feito" }),
        201,
      );
      expect(byAgent.author.kind).toBe("AGENT");
      expect(byAgent.author.avatarUrl).toBeNull();
      expect(byAgent.author.owner).toEqual(gabrielOwner);

      const byPerson = await okJson<Comment & { author: WithOwner }>(
        await postTaskComment(asGabriel, task.id, { body: "ok" }),
        201,
      );
      expect(byPerson.author.owner).toBeNull();

      const listed = await okJson<{ data: Array<{ author: WithOwner }> }>(
        await api(`/api/v1/tasks/${task.id}/comments`, { headers: asGabriel }),
      );
      expect(listed.data.map((c) => c.author.owner)).toEqual([
        gabrielOwner,
        null,
      ]);
    });

    test("GET /people, GET /people/:handle and the people_search tool", async () => {
      const { asLucas, agent, lucasAgent, gabrielOwner, lucasOwner } =
        await cast();

      const page = await okJson<{ data: WithOwner[] }>(
        await api("/api/v1/people?limit=50", { headers: asLucas }),
      );
      const byHandle = new Map(page.data.map((p) => [p.handle, p]));
      expect(byHandle.get(agent.handle)?.owner).toEqual(gabrielOwner);
      expect(byHandle.get(lucasAgent.handle)?.owner).toEqual(lucasOwner);
      expect(byHandle.get("gabriel")?.owner).toBeNull();

      const card = await okJson<WithOwner>(
        await api(`/api/v1/people/${agent.handle}`, { headers: asLucas }),
      );
      expect(card.avatarUrl).toBeNull();
      expect(card.owner).toEqual(gabrielOwner);

      const { token } = await createKeyByCookie(asLucas.Cookie as string, {
        name: "mcp",
        scopes: ["read"],
      });
      const viaMcp = await toolData<{ data: WithOwner[] }>(
        token,
        "people_search",
        { q: agent.handle },
      );
      expect(viaMcp.data.find((p) => p.handle === agent.handle)?.owner).toEqual(
        gabrielOwner,
      );
    });

    // NOTE: fazer-ai/projects#208 part 2. An owner who uploaded a photo is drawn with it: the
    // agent's `owner.avatarUrl` is the photo's route, and the route answers it.
    test("an owner's uploaded photo is the owner's avatarUrl on their agent, and it serves", async () => {
      const { asGabriel, asLucas, agent } = await cast();
      const square = await new Bun.Image(
        await Bun.file("public/assets/logo.png").bytes(),
      )
        .resize(300, 300, { fit: "fill" })
        .png()
        .bytes();
      const uploaded = await api("/api/v1/me/photo", {
        method: "PUT",
        headers: { ...asGabriel, "content-type": "image/png" },
        body: new Uint8Array(square),
      });
      expect(uploaded.status).toBe(200);

      const card = await okJson<WithOwner>(
        await api(`/api/v1/people/${agent.handle}`, { headers: asLucas }),
      );
      expect(card.owner?.avatarUrl).toMatch(
        /^\/api\/v1\/photos\/[0-9a-f-]{36}$/,
      );
      const served = await api(`${card.owner?.avatarUrl}?size=64`, {
        headers: asLucas,
      });
      // NOTE: the bytes themselves, or a redirect to the bucket when one is configured.
      expect([200, 302]).toContain(served.status);
    });

    test("a notification whose actor is an agent", async () => {
      await prisma.$executeRaw`TRUNCATE TABLE jobs RESTART IDENTITY`;
      const { lucas, asGabriel, asLucas, agent, gabrielOwner } = await cast();
      const project = await createProject(asGabriel, { title: "Time" });
      const { token } = await createKeyByCookie(asGabriel.Cookie as string, {
        name: "bot",
        scopes: ["read", "write"],
      });
      await createTask(withBearer(token), {
        projectId: project.id,
        title: "Revisar",
        assigneeIds: [lucas.id.toString()],
      });
      await dispatchPending(new Date());

      const inbox = await okJson<{ data: Array<{ actor: WithOwner | null }> }>(
        await api("/api/v1/notifications", { headers: asLucas }),
      );
      const actor = inbox.data[0]?.actor;
      expect(actor?.handle).toBe(agent.handle);
      expect(actor?.avatarUrl).toBeNull();
      expect(actor?.owner).toEqual(gabrielOwner);
    });

    test("GET /me and the whoami tool for an agent's key", async () => {
      const { asGabriel, asLucas, gabrielOwner } = await cast();
      const { token } = await createKeyByCookie(asGabriel.Cookie as string, {
        name: "bot",
        scopes: ["read"],
      });
      const me = await okJson<{ user: WithOwner }>(
        await api("/api/v1/me", { headers: withBearer(token) }),
      );
      expect(me.user.kind).toBe("AGENT");
      expect(me.user.avatarUrl).toBeNull();
      expect(me.user.owner).toEqual(gabrielOwner);
      const whoami = await toolData<{ user: WithOwner }>(token, "whoami");
      expect(whoami.user.owner).toEqual(gabrielOwner);

      // NOTE: a PATCH /me answers the same body, owner included.
      const { token: writer } = await createKeyByCookie(
        asGabriel.Cookie as string,
        { name: "writer", scopes: ["read", "write"] },
      );
      const patched = await okJson<{
        user: WithOwner & { name: string | null };
      }>(
        await api("/api/v1/me", {
          method: "PATCH",
          headers: {
            ...withBearer(writer),
            "content-type": "application/json",
          },
          body: JSON.stringify({ name: "Agente do caixa" }),
        }),
      );
      expect(patched.user.name).toBe("Agente do caixa");
      expect(patched.user.owner).toEqual(gabrielOwner);

      const human = await okJson<{ user: WithOwner }>(
        await api("/api/v1/me", { headers: asLucas }),
      );
      expect(human.user.owner).toBeNull();
    });

    test("a task's activity names the actor with its picture, and an agent's owner", async () => {
      const { asGabriel, agent, gabrielOwner } = await cast();
      const project = await createProject(asGabriel, { title: "Time" });
      const { token } = await createKeyByCookie(asGabriel.Cookie as string, {
        name: "bot",
        scopes: ["read", "write"],
      });
      const task = await createTask(withBearer(token), {
        projectId: project.id,
        title: "Revisar",
      });
      await okJson(
        await api(`/api/v1/tasks/${task.id}`, {
          method: "PATCH",
          headers: { ...asGabriel, "content-type": "application/json" },
          body: JSON.stringify({ title: "Revisado" }),
        }),
      );
      const feed = await okJson<{ data: Array<{ actor: WithOwner | null }> }>(
        await api(`/api/v1/tasks/${task.id}/activity`, { headers: asGabriel }),
      );
      const actors = new Map(
        feed.data.flatMap((a) => (a.actor ? [[a.actor.handle, a.actor]] : [])),
      );
      expect(actors.get(agent.handle)).toMatchObject({
        name: agent.name,
        kind: "AGENT",
        avatarUrl: null,
        owner: gabrielOwner,
      });
      expect(actors.get("gabriel")).toMatchObject({
        name: "Gabriel",
        avatarUrl: PICTURE,
        owner: null,
      });
    });

    test("a review request's approver and requester", async () => {
      const { asGabriel, lucasAgent, gabrielOwner, lucasOwner } = await cast();
      const project = await createProject(asGabriel, { title: "Time" });
      const { token } = await createKeyByCookie(asGabriel.Cookie as string, {
        name: "bot",
        scopes: ["read", "write"],
      });
      const task = await createTask(withBearer(token), {
        projectId: project.id,
        title: "Revisar",
      });
      await okJson(
        await requestReview(withBearer(token), task.id, {
          approverId: lucasAgent.id.toString(),
        }),
        201,
      );
      const read = (await readTask(asGabriel, task.id)) as unknown as {
        review: { approver: WithOwner; requestedBy: WithOwner };
      };
      expect(read.review.approver.handle).toBe(lucasAgent.handle);
      expect(read.review.approver.owner).toEqual(lucasOwner);
      expect(read.review.requestedBy.kind).toBe("AGENT");
      expect(read.review.requestedBy.owner).toEqual(gabrielOwner);
    });

    test("the Admin users list, humans only, gains no owner", async () => {
      const { asAdmin } = await cast();
      const page = await okJson<{ users: Array<Record<string, unknown>> }>(
        await api("/api/admin/users", { headers: asAdmin }),
      );
      expect(page.users.length).toBeGreaterThan(0);
      for (const user of page.users) expect(user).not.toHaveProperty("owner");
    });
  },
);
