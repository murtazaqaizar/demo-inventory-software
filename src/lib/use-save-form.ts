import { useState, useTransition, type FormEvent } from "react";

type Saved = { ok: boolean };

/**
 * Send a form to a server action without losing what was typed.
 *
 * With `<form action={...}>` React empties the form after every save, a refused
 * one too. What was typed is gone, and a `<Select value=...>` shows and sends
 * its FIRST choice while the page still believes the old one: a refused cheque
 * went in as cash the second time. Here the form is emptied only after a save
 * that worked.
 *
 *   const [state, form, pending] = useSaveForm(createCustomer);
 *   <form {...form}>
 *
 * `keep`: never empty it (edit and settings forms, which show what is saved).
 * `onSaved`: put the page's own state back to its start after a save.
 * The fourth value sets the state, e.g. to drop a warning once the amount changes.
 */
export function useSaveForm<R extends Saved>(
  save: (fd: FormData) => Promise<R>,
  { keep = false, onSaved }: { keep?: boolean; onSaved?: () => void } = {}
) {
  const [state, setState] = useState<Partial<R> & Saved>({ ok: false } as Partial<R> & Saved);
  const [pending, startTransition] = useTransition();
  const form = {
    onSubmit(e: FormEvent<HTMLFormElement>) {
      e.preventDefault();
      const el = e.currentTarget;
      const fd = formDataOf(e);
      startTransition(async () => {
        const res = await save(fd);
        setState(res);
        if (!res.ok) return;
        if (!keep) el.reset();
        onSaved?.();
      });
    },
  };
  return [state, form, pending, setState] as const;
}

/** What the form holds, with the button that was pressed (Cleared / Bounced). */
export function formDataOf(e: FormEvent<HTMLFormElement>): FormData {
  const fd = new FormData(e.currentTarget);
  const button = (e.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null;
  if (button?.name) fd.append(button.name, button.value);
  return fd;
}
