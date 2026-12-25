import { useEffect } from "react";
import { createRoot } from "react-dom/client";
import "@/client/lib/i18n";
import { ToastProvider, useToast } from "@/client/components/Toast";
import "../../public/index.css";

// NOTE: the page of toast.test.ts: the app's own provider and styles, and a `raise` the test calls
// with any message, since no screen of the app shows every kind of toast. Each action counts its runs.
export type RaisedToast = {
  message: string;
  description?: string;
  label?: string;
  variant?: "primary" | "secondary";
};
export type ToastPageWindow = Window & {
  raise: (toast: RaisedToast) => void;
  runs: Record<string, number>;
};

const page = window as unknown as ToastPageWindow;
page.runs = {};

function Bridge() {
  const { showToast } = useToast();
  useEffect(() => {
    page.raise = ({ message, description, label, variant }) => {
      const onClick = () => {
        if (label) page.runs[label] = (page.runs[label] ?? 0) + 1;
      };
      showToast(message, "info", {
        id: message,
        description,
        persistent: true,
        action: label ? { label, variant, onClick } : undefined,
      });
    };
  }, [showToast]);
  return null;
}

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    <ToastProvider>
      <Bridge />
    </ToastProvider>,
  );
}
