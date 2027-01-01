import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { useAction } from "../shared/use-action.ts";
import { useDesk } from "./desk.tsx";

export function Badge({
  tone,
  children,
}: {
  tone: "neutral" | "attention" | "outline";
  children: ReactNode;
}) {
  return <span className={`badge ${tone}`}>{children}</span>;
}

/** The text of an action. The element exists before the text, so a screen reader announces it. */
export function Notice({ children }: { children: ReactNode }) {
  return <div role="status">{children && <p className="notice">{children}</p>}</div>;
}

export function SectionHead({ title, children }: { title: ReactNode; children?: ReactNode }) {
  return (
    <div className="section-head">
      <h2>{title}</h2>
      {children}
    </div>
  );
}

/** A table in a box that scrolls. The keyboard can also scroll it. */
export function TableBox({
  label,
  className,
  children,
}: {
  label: string;
  className: string;
  children: ReactNode;
}) {
  return (
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex
    <div className="table-box" role="region" aria-label={label} tabIndex={0}>
      <table className={className}>{children}</table>
    </div>
  );
}

/** The first rows of a long list, with an action that shows all of them. */
export function useFirst<T>(items: readonly T[], limit: number) {
  const [showsAll, setShowsAll] = useState(false);
  const button =
    items.length > limit ? (
      <button
        type="button"
        className="button small more"
        aria-expanded={showsAll}
        onClick={() => setShowsAll(!showsAll)}
      >
        {showsAll ? "Show fewer" : `Show all ${items.length}`}
      </button>
    ) : null;
  return { shown: showsAll ? items : items.slice(0, limit), button };
}

function Dialog({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => dialog.current!.showModal(), []);
  return (
    <dialog ref={dialog} aria-labelledby={titleId} onClose={onClose}>
      <h2 id={titleId}>{title}</h2>
      {children}
    </dialog>
  );
}

/** Asks the person before an action that nobody can undo, or for the values of an action. */
export function ConfirmDialog({
  title,
  action,
  onConfirm,
  onClose,
  children,
}: {
  title: string;
  action: string;
  onConfirm: () => Promise<void>;
  onClose: () => void;
  children: ReactNode;
}) {
  const { busy, error, run } = useAction(useDesk().describe);
  return (
    <Dialog title={title} onClose={onClose}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void run(async () => {
            await onConfirm();
            onClose();
          });
        }}
      >
        {children}
        <Notice>{error}</Notice>
        <div className="dialog-actions">
          <button type="button" className="button" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="button primary" aria-disabled={busy}>
            {action}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

export type Retirable = { id: number; prompt: string; quotes: string[] };

/** The action needs a reason, because another person must understand it later. */
export function RetireDialog({
  question,
  onDone,
  onClose,
}: {
  question: Retirable;
  onDone: () => Promise<void>;
  onClose: () => void;
}) {
  const { api, reloadBuildings } = useDesk();
  const [reason, setReason] = useState("");
  const reasonId = useId();
  return (
    <ConfirmDialog
      title="Retire this question?"
      action="Retire question"
      onClose={onClose}
      onConfirm={async () => {
        await api.retireQuestion(question.id, reason);
        await Promise.all([onDone(), reloadBuildings()]);
      }}
    >
      <p className="dialog-prompt">{question.prompt}</p>
      <p>
        New quizzes stop using it, and it leaves the statistics. It does not count in a quiz that is
        open now. Past results stay the same. You cannot undo this.
      </p>
      <div className="field">
        <label htmlFor={reasonId}>Why do you retire it?</label>
        <textarea
          id={reasonId}
          required
          minLength={3}
          maxLength={500}
          rows={3}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
        />
      </div>
    </ConfirmDialog>
  );
}
