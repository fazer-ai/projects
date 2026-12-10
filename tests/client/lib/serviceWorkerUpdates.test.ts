import { describe, expect, mock, test } from "bun:test";
import {
  askBuildId,
  type ServiceWorkerContainerLike,
  type ServiceWorkerRegistrationLike,
  watchServiceWorkerUpdates,
} from "@/client/lib/serviceWorkerUpdates";
import { BUILD_ID_MESSAGE, SKIP_WAITING_MESSAGE } from "@/client/sw/navigation";

// NOTE: Fakes for the two native objects, with just the surface the watcher touches. Each test
// moves them through the lifecycle the browser would: a worker installs, waits, takes control.

class FakeInstalling {
  state = "installing";
  private listeners: (() => void)[] = [];
  addEventListener(_type: "statechange", listener: () => void) {
    this.listeners.push(listener);
  }
  install() {
    this.state = "installed";
    for (const listener of this.listeners) listener();
  }
}

interface FakeWorker {
  postMessage: ReturnType<typeof mock>;
  buildId?: string;
}

class FakeRegistration implements ServiceWorkerRegistrationLike {
  waiting: FakeWorker | null = null;
  installing: FakeInstalling | null = null;
  private listeners: (() => void)[] = [];
  update = mock(async () => {});
  addEventListener(_type: "updatefound", listener: () => void) {
    this.listeners.push(listener);
  }
  // NOTE: a new deploy found by an update check: it installs and then waits.
  deploy(buildId?: string) {
    const installing = new FakeInstalling();
    this.installing = installing;
    for (const listener of this.listeners) listener();
    this.waiting = { postMessage: mock(() => {}), buildId };
    this.installing = null;
    installing.install();
  }
}

class FakeContainer implements ServiceWorkerContainerLike {
  controller: FakeWorker | null;
  registration = new FakeRegistration();
  private listeners: (() => void)[] = [];
  constructor(controlled: boolean) {
    this.controller = controlled ? { postMessage: mock(() => {}) } : null;
  }
  register = async () => this.registration;
  addEventListener(_type: "controllerchange", listener: () => void) {
    this.listeners.push(listener);
  }
  // NOTE: a worker takes control of this page, whoever asked for it: the one waiting, or the kill
  // switch's passthrough when nothing was.
  takeOver() {
    this.controller = this.registration.waiting ?? {
      postMessage: mock(() => {}),
    };
    this.registration.waiting = null;
    for (const listener of this.listeners) listener();
  }
}

function setup({
  controlled = true,
  pageBuildId,
}: {
  controlled?: boolean;
  pageBuildId?: string;
} = {}) {
  const container = new FakeContainer(controlled);
  const onUpdateReady = mock(() => {});
  const reload = mock(() => {});
  const watcher = watchServiceWorkerUpdates({
    container,
    scriptUrl: "/sw.js",
    onUpdateReady,
    reload,
    pageBuildId,
    askBuildId: async (worker) => (worker as FakeWorker).buildId ?? null,
  });
  return { container, onUpdateReady, reload, watcher };
}

describe("watchServiceWorkerUpdates", () => {
  test("a worker already waiting when the page loads is an update", async () => {
    const container = new FakeContainer(true);
    container.registration.waiting = { postMessage: mock(() => {}) };
    const onUpdateReady = mock(() => {});
    const watcher = watchServiceWorkerUpdates({
      container,
      scriptUrl: "/sw.js",
      onUpdateReady,
      reload: () => {},
    });
    await watcher.ready;
    expect(onUpdateReady).toHaveBeenCalledTimes(1);
  });

  // NOTE: the first install on an uncontrolled page waits for nothing and is not a new version.
  test("the first install claiming an uncontrolled page is not an update", async () => {
    const { container, onUpdateReady, watcher } = setup({ controlled: false });
    await watcher.ready;
    container.takeOver();
    expect(onUpdateReady).not.toHaveBeenCalled();
  });

  test("a deploy found later is announced", async () => {
    const { container, onUpdateReady, watcher } = setup();
    await watcher.ready;
    container.registration.deploy();
    expect(onUpdateReady).toHaveBeenCalledTimes(1);
  });

  // NOTE: the round-1 finding: workbox-window stopped listening once another tab activated an
  // update, so the next deploy in a long-lived tab was never announced.
  test("keeps announcing deploys after another tab activated one", async () => {
    const { container, onUpdateReady, watcher } = setup();
    await watcher.ready;
    container.registration.deploy();
    container.takeOver();
    container.registration.deploy();
    expect(onUpdateReady).toHaveBeenCalledTimes(3);
  });

  test("a worker taking over a controlled page it did not ask for leaves it stale", async () => {
    const { container, onUpdateReady, reload, watcher } = setup();
    await watcher.ready;
    container.takeOver();
    expect(onUpdateReady).toHaveBeenCalledTimes(1);
    expect(reload).not.toHaveBeenCalled();
  });

  test("Reload tells the waiting worker to take over, then reloads when it does", async () => {
    const { container, reload, watcher } = setup();
    await watcher.ready;
    container.registration.deploy();
    const waiting = container.registration.waiting;
    watcher.applyUpdate();
    expect(waiting?.postMessage).toHaveBeenCalledWith({
      type: SKIP_WAITING_MESSAGE,
    });
    expect(reload).not.toHaveBeenCalled();
    container.takeOver();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  // NOTE: the other round-1 finding: with the update already active, there is no waiting worker
  // to message and no controller change left to wait for.
  test("Reload in a tab whose update another tab already activated reloads at once", async () => {
    const { container, reload, watcher } = setup();
    await watcher.ready;
    container.registration.deploy();
    container.takeOver();
    watcher.applyUpdate();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  test("checkForUpdate asks the registration", async () => {
    const { container, watcher } = setup();
    await watcher.ready;
    watcher.checkForUpdate();
    expect(container.registration.update).toHaveBeenCalledTimes(1);
  });

  test("a failed registration does not throw into the app", async () => {
    const container = new FakeContainer(true);
    container.register = async () => {
      throw new Error("SecurityError");
    };
    const warn = mock(() => {});
    const original = console.warn;
    console.warn = warn;
    try {
      const watcher = watchServiceWorkerUpdates({
        container,
        scriptUrl: "/sw.js",
        onUpdateReady: () => {},
        reload: () => {},
      });
      await watcher.ready;
      expect(warn).toHaveBeenCalled();
    } finally {
      console.warn = original;
    }
  });

  // NOTE: round-2 finding: another tab had already started installing the update when this page
  // registered, so its `updatefound` fired before the listener existed.
  test("a worker already installing at registration is observed", async () => {
    const container = new FakeContainer(true);
    const installing = new FakeInstalling();
    container.registration.installing = installing;
    const onUpdateReady = mock(() => {});
    const watcher = watchServiceWorkerUpdates({
      container,
      scriptUrl: "/sw.js",
      onUpdateReady,
      reload: () => {},
    });
    await watcher.ready;
    expect(onUpdateReady).not.toHaveBeenCalled();
    container.registration.waiting = { postMessage: mock(() => {}) };
    container.registration.installing = null;
    installing.install();
    expect(onUpdateReady).toHaveBeenCalledTimes(1);
  });

  // NOTE: round-2 finding: the leave prompt can keep the page after Reload. That consent covered
  // one takeover; the next one has to be announced, not acted on.
  test("consent to a takeover covers one attempt", async () => {
    const { container, onUpdateReady, reload, watcher } = setup();
    await watcher.ready;
    container.registration.deploy();
    watcher.applyUpdate();
    container.takeOver();
    expect(reload).toHaveBeenCalledTimes(1);
    onUpdateReady.mockClear();
    container.registration.deploy();
    container.takeOver();
    expect(reload).toHaveBeenCalledTimes(1);
    expect(onUpdateReady).toHaveBeenCalled();
  });

  // NOTE: fazer-ai/projects#554. A reload after a deploy loads the new build from the network while the old worker
  // keeps the tab, so the new worker waits behind a page that already runs its code.
  describe("a page already on the waiting worker's build", () => {
    test("adopts that worker without announcing or reloading", async () => {
      const { container, onUpdateReady, reload, watcher } = setup({
        pageBuildId: "b2",
      });
      await watcher.ready;
      container.registration.deploy("b2");
      const waiting = container.registration.waiting;
      await flush();
      expect(onUpdateReady).not.toHaveBeenCalled();
      expect(waiting?.postMessage).toHaveBeenCalledWith({
        type: SKIP_WAITING_MESSAGE,
      });
      container.takeOver();
      expect(onUpdateReady).not.toHaveBeenCalled();
      expect(reload).not.toHaveBeenCalled();
    });

    test("found waiting at registration, as after F5", async () => {
      const container = new FakeContainer(true);
      container.registration.waiting = {
        postMessage: mock(() => {}),
        buildId: "b2",
      };
      const onUpdateReady = mock(() => {});
      const watcher = watchServiceWorkerUpdates({
        container,
        scriptUrl: "/sw.js",
        onUpdateReady,
        reload: () => {},
        pageBuildId: "b2",
        askBuildId: async (worker) => (worker as FakeWorker).buildId ?? null,
      });
      await watcher.ready;
      await flush();
      expect(onUpdateReady).not.toHaveBeenCalled();
      expect(container.registration.waiting?.postMessage).toHaveBeenCalledWith({
        type: SKIP_WAITING_MESSAGE,
      });
    });

    test("still announces the next deploy", async () => {
      const { container, onUpdateReady, watcher } = setup({
        pageBuildId: "b2",
      });
      await watcher.ready;
      container.registration.deploy("b2");
      await flush();
      container.takeOver();
      container.registration.deploy("b3");
      await flush();
      expect(onUpdateReady).toHaveBeenCalledTimes(1);
    });
  });

  // NOTE: tab A adopts the worker, whose clientsClaim takes over tab B too. Tab B is on the same
  // build, so the takeover is not an update for it either.
  test("a takeover by a worker holding this page's build is not announced", async () => {
    const { container, onUpdateReady, reload, watcher } = setup({
      pageBuildId: "b2",
    });
    await watcher.ready;
    container.registration.waiting = {
      postMessage: mock(() => {}),
      buildId: "b2",
    };
    container.takeOver();
    await flush();
    expect(onUpdateReady).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });

  test("a takeover by a newer build is announced to a page that asked nothing", async () => {
    const { container, onUpdateReady, watcher } = setup({ pageBuildId: "b1" });
    await watcher.ready;
    container.registration.deploy("b2");
    await flush();
    container.takeOver();
    await flush();
    expect(onUpdateReady).toHaveBeenCalledTimes(2);
  });

  // NOTE: the answer about a waiting worker can arrive after another tab already activated it;
  // the takeover is announced on its own, so the late answer must not announce it twice.
  test("an answer about a worker no longer waiting is dropped", async () => {
    const container = new FakeContainer(true);
    const answers: ((id: string | null) => void)[] = [];
    const onUpdateReady = mock(() => {});
    const watcher = watchServiceWorkerUpdates({
      container,
      scriptUrl: "/sw.js",
      onUpdateReady,
      reload: () => {},
      pageBuildId: "b1",
      askBuildId: () => new Promise((resolve) => answers.push(resolve)),
    });
    await watcher.ready;
    container.registration.deploy("b2");
    container.takeOver();
    for (const answer of answers) answer("b2");
    await flush();
    expect(onUpdateReady).toHaveBeenCalledTimes(1);
  });

  test("a page on an older build than the waiting worker is announced", async () => {
    const { container, onUpdateReady, watcher } = setup({ pageBuildId: "b1" });
    await watcher.ready;
    container.registration.deploy("b2");
    await flush();
    expect(onUpdateReady).toHaveBeenCalledTimes(1);
    expect(container.registration.waiting?.postMessage).not.toHaveBeenCalled();
  });

  // NOTE: a worker from before the build id, or the kill switch's passthrough, never answers.
  test("a waiting worker that does not say its build is announced", async () => {
    const { container, onUpdateReady, watcher } = setup({ pageBuildId: "b2" });
    await watcher.ready;
    container.registration.deploy();
    await flush();
    expect(onUpdateReady).toHaveBeenCalledTimes(1);
  });
});

describe("askBuildId", () => {
  test("returns what the worker answers on the port", async () => {
    const worker = {
      postMessage: (message: { type: string }, transfer: MessagePort[]) => {
        if (message.type === BUILD_ID_MESSAGE) transfer[0]?.postMessage("b2");
      },
    };
    expect(await askBuildId(worker)).toBe("b2");
  });

  test("gives up with null when the worker stays silent", async () => {
    let expire = () => {};
    const answer = askBuildId(
      { postMessage: () => {} },
      {
        setTimer: (callback) => {
          expire = callback;
        },
      },
    );
    expire();
    expect(await answer).toBeNull();
  });

  test("ignores an answer that is not a string", async () => {
    const worker = {
      postMessage: (_message: unknown, transfer: MessagePort[]) => {
        transfer[0]?.postMessage({ id: "b2" });
      },
    };
    let expire = () => {};
    const answer = askBuildId(worker, {
      setTimer: (callback) => {
        expire = callback;
      },
    });
    await flush();
    expire();
    expect(await answer).toBeNull();
  });
});

// NOTE: lets the build id round trip and the MessageChannel delivery settle.
function flush() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}
