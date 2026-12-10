// NOTE: fazer-ai/projects#210 (Codex r4 on #234). An image pasted into a markdown editor is uploaded
// in the background, and the text needs a place for its markdown that survives whatever happens
// meanwhile: typing before it, another paste, the editor unmounting while the draft lives on in its
// parent. So the paste inserts a placeholder token at once, unique per upload, and the token itself
// is the anchor: when the upload settles, whichever editor holds the token in its text replaces it
// with the markdown (or removes it, if the upload failed or gave nothing). Text without the token
// (the user deleted it, the draft was dropped) is left alone. A token still pending in a text is
// what says "an image is uploading", which is what holds submission (`hasPendingPaste`).

const settled = new Map<string, string[] | null>();
const listeners = new Set<() => void>();
let version = 0;
let counter = 0;

function notify() {
  version += 1;
  for (const listener of listeners) listener();
}

export function startPastedUpload(
  label: string,
  upload: Promise<string[]>,
): string {
  counter += 1;
  const id = `${counter}-${Math.random().toString(36).slice(2, 8)}`;
  const token = `![${label.replace(/[[\]]/g, "")}](pasting:${id})`;
  settled.set(token, null);
  void upload
    .catch(() => [] as string[])
    .then((snippets) => {
      settled.set(token, snippets);
      notify();
    });
  return token;
}

export function subscribePastedUploads(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function pastedUploadsVersion(): number {
  return version;
}

export function hasPendingPaste(text: string): boolean {
  for (const [token, result] of settled) {
    if (result === null && text.includes(token)) return true;
  }
  return false;
}

// NOTE: The text with every occurrence of every settled token it holds replaced by its markdown (or
// removed), and `mapPosition`, which carries an offset of the old text to the new one by
// adding up only the replacements BEFORE it (Codex r6 on #234): a caret between two images that
// settle together stays between them. An offset inside a replaced token lands after its markdown.
// null when the text holds no settled token. A settled token is never forgotten: a copy of it pasted
// elsewhere in the draft, or in another draft later, still resolves wherever it turns up, instead of
// staying as a broken `pasting:` image that no longer counts as pending (Codex r8 on #234). Each entry
// is one token and its markdown per paste in the tab's life.
export function settlePastedUploads(
  text: string,
): { text: string; mapPosition: (offset: number) => number } | null {
  const edits: Array<{ at: number; removed: number; inserted: string }> = [];
  for (const [token, result] of settled) {
    if (result === null) continue;
    const inserted = result.join("\n");
    for (
      let at = text.indexOf(token);
      at >= 0;
      at = text.indexOf(token, at + token.length)
    ) {
      edits.push({ at, removed: token.length, inserted });
    }
  }
  if (edits.length === 0) return null;
  edits.sort((a, b) => a.at - b.at);
  let next = "";
  let from = 0;
  for (const edit of edits) {
    next += text.slice(from, edit.at) + edit.inserted;
    from = edit.at + edit.removed;
  }
  next += text.slice(from);
  const mapPosition = (offset: number) => {
    let shift = 0;
    for (const edit of edits) {
      if (offset <= edit.at) break;
      if (offset < edit.at + edit.removed) {
        return edit.at + shift + edit.inserted.length;
      }
      shift += edit.inserted.length - edit.removed;
    }
    return offset + shift;
  };
  return { text: next, mapPosition };
}

export function resetPastedUploadsForTests(): void {
  settled.clear();
  notify();
}
