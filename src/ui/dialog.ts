/**
 * The owned confirm/prompt dialog — a native <dialog> on the design
 * tokens, replacing sweetalert2 (a 70KB library the app used for seven
 * confirm boxes, then fought with 150 lines of !important overrides).
 *
 * The recipe is the one the sweetalert overrides had already converged
 * on: elevated surface, border token, the radius-lg dialog geometry,
 * 600-weight title, muted body, primary confirm (danger variant for
 * destructive asks), quiet cancel. Native <dialog> brings the rest for
 * free — focus trapping, Escape, top-layer stacking, backdrop — where
 * the library had to fake each one.
 *
 * API (Promise-shaped, one call per question):
 *   const ok = await confirmDialog({ title, text?, danger?, confirm?, cancel? });
 *   const name = await promptDialog({ title, label?, value?, confirm? });
 *
 * The close family is the app's one rule: the buttons, Escape AND the
 * backdrop (a click on the dark outside answers cancelled — the same
 * semantic every bootstrap modal here already speaks).
 */
import './dialog.css';
import { attachBackdropDismiss } from './backdrop-dismiss';
import { createSingleQuestion, type QuestionFace } from './behavior/single-question';

export interface ConfirmOptions {
  title: string;
  text?: string;
  /** Destructive ask — the confirm button takes the danger face. */
  danger?: boolean;
  confirm?: string;
  cancel?: string;
}

export interface PromptOptions {
  title: string;
  label?: string;
  value?: string;
  confirm?: string;
  cancel?: string;
  /** The input's placeholder. */
  placeholder?: string;
}

interface DialogFace extends QuestionFace {
  title: HTMLElement;
  body: HTMLElement;
  input: HTMLInputElement;
  inputRow: HTMLElement;
  form: HTMLFormElement;
}

let face: DialogFace | null = null;

/** The one face-scoped question — the takeover rule, owned once. */
const question = createSingleQuestion<DialogFace>();

/** Builds (once) the one dialog the app owns. */
function dialogFace(): DialogFace {
  if (face) {
    return face;
  }

  const dialog = document.createElement('dialog');
  dialog.className = 'vz-dialog';

  const form = document.createElement('form');
  form.method = 'dialog';
  dialog.append(form);

  const title = document.createElement('h2');
  title.className = 'vz-dialog-title';
  form.append(title);

  const body = document.createElement('p');
  body.className = 'vz-dialog-text';
  form.append(body);

  const inputRow = document.createElement('label');
  inputRow.className = 'vz-dialog-input-row';
  const label = document.createElement('span');
  label.className = 'vz-dialog-input-label';
  const input = document.createElement('input');
  input.className = 'vz-dialog-input';
  input.type = 'text';
  inputRow.append(label, input);
  form.append(inputRow);

  const actions = document.createElement('div');
  actions.className = 'vz-dialog-actions';
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.className = 'vz-dialog-cancel';
  const confirm = document.createElement('button');
  confirm.type = 'submit';
  confirm.className = 'vz-dialog-confirm';
  actions.append(cancel, confirm);
  form.append(actions);

  document.body.append(dialog);
  // The backdrop click answers the standing question cancelled — the
  // question's own settleStanding path, so the semantics match Escape
  // exactly (and a question already superseded by a newer ask is left
  // alone).
  attachBackdropDismiss(dialog, () => question.settleStanding());
  face = { dialog, title, body, confirm, cancel, input, inputRow, form };
  return face;
}

/** Opens the dialog dressed for a confirm; resolves on the answer. */
export function confirmDialog(options: ConfirmOptions): Promise<boolean> {
  const face = dialogFace();
  face.title.textContent = options.title;
  face.body.textContent = options.text ?? '';
  face.body.hidden = !options.text;
  face.inputRow.hidden = true;
  face.confirm.textContent = options.confirm ?? 'OK';
  face.cancel.textContent = options.cancel ?? 'Cancel';
  face.confirm.classList.toggle('vz-dialog-danger', options.danger === true);
  return ask(face, false).then((answer) => answer === 'confirm');
}

/** Opens the dialog dressed for a prompt; resolves the value or null. */
export function promptDialog(options: PromptOptions): Promise<string | null> {
  const face = dialogFace();
  face.title.textContent = options.title;
  face.body.textContent = options.label ?? '';
  face.body.hidden = !options.label;
  face.inputRow.hidden = false;
  face.input.value = options.value ?? '';
  face.input.placeholder = options.placeholder ?? '';
  face.confirm.textContent = options.confirm ?? 'OK';
  face.cancel.textContent = options.cancel ?? 'Cancel';
  face.confirm.classList.remove('vz-dialog-danger');
  return ask(face, true).then((answer) => (answer === 'confirm' ? face.input.value.trim() : null));
}

/**
 * Opens the dialog dressed for a confirm; resolves on the answer. The
 * open/close dance (the one-question takeover, the jsdom fallbacks, the
 * native cancel event) is the shared single-question primitive's — see
 * behavior/single-question.ts for the dance the two singleton dialogs
 * used to hand-roll twice.
 */
function ask(face: DialogFace, focusInput: boolean): Promise<'confirm' | 'cancel'> {
  return question.ask(face, focusInput ? focusPromptInput : focusCancelButton);
}

const focusPromptInput = (face: DialogFace): void => {
  face.input.focus();
  face.input.select();
};

const focusCancelButton = (face: DialogFace): void => {
  face.cancel.focus();
};
