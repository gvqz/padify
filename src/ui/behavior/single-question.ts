/**
 * The one open/close dance for a native-<dialog> singleton question.
 *
 * Both singleton dialogs (the shared confirm/prompt face, the update
 * card) used to hand-roll this identical promise dance: listeners on the
 * shared buttons, the one-question takeover (a second ask settles the
 * standing question cancelled and detaches ITS listeners, so one click
 * can never answer two promises), the close/open fallbacks jsdom needs
 * (it has no <dialog> semantics — the open attribute stands in), and the
 * native `cancel` event (Escape) answering cancelled.
 *
 * Each consumer creates its OWN instance — the takeover rule is scoped
 * per face (a confirm standing underneath the update card keeps
 * standing; each dialog answers itself), exactly the discipline the two
 * originals each enforced privately.
 *
 * The caller supplies the focus behavior after the open (the shared
 * dialog focuses the input for prompts, the cancel button otherwise; the
 * card focuses Later) — focus is the face's business, the dance is not.
 */

/** The elements a single-question dialog must expose to be asked. */
export interface QuestionFace {
  readonly dialog: HTMLDialogElement;
  readonly confirm: HTMLButtonElement;
  readonly cancel: HTMLButtonElement;
}

export interface SingleQuestion<F extends QuestionFace> {
  /**
   * Opens the face's dialog and resolves on the answer — 'confirm' from
   * the confirm button, 'cancel' from the cancel button, Escape (the
   * native cancel event) and any takeover by a newer ask.
   */
  ask(face: F, focus?: (face: F) => void): Promise<'confirm' | 'cancel'>;

  /**
   * Answers the standing question cancelled — the backdrop click's
   * twin. A question already superseded (or none standing) is a no-op.
   */
  settleStanding(): void;
}

/** Creates one face-scoped single question (the takeover rule's scope). */
export function createSingleQuestion<F extends QuestionFace>(): SingleQuestion<F> {
  let activeSettle: ((answer: 'confirm' | 'cancel') => void) | null = null;

  const ask = (face: F, focus?: (face: F) => void): Promise<'confirm' | 'cancel'> =>
    new Promise((resolve) => {
      const settle = (answer: 'confirm' | 'cancel'): void => {
        if (activeSettle === settle) {
          activeSettle = null;
        }
        face.confirm.removeEventListener('click', onConfirm);
        face.cancel.removeEventListener('click', onCancel);
        face.dialog.removeEventListener('cancel', onCancel);
        closeQuestionDialog(face.dialog);
        resolve(answer);
      };
      const onConfirm = (): void => settle('confirm');
      const onCancel = (): void => settle('cancel');

      // A question already stood — answer it cancelled before this one
      // takes the stage. Settling also detaches the old ask's listeners
      // from the shared buttons, so this question's clicks answer this
      // question only.
      activeSettle?.('cancel');

      face.confirm.addEventListener('click', onConfirm);
      face.cancel.addEventListener('click', onCancel);
      face.dialog.addEventListener('cancel', onCancel);
      activeSettle = settle;

      if (face.dialog.open) {
        closeQuestionDialog(face.dialog);
      }
      if (typeof face.dialog.showModal === 'function') {
        face.dialog.showModal();
      } else {
        // jsdom has no <dialog> semantics — the open attribute stands in
        // so the DOM asserts and the close paths still resolve.
        face.dialog.setAttribute('open', '');
      }
      (focus ?? ((f: F) => f.cancel.focus()))(face);
    });

  return {
    ask,
    settleStanding: (): void => {
      activeSettle?.('cancel');
    },
  };
}

/** Closes the dialog wherever it opened (native or jsdom stand-in). */
export function closeQuestionDialog(dialog: HTMLDialogElement): void {
  if (typeof dialog.close === 'function') {
    dialog.close();
  } else {
    dialog.removeAttribute('open');
  }
}
