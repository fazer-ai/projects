import type { TasksSocket } from "@/client/contexts/TasksLiveContext";

type Listener = (event: unknown) => void;

// NOTE: the part of an Eden socket the provider's hook drives: listeners, and a close that the
// server (the test) can also trigger, which is what makes the hook open a new socket.
export function fakeSockets() {
  const opened: Array<{
    open(): void;
    message(data: unknown): void;
    drop(code?: number): void;
  }> = [];
  const factory: TasksSocket = () => {
    const listeners: Record<string, Listener[]> = {};
    let state: number = WebSocket.CONNECTING;
    const fire = (type: string, event: unknown) => {
      for (const l of listeners[type] ?? []) l(event);
    };
    const ws = {
      get readyState() {
        return state;
      },
      close() {
        state = WebSocket.CLOSED;
      },
    } as unknown as WebSocket;
    const socket = {
      ws,
      send: () => undefined,
      on(type: string, listener: Listener) {
        listeners[type] = [...(listeners[type] ?? []), listener];
        return socket;
      },
      close: () => ws.close(),
    };
    opened.push({
      open() {
        state = WebSocket.OPEN;
        fire("open", new Event("open"));
      },
      message(data) {
        fire("message", { data });
      },
      drop(code = 1006) {
        state = WebSocket.CLOSED;
        fire("close", { code, reason: "" });
      },
    });
    return socket as unknown as ReturnType<TasksSocket>;
  };
  return { opened, factory };
}
