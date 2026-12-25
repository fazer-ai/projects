// NOTE: runs `body` in a browser that cannot read the files named (moved or deleted after they were
// picked, a disk that went away) and reads every other one.
export async function withUnreadableFiles(
  names: string[],
  body: () => Promise<void>,
): Promise<void> {
  const Real = globalThis.FileReader;
  class FailingReader extends Real {
    override readAsDataURL(file: File) {
      if (!names.includes(file.name)) {
        super.readAsDataURL(file);
        return;
      }
      queueMicrotask(() =>
        this.onerror?.(new ProgressEvent("error") as ProgressEvent<FileReader>),
      );
    }
  }
  globalThis.FileReader = FailingReader;
  try {
    await body();
  } finally {
    globalThis.FileReader = Real;
  }
}
